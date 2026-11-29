import "server-only";

import { askShare, toNumber } from "@/lib/numbers";
import { tradingDateET } from "@/lib/session";
import { getSessionTape } from "@/lib/session-tape";
import { FT_BACKTEST, FT_RULE } from "@/lib/shadow/desk-copy";
import { loadGapChase } from "@/lib/shadow/gap-chase";
import { loadDoc, persistenceMode, saveDoc } from "@/lib/shadow/store";

/**
 * TEST / SHADOW follow-through confirmation. For each live-list candidate (the same set the gap-chase checker
 * tracks: Picks, Premove, Morning, AI), checks the session tape for a 2nd ask-side print (ask share ≥ 60%) on the
 * same contract, or a ≥ $25k ask-side print on another same-side contract of the ticker, within 15/30/60 min of the
 * first print. Zero extra UW calls (reads the shared session tape). Shadow column only.
 */
const KIND = "follow-through";
/** Same-instance guard. Statuses come from tape timestamps, so a 15-min study tick still closes each window. */
const RECOMPUTE_MS = 12 * 60_000;
const WINDOWS = [15, 30, 60] as const;
export { FT_RULE, FT_BACKTEST };

export type FtStatus = "contract" | "ticker" | "none" | "pending";
export type FtRow = {
  contract: string;
  ticker: string;
  side: "call" | "put";
  lists: string[];
  firstPrintUtc: string | null;
  byWindow: Record<string, FtStatus>;
  contractConfirmAt: string | null;
  tickerConfirmAt: string | null;
  lastCheckedAt: string;
};
export type FtDoc = { day: string; updatedAt: string; rows: Record<string, FtRow> };

let memo: { at: number; day: string; doc: FtDoc } | null = null;

async function compute(now: Date): Promise<FtDoc> {
  const day = tradingDateET(now);
  const prev = (await loadDoc<FtDoc>(KIND, day, { fresh: true })) ?? { day, updatedAt: "", rows: {} };
  // Read the log the study tick just refreshed. Do not rescore the live lists from here.
  const gap = await loadGapChase({ now, refresh: false });
  const tape = (await getSessionTape({ allowUw: false })).alerts;
  const nowMs = now.getTime();
  for (const g of Object.values(gap.rows)) {
    const t0 = g.firstPrintUtc ? new Date(g.firstPrintUtc).getTime() : NaN;
    if (!Number.isFinite(t0)) continue;
    let cAt: number | null = null;
    let tAt: number | null = null;
    for (const a of tape) {
      if (a.ticker !== g.ticker || a.type !== g.side) continue;
      const t = new Date(a.created_at).getTime();
      if (!(t > t0 + 1000) || t > t0 + 60 * 60_000 || askShare(a) < 0.6) continue;
      if (a.option_chain === g.contract) cAt = cAt == null ? t : Math.min(cAt, t);
      else if (toNumber(a.total_premium) >= 25_000) tAt = tAt == null ? t : Math.min(tAt, t);
    }
    const byWindow: Record<string, FtStatus> = {};
    for (const w of WINDOWS) {
      const end = t0 + w * 60_000;
      byWindow[`${w}m`] = cAt != null && cAt <= end ? "contract" : tAt != null && tAt <= end ? "ticker" : nowMs < end ? "pending" : "none";
    }
    prev.rows[g.key] = {
      contract: g.contract,
      ticker: g.ticker,
      side: g.side,
      lists: g.lists,
      firstPrintUtc: g.firstPrintUtc,
      byWindow,
      contractConfirmAt: cAt != null ? new Date(cAt).toISOString() : null,
      tickerConfirmAt: tAt != null ? new Date(tAt).toISOString() : null,
      lastCheckedAt: now.toISOString(),
    };
  }
  const doc = { ...prev, updatedAt: now.toISOString() };
  if (Object.keys(doc.rows).length) await saveDoc(KIND, day, doc);
  return doc;
}

export async function loadFollowThrough(opts: { day?: string; now?: Date; refresh?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const today = tradingDateET(now);
  const wrap = (doc: FtDoc) => ({ mode: "test" as const, persistence: persistenceMode(), rule: FT_RULE, backtest: FT_BACKTEST, uwCalls: 0, ...doc });
  if (opts.day && opts.day !== today) return wrap((await loadDoc<FtDoc>(KIND, opts.day)) ?? { day: opts.day, updatedAt: "", rows: {} });
  if (!opts.refresh) return wrap((await loadDoc<FtDoc>(KIND, today)) ?? { day: today, updatedAt: "", rows: {} });
  if (memo && memo.day === today && now.getTime() - memo.at < RECOMPUTE_MS) return wrap(memo.doc);
  const doc = await compute(now);
  memo = { at: Date.now(), day: today, doc };
  return wrap(doc);
}
