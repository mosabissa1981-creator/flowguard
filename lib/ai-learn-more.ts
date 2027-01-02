/**
 * TEST / PAPER ONLY. "More picks for the AI models to learn" (Mosab, 2027-01-01).
 * Default ON. Set FLOWGUARD_AI_LEARN_MORE=0 to restore the previous test-lane pace and paper-book fills.
 * No I/O.
 *
 * While it is on:
 *  - Grok wide pool retries rows it claimed but never judged, and allows more rows per issuer.
 *  - Claude, GPT and GEX/DEX Grok run more often with bigger runs, so they judge (nearly) every row Grok judged.
 *  - Claude's own daily $ cap rises so its $0.75 cap no longer stops it halfway; the shared $3/day
 *    quiet-test total is still checked before every batch.
 *  - Each AI paper book (Grok / Claude / GPT) paper-fills up to 10 study-tier takes a day.
 *    The rules book, the main paper book, the Friday winner and every live list are untouched.
 */

export function aiLearnMoreEnabled(raw: string | undefined | null = process.env.FLOWGUARD_AI_LEARN_MORE): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

const MIN = 60_000;

/** Wide-pool rows per issuer per day (was 3). */
export const AI_LEARN_WIDE_MAX_PER_ISSUER = 6;
/** Claude second-opinion lane daily $ cap while learning more (was $0.75, hard max $1). */
export const AI_LEARN_CLAUDE_USD = 1.5;
/** Follow-on lanes (Claude / GPT / GEX-DEX): rows per run and minutes between runs. */
export const AI_LEARN_FOLLOW_PER_RUN = 120;
export const AI_LEARN_FOLLOW_INTERVAL_MS = 20 * MIN;
/** Follow-on lanes: rows per day. */
export const AI_LEARN_FOLLOW_DAILY_MAX = 600;
/** Study-tier paper fills per AI book per day. */
export const AI_LEARN_STUDY_FILL_CAP = 10;
/** Open-cost room on the AI books so the study fills can land (same as the old study boost). */
export const AI_LEARN_OPEN_RISK = 0.4;
