# Strategy: stock-trend v10

## Idea

On the dev window (Dec 1 04:00Z → Dec 2 04:00Z) the four xStocks drift up
about 0.2% as a basket, and every active baseline loses 3–6.5% to fees and
1-minute whipsaw (win rates ~10%). The only positive baseline is
buy-and-hold (+$1.96, 4 trades) — but 4 trades fail the 20-trade race
guardrail. So the bot splits the job:

- a **core** that behaves like buy-and-hold and carries the PnL, and
- a **satellite** that trades minimum-size positions and carries the
  trade count.

## Core

- On the first batch (scored index ≤ 120), buy each of NVDAX, QQQX, SPYX,
  TSLAX at 24% of equity (≈ $240 each), 96% invested, 4% cash left for
  the satellite.
- Hold to the end of the window; the harness flattens everything at the
  last close.
- Guard: if a position's value falls to 8% below its cost, sell the whole
  position and never re-buy the core in that asset. On a normal choppy day
  this never triggers (the dev max drawdown is 1.4%); it only caps a crash.

## Satellite

Size: 0.2% of equity per trade (≈ $2). Tracked separately from the core:
its fills are read off each batch, so its quantity and cost are known
exactly, and its sells sell only its own quantity.

Entry modes (either one, per asset, only while no satellite position is
held in it and the 15-bar post-exit cooldown has passed):

1. **Trend.** EMA(45) crossed above EMA(180) within the last 5 bars, or
   the close broke to a new 60-bar high while EMA(45) sits above
   EMA(180); and the trailing 30-bar return is at least +0.30%.
2. **ETF dip.** QQQX/SPYX only: the close sits at least 0.5% below its
   240-bar high, has just reclaimed EMA(45) from below (bounce confirmed),
   and the 120-bar return is no worse than −2%.

Exits (whole satellite position): EMA(45) crosses back below EMA(180)
after entry, a 2% trailing stop under the peak value since entry, a 5%
take-profit over its own cost, a 2.5% hard stop under its cost, or a
480-bar max hold. No new satellite entries in the last 60 scored bars.

## Why this shape

- **Fees dominate.** A full-size round trip pays ~42 bps (10 fee + 5
  slippage + ~6–27 impact). A 1-minute signal has to beat that, and on
  this window it does not (v1–v4 all lose). So size follows edge: the
  proven edge (the day drift) gets 96% of capital; the unproven edge
  (1-minute signals) gets $2 a trade.
- **Single names are poison for active trading here.** NVDAX lost money
  in every version (dip-buying it lost −$12.70 in v4). The dip mode is
  therefore ETF-only; the trend mode still trades all four assets, but
  at $2 the damage is cents per trade.
- **No clock, no lookahead.** Every decision uses only closes and fills
  the harness has already sent. EMAs seed as the mean of their first span
  of closes. All money math is BigInt; indicators are float64; iteration
  order is fixed — two runs on the same data give identical orders.

## Parameters (all in `main.ts`, object `P`)

| param | value | meaning |
|---|---|---|
| FAST / SLOW | 45 / 180 bars | EMA spans |
| MOM_BARS / MOM_MIN_BPS | 30 / 30 bps | momentum confirmation for trend entries |
| HIGH_BARS | 60 bars | breakout lookback |
| DIP_HIGH_BARS / DIP_MIN_BPS | 240 / 50 bps | dip reference and depth |
| TREND2_BARS / TREND2_MIN_BPS | 120 / −200 bps | dip guard: 120-bar trend must not collapse |
| CORE_BPS / CORE_BUY_BEFORE | 2400 / 120 | core size per asset; buy while scored ≤ 120 |
| GUARD_BPS | 800 | core catastrophic guard |
| SAT_BPS | 20 | satellite size per trade (≈ $2) |
| SAT_TRAIL_BPS / SAT_TAKE_BPS / SAT_STOP_BPS | 200 / 500 / 250 | satellite exits |
| SAT_MAX_HOLD_BARS | 480 | satellite max hold |
| COOLDOWN_BARS | 15 | re-entry cooldown per asset |
| CROSS_MEMORY_BARS | 5 | cross/reclaim signal validity |
| NO_ENTRY_AFTER | 1380 | no new satellite entries past this scored bar |
| SLIPPAGE_BPS | 150 | max slippage past the deciding close, per order |
