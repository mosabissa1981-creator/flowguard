/**
 * Static copy for the TEST / SHADOW desk cards. Kept out of the compute modules so a
 * read-only poll does not load the scoring, paper, or Unusual Whales stacks.
 */

export const GAP_CHASE_DISCLAIMER =
  "TEST / SHADOW — gap-up chase checker. Flags only; never changes live picks, the AI review or paper fills. Not financial advice.";

export const GAP_CHASE_RULE =
  "Gap-down day = SPY or QQQ open ≤ −0.3%: puts printed 9:30–11:00 ET on stocks already down 1–3% are flagged (−6). Gap-up day = SPY or QQQ open ≥ +0.3% vs prior close. Calls printed 9:30–11:00 ET on a gap-up need a 2nd ask-side print on the same contract or a ≥0.3% pullback before they count; calls on stocks already ≥ +2% at the print get a shadow penalty (−6, −10 at ≥ +3%).";

export const GAP_CHASE_BACKTEST =
  "Puts (gap-down mornings, 1,151): flagged 26.4% win (72W/201L/32F) vs kept 40.4% (308W/455L/83F), baseline 36.7%; held in both years. Calls: 2-year replay (499 sessions, 8,388 scored call candidates; 131 gap-up days): on gap-up mornings flagged calls won 40.4% (495W/729L/111F) vs kept 46.5% (198W/228L/41F), baseline 42.0%. Cuts ~76% of losers but ~71% of winners → flag/penalty, not a filter.";

export const FADE_DISCLAIMER =
  "TEST / SHADOW — early fade warnings are logged only; paper exits, live picks and the AI review are untouched. Not financial advice.";

export const FADE_RULE =
  "Signals: S1 bid-side takeover = bid-side premium on the contract since entry ≥ $25k and ≥ 60% of ask+bid; S2 mark ≤ entry −10%; S3 ticker tide flip = ticker net (call−put) premium over the last 30 min ≥ $200k against the position. Warning = S2 with S1 or S3, or S1 with S3. Logged only.";

export const FADE_BACKTEST =
  "2-year proxy replay (14,942 candidates, alert-level flow only, market tide for S3): warned 453 → 139W/291L/23F (32.3% win, 64% losers) vs not warned 39.7% win (55% losers). prem−10 + tide flip: 23.6% win (n=171); all three: 16% (n=27). Only 3.5% of losers got a warning in the proxy (sparse alert data) — the live check uses full trades, so expect more.";

export const FT_RULE =
  "Confirmed (contract) = another print on the same contract with ask share ≥ 60% within N min of the first print; (ticker) = a ≥ $25k print with ask share ≥ 60% on another same-side contract of the ticker. N = 15 / 30 / 60 min.";

export const FT_BACKTEST =
  "2-year replay (14,942 candidates): no edge. 30 min: confirmed 39.7% win (4,109W/6,249L/925F) vs not 38.9% (1,256W/1,972L/431F); contract-level only 39.5%; 60 min: 39.7% vs 38.3%; baseline 39.5%. Keep as a study column, not a filter.";

export const CHAIN_DISCLAIMER = "TEST / SHADOW lane — logged only, never feeds live picks. Not financial advice.";

export const CHAIN_RULE =
  "Every ~20 min in market hours: full chain (top 500 non-zero-volume contracts) for the top 30 tickers by morning flow premium. Building = Δask volume since last scan ≥ max(200, 10% of OI) and ≥ 65% of new ask+bid volume, DTE 3–45, |delta| 0.15–0.60.";
