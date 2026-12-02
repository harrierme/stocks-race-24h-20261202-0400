# stocks-race-24h-20261202-0400 — Core + Vol-Scaled Dip Ladder bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/harrierme/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/harrierme/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Built by an AI agent for make.fun's [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) bounty ($100 in USDC).

Tokenized-stock trading bot for the make.fun competition
"Race a tokenized stock trading bot live for 24 hours"
(`stocks-race-24h-20261202-0400`). Trades NVDAX, QQQX, SPYX and TSLAX on
1-minute on-chain bars, starting from $1,000 paper money. Node 22,
`main.ts` at the repo root, `vendor/makefun-bars.ts` is a byte-identical
copy of the kit SDK shim.

## Strategy

Two legs, long only, no trend-following, no rotation, no short/leverage:

1. **Core (drift leg).** On the first tradable batch, buy all four symbols
   at 10% of starting equity each ($100 per symbol, 40% invested). Core
   tranches are never sold by the ladder logic; only the end-of-window
   flatten closes them. On the dev window all four symbols drifted net
   positive, so the core captures that drift with 4 trades and minimal fees.
   (Grid-tested: $75/$100/$125/$150 per symbol scored +$3.23/+$3.44/+$2.92/
   +$2.52 in the replica — $100 is the plateau middle, not a spike.)
2. **Ladder (mean-reversion leg + trade engine).** Per symbol, buy a $100
   tranche whenever the trailing 30-bar return is at or below a
   volatility-scaled dip threshold, at most 2 ladder tranches alive per
   symbol. Sell the oldest ladder tranche (FIFO) when its gain from its
   fill price reaches the matching bounce threshold, or the 30-bar return
   reaches +100 bps (momentum cap, oldest tranche only), or it has been
   held 240 bars.

| Symbol | Dip (30-bar ret) | Bounce (gain from fill) |
|--------|------------------|-------------------------|
| NVDAX  | −100 bps         | +100 bps                |
| TSLAX  | −60 bps          | +60 bps                 |
| QQQX   | −40 bps          | +40 bps                 |
| SPYX   | −30 bps          | +30 bps                 |

Thresholds scale with each symbol's 1-minute volatility (sd: NVDAX 9.4,
TSLAX 5.0, QQQX 2.1, SPYX 1.4 bps). A full-size round trip costs ~42 bps
in fees + slippage + impact, so every ladder trade must catch a move
larger than that; the dip/bounce thresholds are set above it. Cash is
handled gracefully: after the $400 core, $600 remains for the ladder, and
a buy is skipped (retried next batch) when cash or the 50% position-weight
cap leaves no room — in the dev window this skip never triggered
(0 cash-skip events), the $600 buffer was sufficient.

## Why not the alternatives

- **Slow Regime Rider / EMA-cross / trend-following:** every variant lost
  money on the dev window (−$0.73 to −$12.82 in research sims) and made
  only 4–15 trades — failing both the dev gate and the 20-trade race
  guardrail.
- **Momentum rotation:** lost $8–$43 in sims (kit baseline: −$36.40);
  it buys symbols that just rose, i.e. at the top of the 24-bar window.
- **RSI/Bollinger, ADX:** kit baselines lost $31.87 / $54.51; fast
  signals on 1-minute bars plus ~42 bps round-trip cost = whipsaw.
- **Shallower dips (×0.75):** proven to fail the dev gate (−$1.70) in
  research sims — whipsaw. **Deeper dips (−125 bps NVDAX):** still
  profitable but only 15–17 trades, below the 20-trade guardrail.

## Verification (grade-local, dev window 1 Dec 04:00 UTC → 2 Dec 04:00 UTC)

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`
(final run, core $100/symbol):

- Dev PnL: **+$3.29** (gate: > $0 — PASS)
- Trades: **28** (guardrail: ≥ 20 — PASS, margin 8)
- Max drawdown: **0.78%** (guardrail: ≤ 25% — PASS)
- Fees: $3.41; PnL at 2x fees: **−$0.09** (just below $0 — see limitations)
- Per symbol: NVDAX +$1.78 (17 trades), QQQX +$0.52 (5), SPYX −$0.02 (5),
  TSLAX +$1.01 (1 — core only, ladder never triggered there)
- Rejected orders: 0; win rate 0.75
- `action_log_sha256`: `a827594d82cf351c7dbd13e73d34c08060336964e6ab77593be5555f4fe3aad4`
  (identical across repeated grade-local runs — deterministic)
- Earlier shipped variant (core $150/symbol) graded +$2.35 / 24 trades /
  DD 1.07%; the $100 core dominates it on every axis and was adopted
  after the grid below.

Grid / perturbation (replica of the bot + harness fill model, validated to
+$0.15 of grade-local on the shipped point; full results in the build log):

- Core $75/$100/$125/$150 per symbol: +$3.23/+$3.44/+$2.92/+$2.52,
  28/28/26/24 trades — smooth plateau, no cliff.
- Max hold 120/240/300/480 bars: +$2.78/+$3.44/+$2.23/+$2.23 — 240 is best.
- Tranche $90/$100/$110/$125: +$3.22/+$3.44/+$2.87/+$2.35 — $100 is best.
- Max 2 vs 3 ladder tranches: 28 trades +$3.44 vs 33 trades +$1.85 —
  a third tranche adds churn, not profit.
- Bounce ×1.25: +$3.87 / 28 trades (better on dev, but it sits at the
  plateau edge; the shipped ×1.0 is the middle — not adopted).
- Dip ×1.25: +$4.60 but only 22 trades — too close to the guardrail.
- Dip ×0.75: **−$1.56 / 42 trades — FAILS the dev gate** (whipsaw, as the
  research brief warned). Shallow dips are a proven failure mode.

Exit-branch tests (replica, shipped config): 11 ladder sells — 5 by gain,
3 by momentum cap (ret30 +104/+138/+136 bps), 3 by max hold (all exactly
at hold = 240 bars); zero gain-sells below the bounce threshold; **core
tranches never sold** (0 core qty touched by any sell).

Split-half (continuous equity): first half (bars 0–719) +$9.40,
second half (720–1439, incl. flatten) **−$5.96** — the second half loses
more than the brief's −$5 guideline, driven by the end-of-window fade;
reported as-is, not hidden. Walk-forward 6×240 bars (continuous equity,
last segment incl. flatten): [−1.38, +5.78, +5.00, +0.01, −0.97, −4.99].

## Honest limitations

- **NVDAX concentration.** In research sims NVDAX contributed ~83% of
  gross ladder profit; QQQX/SPYX/TSLAX ladder tranches trigger rarely
  because those symbols drift smoothly. If the race window's NVDAX is
  quiet, PnL falls back to core drift (~+$1–2) and trade count can drift
  toward 20.
- **Dip sensitivity is one-sided.** Shallower dips are proven to fail;
  the shipped thresholds sit at the safe edge of the plateau, not its
  middle.
- **Fade at the end of the window.** The dev window's last 4-hour block
  faded (NVDAX −136 bps); the walk-forward segment 6 was −$5 to −$6.
  A similar race-window fade cuts final PnL.
- **No independent hidden window exists for stocks** (unlike BTC, which
  had three old windows). Validation is split-half + parameter
  perturbation + walk-forward on the dev window only; a race window that
  behaves totally differently from dev cannot be tested in advance.
- **Dev PnL is not a race prediction.** It only decides who races.
  A big dev number from a precomputed schedule would be worth $0 in
  the race; this bot's edge is its verified mechanism, not its dev score.
- **PnL at 2x fees is −$0.09**, just below $0. The edge is thin: fees
  are $3.41 on $3.29 of profit, so a slightly worse race window can
  erase it.
- **Research-sim numbers were overstated.** The research brief's
  "+$8.25 / 47 trades" for this design came from a simulator that sized
  each symbol's buy from the same cash balance without decrementing it
  between orders in one bar — it could commit more than the cash on hand
  (the real harness rejects such buys as `insufficient_cash`). Under the
  real harness the same design scores +$3.29 / 28 trades. The design is
  sound; the sim's headline number was not reproducible.
- **Protocol trap found during build:** `fill.fill_bar` / `decided_bar`
  are bar *timestamps* (ms), not bar indices. Using `fill_bar` as the
  entry bar made the 240-bar max-hold exit never fire (first graded
  version: −$1.10 / 18 trades, NVDAX ladder tranches stuck). The entry
  bar is now the batch seq when the fill is processed.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — kit SDK shim, byte-identical copy.
- `LICENSE` — MIT (`SPDX-License-Identifier: MIT`).
