import "server-only";

import { tradingDateET } from "@/lib/session";
import {
  CHAIN_DISCLAIMER,
  CHAIN_RULE,
  FADE_BACKTEST,
  FADE_DISCLAIMER,
  FADE_RULE,
  FT_BACKTEST,
  FT_RULE,
  GAP_CHASE_BACKTEST,
  GAP_CHASE_DISCLAIMER,
  GAP_CHASE_RULE,
} from "@/lib/shadow/desk-copy";
import { loadDoc, persistenceMode } from "@/lib/shadow/store";

/**
 * Read-only views of the intraday shadow logs. The desk polls these. Computing
 * (scoring the live lists, parsing option-trade payloads, scanning chains) stays
 * on /api/shadow/tick so an open browser does not repeat that CPU.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const DESK_CACHE = {
  "Cache-Control": "public, max-age=120, s-maxage=120, stale-while-revalidate=60",
};

function dayKey(day?: string | null): string {
  return day && DAY.test(day) ? day : tradingDateET();
}

type FadeRow = { firstWarningAt?: string | null };
type ChainHit = { maxGainPct?: number | null };

export async function readGapChase(day?: string | null) {
  const key = dayKey(day);
  const doc = (await loadDoc<Record<string, unknown>>("gap-chase", key)) ?? {
    day: key,
    updatedAt: "",
    market: { spyGapPct: null, qqqGapPct: null, gapDay: false, capturedAt: null },
    rows: {},
    uwCalls: 0,
    log: [],
  };
  return {
    mode: "test" as const,
    disclaimer: GAP_CHASE_DISCLAIMER,
    persistence: persistenceMode(),
    rule: GAP_CHASE_RULE,
    backtest: GAP_CHASE_BACKTEST,
    ...doc,
  };
}

export async function readFadeWatch(day?: string | null) {
  const key = dayKey(day);
  const doc = (await loadDoc<{ rows?: Record<string, FadeRow> } & Record<string, unknown>>("fade-watch", key)) ?? {
    day: key,
    updatedAt: "",
    rows: {},
    uwCalls: 0,
    note: null,
    log: [],
  };
  const rows = doc.rows ?? {};
  return {
    mode: "test" as const,
    disclaimer: FADE_DISCLAIMER,
    persistence: persistenceMode(),
    rule: FADE_RULE,
    backtest: FADE_BACKTEST,
    warnings: Object.values(rows).filter((r) => r.firstWarningAt).length,
    ...doc,
  };
}

export async function readFollowThrough(day?: string | null) {
  const key = dayKey(day);
  const doc = (await loadDoc<Record<string, unknown>>("follow-through", key)) ?? { day: key, updatedAt: "", rows: {} };
  return {
    mode: "test" as const,
    persistence: persistenceMode(),
    rule: FT_RULE,
    backtest: FT_BACKTEST,
    uwCalls: 0,
    ...doc,
  };
}

export async function readChainScan(day?: string | null) {
  const key = dayKey(day);
  const doc = (await loadDoc<{ hits?: ChainHit[] } & Record<string, unknown>>("chain-scan", key)) ?? {
    day: key,
    updatedAt: "",
    lastScanAt: null,
    tickers: [],
    frozen: false,
    scans: 0,
    uwCalls: 0,
    hits: [],
    note: null,
  };
  const hits = doc.hits ?? [];
  const scored = hits.filter((h) => h.maxGainPct != null);
  return {
    mode: "test" as const,
    disclaimer: CHAIN_DISCLAIMER,
    persistence: persistenceMode(),
    rule: CHAIN_RULE,
    summary: {
      hits: hits.length,
      scored: scored.length,
      reached20: scored.filter((h) => (h.maxGainPct ?? 0) >= 20).length,
      reached40: scored.filter((h) => (h.maxGainPct ?? 0) >= 40).length,
    },
    ...doc,
  };
}
