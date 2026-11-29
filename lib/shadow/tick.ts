import "server-only";

import { kvSetNx } from "@/lib/kv";
import { paperTick } from "@/lib/paper";
import { tradingDateET } from "@/lib/session";
import { loadChainScan } from "@/lib/shadow/chain-scan";
import { loadFadeWatch } from "@/lib/shadow/fade-watch";
import { loadFollowThrough } from "@/lib/shadow/follow-through";
import { loadGapChase } from "@/lib/shadow/gap-chase";
import { etClock } from "@/lib/shadow/budget";
import { flushUwUsage, runAsUwJob } from "@/lib/uw-usage";

/**
 * Paper/exits run on this lock. Hobby crons are once per path, spaced 10 minutes, and can land
 * ±59 minutes, so the lock is what actually spaces the work.
 */
const TICK_LOCK_SEC = 10 * 60;
/**
 * Fade-watch, gap-chase (which rescores the live lists), follow-through, and the optional AI lanes.
 * Chain scan keeps its own 20-minute gate and a cheap stamp, so it can ride every tick.
 */
const STUDY_LOCK_SEC = 15 * 60;

function wideLaneOn(): boolean {
  return process.env.FLOWGUARD_GROK_WIDE === "1" && process.env.FLOWGUARD_LESSONS_TEST === "1";
}

/** One shared tick for paper exits and the intraday shadow jobs. */
export async function runShadowTick(now = new Date()) {
  const c = etClock(now);
  if (!c.weekday || c.minutes < 9 * 60 + 30 || c.minutes >= 16 * 60 + 5) return { ran: false, why: "outside market hours" };
  const got = await kvSetNx("flowguard/shadow/tick-lock", now.toISOString(), TICK_LOCK_SEC);
  if (!got) return { ran: false, why: "throttled (≤ 1 tick / 10 min)" };
  const out: Record<string, unknown> = {};
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      const v = (await fn()) as { note?: string | null; uwCalls?: number };
      out[name] = { ok: true, note: v?.note ?? null, uwCallsToday: v?.uwCalls ?? null };
    } catch (e) {
      out[name] = { ok: false, error: e instanceof Error ? e.message.slice(0, 160) : "failed" };
    }
  };
  // Paper account (TEST): entries + exits. Exit checks run on this same 10-min cadence.
  // Once a day after 15:30 ET a forced tick re-checks every position so time stops close before the bell.
  // The paper work itself also refuses to repeat inside PAPER_TICK_GAP_S (default 10 min).
  await step("paper", async () => {
    const minutes = c.minutes;
    let force = false;
    if (minutes >= 15 * 60 + 31 && minutes < 16 * 60) {
      force = await kvSetNx(`flowguard/paper/timestop-${tradingDateET(now)}`, now.toISOString(), 36 * 3600);
    }
    const r = await runAsUwJob("paper", () => paperTick({ force, now }));
    return { note: `${r.ran ? (force ? "forced time-stop check" : "tick") : r.reason}; opened ${r.opened}, closed ${r.closed}, exitCheck ${r.exitCheck}` };
  });
  // Chain scan is cheap when its 20-min stamp says it is not due, and the snapshot itself is unchanged.
  await step("chainScan", () => loadChainScan({ now, refresh: true }));
  const study = await kvSetNx("flowguard/shadow/study-lock", now.toISOString(), STUDY_LOCK_SEC);
  if (study) {
    await step("fadeWatch", () => loadFadeWatch({ now, refresh: true }));
    // Gap-chase rescores Picks / Premove / Morning. Follow-through then reads that log and does not score again.
    await step("gapChase", () => loadGapChase({ now, refresh: true }));
    await step("followThrough", () => loadFollowThrough({ now, refresh: true }));
    // Optional test lanes are imported only when their flags are on, so a normal tick does not parse them.
    if (process.env.FLOWGUARD_TASTY_TEST === "1") {
      const { runTastyCompare } = await import("@/lib/shadow/tasty-compare");
      await step("tastyCompare", () => runTastyCompare({ now }));
    }
    if (wideLaneOn()) {
      const { runGrokWide } = await import("@/lib/shadow/wide-pool");
      await step("grokWide", () => runGrokWide({ now }));
      if (process.env.FLOWGUARD_GROK_GEX_DEX?.trim() !== "0") {
        const { runGrokGexDex } = await import("@/lib/shadow/grok-gex-dex");
        await step("grokGexDex", () => runGrokGexDex({ now }));
      }
      if (process.env.FLOWGUARD_CLAUDE_SECOND?.trim() !== "0" && process.env.ANTHROPIC_API_KEY?.trim()) {
        const { runClaudeSecond } = await import("@/lib/shadow/claude-second");
        await step("claudeSecond", () => runClaudeSecond({ now }));
      }
      if (process.env.FLOWGUARD_GPT_THIRD?.trim() !== "0" && process.env.OPENAI_API_KEY?.trim()) {
        const { runGptThird } = await import("@/lib/shadow/gpt-third");
        await step("gptThird", () => runGptThird({ now }));
      }
    }
  } else {
    out.study = { ok: true, note: "throttled (≤ 1 study pass / 15 min)" };
  }
  await flushUwUsage().catch(() => undefined);
  return { ran: true, at: now.toISOString(), study, jobs: out };
}
