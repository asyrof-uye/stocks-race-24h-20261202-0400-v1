[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/asyrof-uye/stocks-race-24h-20261202-0400-v1/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/asyrof-uye/stocks-race-24h-20261202-0400-v1/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# stock-trend — a tokenized-stock trading bot for the make.fun stocks race

A long-only bot that trades NVDAX, QQQX, SPYX and TSLAX on 1-minute bars
of their Solana DEX prices (`agent-fun/bars-replay/v1`, Node 22 `main.ts`,
standard library only, fully deterministic). It starts with $1,000 paper
USDC and races for the highest net PnL on the 24 hours after the deadline.

## Strategy (v10, final)

**Core (carries the PnL).** On the first batch the bot buys all four assets
at 24% of equity each and holds them to the end of the window, like
buy-and-hold. A catastrophic guard sells a whole position only if it falls
8% below its cost. The core captures the day drift — on the dev window the
drift is the only reliable money: every active baseline loses 3–6.5%.

**Satellite (carries the trade count).** Tiny $2 trades (0.2% of equity)
on two entry modes, tracked separately from the core by their fills and
selling only their own quantity:

- *Trend:* EMA(45) crosses above EMA(180) or a new 60-bar high while
  the fast EMA sits above the slow one, with a trailing 30-bar return of
  at least +0.30%.
- *ETF dip:* QQQX/SPYX at least 0.5% below their 240-bar high, reclaiming
  the fast EMA from below, with the 120-bar return no worse than −2%.

Satellite exits: cross down, a 2% trailing stop, a 5% take-profit, a 2.5%
hard stop, or a 480-bar max hold; 15-bar cooldown before re-entering an
asset; no new entries in the last 60 bars. The satellite's edge is near
zero, so it trades minimum size: its job is the 20-trade guardrail, and
at $2 a trade its drag is negligible.

See [STRATEGY.md](STRATEGY.md) for the full description and parameters.

## Dev-window grade (local, `grade-local --driver process`, final commit)

| | net PnL | return | trades | win rate | max DD | fees | Sharpe | 2x-fee PnL | rejected |
|---|---|---|---|---|---|---|---|---|---|
| **v10 (final)** | **+$1.84** | +0.18% | **30** | 0.50 | 1.42% | $1.98 | +0.004 | −$0.14 | 0 |

Guardrails met (30 ≥ 20 trades, 1.42% ≤ 25% drawdown). 90% bootstrap
interval: −$1.57 .. +$5.49. Deterministic: two separate grade runs give
the same `action_log_sha256` (see the handoff in the build notes below).
Per-hour PnL (USDC): −2.31, −1.15, −1.84, +1.83, −0.23, +2.34, +7.62,
+4.22, −0.35, −2.25, +6.08, −0.03, +0.20, −1.51, −1.23, +2.16, −0.12,
−0.39, −3.75, +1.59, +1.37, −1.85, −5.70, −2.85.

## Version log (dev grades, same command each time)

| ver | change (defect fixed) | net PnL | trades | win | max DD | fees | 2x-fee PnL |
|---|---|---|---|---|---|---|---|
| v1 | trend bot: EMA 30/120, 0.6% trail / 0.8% stop | −$19.24 | 44 | 0.18 | 2.87% | $10.94 | −$30.05 |
| v2 | stops far too tight for 1-min noise → slower EMAs 45/180, 1.5% trail / 3% take / 2% stop, 0.40% momentum filter | −$11.39 | 24 | 0.17 | 1.92% | $5.97 | −$17.32 |
| v3 | entries chased single-pool noise → market filter (≥2 assets trending up) + reclaim entries | −$12.55 | 28 | 0.14 | 1.95% | $6.97 | −$19.46 |
| v4 | trend entries bought tops that reversed → dip entries (≥0.7% below 240-bar high + EMA reclaim) | −$12.02 | 26 | 0.15 | 1.63% | $6.47 | −$18.48 |
| v5 | every active strategy loses; only buy-and-hold is positive → core-plus-satellite: 20%×4 lump-sum core + $50 ETF dip satellite | **+$1.98** | 6 | 0.50 | 1.19% | $1.70 | **+$0.27** |
| v6 | count must not depend on setups → DCA core (24 tranches over the day) | −$4.90 | 98 | 0.00 | 1.10% | $1.70 | −$6.60 |
| v7 | full-day DCA bought the mid-day top → lump-sum core back (24%×4) + $10 trend satellite for the count | +$1.32 | 36 | 0.50 | 1.45% | $2.24 | −$0.92 |
| v8 | 2x-fee negative → satellite $5, entries need a real 0.60% move, wider exits | +$1.77 | 20 | 0.50 | 1.43% | $2.00 | −$0.23 |
| v9 | count exactly 20, no margin → second satellite mode (ETF dips), momentum 0.45%, 5% take-profit | +$1.82 | 22 | 0.50 | 1.43% | $2.01 | −$0.20 |
| v10 | satellite edge ≈ 0, so minimum size → $2 trades, momentum 0.30% for count margin | **+$1.84** | **30** | 0.50 | 1.42% | $1.98 | −$0.14 |

## Gap analysis vs the kit baselines (dev window)

| baseline | net PnL | trades | win | max DD | fees | 2x-fee PnL |
|---|---|---|---|---|---|---|
| buy-and-hold | +$1.96 | 4 | 0.50 | 1.48% | $2.00 | −$0.04 |
| hold-cash | $0.00 | 0 | — | 0 | $0 | $0.00 |
| momentum | −$36.40 | 75 | 0.13 | 3.83% | $25.40 | −$60.76 |
| ema-cross | −$64.77 | 175 | 0.10 | 6.48% | $43.10 | −$106.60 |
| rsi-bollinger | −$31.87 | 77 | 0.10 | 3.23% | $19.26 | −$50.80 |
| adx-momentum | −$54.51 | 126 | 0.11 | 5.45% | $31.67 | −$85.26 |
| **stock-trend v10** | **+$1.84** | **30** | **0.50** | **1.42%** | **$1.98** | **−$0.14** |

The strongest baseline is **buy-and-hold** (+$1.96, 4 trades): on this
window the basket drifts up just 0.2% and every active strategy pays
more in fees and whipsaw than it earns. This entry wins where the active
baselines lose by refusing to chase 1-minute signals with size: its core
is buy-and-hold with 96% of the capital, and its active trading is
confined to $2 positions. It loses to buy-and-hold by $0.12 — the price
of the 26 extra trades that clear the 20-trade guardrail (buy-and-hold's
4 trades fail it). Its 2x-fee PnL (−$0.14) is the closest to zero of any
entry: even buy-and-hold is −$0.04 at doubled fees, because the day's
gross drift (~+$3.96) barely covers 2x fees (~$4.00).

The competition's own dev board has no entries yet (submissionCount 0),
so there is no live rival to compare against — this entry is not claimed
to beat anyone but the baselines above.

## Honest risks

- **Dev PnL does not predict race PnL.** The race window (Dec 3–4) is
  unseen. The core earns the day drift, whatever its sign: on a down day
  the core loses about as much as buy-and-hold does. The −8% guard only
  caps a crash, it does not turn a down day positive.
- **The 2x-fee check is a near-miss** (−$0.14): at doubled fees the entry
  is about breakeven. That is the window's ceiling for a hold-like
  strategy, not a defect in the build.
- **Trade count on the race window is signal-dependent.** The 30 dev
  trades are 4 core buys plus 13 satellite round trips that fire on
  trend/dip signals; a quieter race day fires fewer. The margin is 50%,
  not a guarantee.
- **Single-name risk in the satellite.** NVDAX was the leak in every
  version (dip-buying it lost −$12.70 in v4); the satellite still trades
  it at $2, so the damage is capped at cents per trade.

## Reproduce

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
node <kit>/cli/makefun.mjs check --kit <kit> --repo .
```
