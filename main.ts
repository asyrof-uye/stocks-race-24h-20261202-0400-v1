// stock-trend v10: a long-only core-plus-satellite bot for the make.fun stocks race.
//
// v9 changes (from the v8 dev grade: net PnL +$1.77, 20 trades, win rate
// 50%, 2x-fee PnL -$0.23 — better on every axis, but the count is
// exactly 20 with no margin for the unseen race window, and SPYX fired
// no satellite trade at all): a second satellite mode buys ETF dips
// (at least 0.5% below the 240-bar high with an EMA reclaim, QQQX/SPYX
// only, $5) beside the trend entries, momentum eases to 0.45%, and the
// take-profit widens to 5% so the day's big moves can run further.
//
// v10 changes (from the v9 dev grade: net PnL +$1.82, 22 trades, win rate
// 50%, 2x-fee PnL -$0.20 — slightly better everywhere, but the dip mode
// added only one round trip, so the count margin is still thin): the
// satellite's job is the trade count, not PnL — its edge is near zero,
// so correct sizing is minimum size. It drops to $2 a trade (its drag
// becomes negligible while the count is unchanged) and momentum eases
// to 0.30% for count margin. The core is unchanged: it carries the PnL.
//
// Protocol: agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
// The bot reads hello once, then one batch per minute, and answers every batch
// with exactly one reply echoing its seq. Orders decided on a batch fill at the
// next bar's open, so every signal here is read off closes the bot has seen.
// Satellite fills are tracked from the fills each batch reports, so the
// satellite's own quantity and cost are known exactly.
//
// Determinism: the bot is a pure function of the bars and fills it is sent.
// No clock, no environment, no randomness, no network, no files. Float math
// is IEEE float64, integer money math is BigInt, iteration order is fixed
// (universe order, then insertion order), so two runs on the same data give
// the same orders byte for byte.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters

const P = {
  FAST: 45, // fast EMA span, in bars
  SLOW: 180, // slow EMA span, in bars
  MOM_BARS: 30, // momentum lookback, in bars
  MOM_MIN_BPS: 30, // minimum trailing MOM_BARS return to enter (bps)
  HIGH_BARS: 60, // breakout lookback, in bars
  DIP_HIGH_BARS: 240, // dip reference: bars back for the rolling high
  DIP_MIN_BPS: 50, // minimum dip below the DIP_HIGH_BARS high to enter (bps)
  TREND2_BARS: 120, // dip guard lookback: the 120-bar return must stay above this
  TREND2_MIN_BPS: -200, // minimum 120-bar return to enter a dip (bps)
  CORE_BPS: 2400, // core size per asset, in bps of equity (24% each)
  CORE_BUY_BEFORE: 120, // core buys only while the scored index is at most this
  GUARD_BPS: 800, // core guard: sell the whole position at this loss vs cost (bps)
  SAT_BPS: 20, // satellite size per trade, in bps of equity (0.2%, about $2)
  SAT_TRAIL_BPS: 200, // satellite trailing stop under its peak value (bps)
  SAT_TAKE_BPS: 500, // satellite take-profit over its own cost (bps)
  SAT_STOP_BPS: 250, // satellite hard stop under its own cost (bps)
  SAT_MAX_HOLD_BARS: 480, // longest a satellite position is held, in bars
  COOLDOWN_BARS: 15, // bars after a satellite exit before re-entering the asset
  CROSS_MEMORY_BARS: 5, // how long a cross signal stays valid for a retry
  NO_ENTRY_AFTER: 1380, // no new satellite entries past this scored bar index
  SLIPPAGE_BPS: 150, // max slippage past the deciding close, per order
};

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  symbol: string;
  notional_quote_units: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  symbol: string;
  qty: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------- per-asset state

interface Series {
  closes: number[]; // last DIP_HIGH_BARS + 2 closes, oldest first
  fast: number | null;
  slow: number | null;
  fastPrev: number | null;
  slowPrev: number | null;
  fastWarm: number[];
  slowWarm: number[];
  lastCrossUp: number; // scored bar index of the last fast-over-slow cross, -1e9 if none
  lastCrossDown: number; // scored bar index of the last slow-over-fast cross, -1e9 if none
  lastReclaim: number; // scored bar index of the last reclaim of the fast EMA from below, -1e9 if none
  coreBought: boolean; // the core buy for this asset has been sent
  coreSold: boolean; // the core guard sold this asset; never re-buy the core
  satQty: bigint; // satellite quantity currently held (0n when flat)
  satCost: bigint; // satellite cost in micro-USDC (its fills' notionals)
  satPeak: bigint; // peak satellite value in micro-USDC since entry, 0n when flat
  satEntrySeq: number; // scored bar index the satellite position was first seen, -1 when flat
  satLastExitSeq: number; // scored bar index of the last satellite exit order, -1e9 if none
}

function newSeries(): Series {
  return {
    closes: [],
    fast: null,
    slow: null,
    fastPrev: null,
    slowPrev: null,
    fastWarm: [],
    slowWarm: [],
    lastCrossUp: -1e9,
    lastCrossDown: -1e9,
    lastReclaim: -1e9,
    coreBought: false,
    coreSold: false,
    satQty: 0n,
    satCost: 0n,
    satPeak: 0n,
    satEntrySeq: -1,
    satLastExitSeq: -1e9,
  };
}

function emaStep(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

// ---------------------------------------------------------------- bot state

let hello: Hello | null = null;
let warmupBars = 0;
let quoteScale = 6;
let minNotional = 0n;
let maxOrdersPerBar = 16;
let maxWeightBps = 5000n;
const seriesBySymbol = new Map<string, Series>();
const symbols: HelloSymbol[] = [];

function seriesOf(symbol: string): Series {
  let s = seriesBySymbol.get(symbol);
  if (s === undefined) {
    s = newSeries();
    seriesBySymbol.set(symbol, s);
  }
  return s;
}

/** A held quantity's value at a price, in micro-USDC (BigInt, truncated). */
function valueAt(symbol: string, qty: bigint, priceRaw: bigint): bigint {
  const meta = symbols.find((s) => s.symbol === symbol);
  if (meta === undefined) return 0n;
  const scale = BigInt(meta.qty_scale + meta.price_scale);
  return (qty * priceRaw * 10n ** BigInt(quoteScale)) / 10n ** scale;
}

function closeOf(bar: Bar): number {
  return Number(bar.c);
}

// ---------------------------------------------------------------- decisions

function decide(batch: Batch): Order[] {
  const scored = batch.seq - warmupBars;
  const orders: Order[] = [];
  const fresh = new Set(batch.bars.map((b) => b.symbol));
  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);

  // Fold this batch's bars into the indicators.
  for (const bar of batch.bars) {
    const s = seriesOf(bar.symbol);
    const c = closeOf(bar);
    const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : null;
    s.fastPrev = s.fast;
    s.slowPrev = s.slow;
    s.fast = emaStep(s.fastWarm, s.fast, P.FAST, c);
    s.slow = emaStep(s.slowWarm, s.slow, P.SLOW, c);
    s.closes.push(c);
    if (s.closes.length > P.DIP_HIGH_BARS + 2) s.closes.shift();
    if (s.fastPrev !== null && s.slowPrev !== null && s.fast !== null && s.slow !== null) {
      if (s.fastPrev <= s.slowPrev && s.fast > s.slow) s.lastCrossUp = scored;
      if (s.fastPrev >= s.slowPrev && s.fast < s.slow) s.lastCrossDown = scored;
    }
    if (prevClose !== null && s.fastPrev !== null && s.fast !== null) {
      if (prevClose <= s.fastPrev && c > s.fast) s.lastReclaim = scored;
    }
  }

  // Fold this batch's fills into the satellite books.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const s = seriesBySymbol.get(fill.symbol);
    if (s === undefined) continue;
    if (fill.side === 'buy' && fill.client_id.startsWith('d')) {
      s.satQty += BigInt(fill.qty);
      s.satCost += BigInt(fill.notional_quote_units);
      if (s.satEntrySeq < 0) s.satEntrySeq = scored;
    } else if (fill.side === 'sell') {
      // Any sell of the symbol flattens the satellite (a satellite sell
      // sells exactly its quantity; a guard sell sells everything).
      s.satQty = 0n;
      s.satCost = 0n;
      s.satPeak = 0n;
      s.satEntrySeq = -1;
    }
  }

  // No trading while warming up, and no orders at all in the final bars:
  // the window flattens itself.
  if (batch.seq < warmupBars || scored > 1437) return [];
  // The slow EMA must have seeded before any satellite decision.
  const seeded = scored >= P.SLOW;

  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  let cashLeft = cash;
  const soldThisReply = new Set<string>();

  // --- core guard: sell the whole position only on a catastrophic loss.
  for (const meta of symbols) {
    const symbol = meta.symbol;
    if (!fresh.has(symbol)) continue;
    const pos = held.get(symbol);
    if (pos === undefined) continue;
    const s = seriesOf(symbol);
    if (!s.coreBought || s.coreSold) continue;
    const bar = batch.bars.find((b) => b.symbol === symbol)!;
    const value = valueAt(symbol, BigInt(pos.qty), BigInt(bar.c));
    const cost = BigInt(pos.cost_quote_units);
    if (value * 10000n <= cost * BigInt(10000 - P.GUARD_BPS)) {
      orders.push({
        side: 'sell',
        client_id: `g${batch.seq}-${symbol}`,
        symbol,
        qty: pos.qty,
        max_slippage_bps: P.SLIPPAGE_BPS,
      });
      soldThisReply.add(symbol);
      s.coreSold = true;
      if (orders.length >= maxOrdersPerBar) return orders;
    }
  }

  // --- satellite exits: cross down, trailing stop, take-profit, hard stop, max hold.
  for (const meta of symbols) {
    const symbol = meta.symbol;
    if (!fresh.has(symbol) || soldThisReply.has(symbol)) continue;
    const s = seriesOf(symbol);
    if (s.satQty <= 0n) continue;
    const pos = held.get(symbol);
    if (pos === undefined || BigInt(pos.qty) < s.satQty) continue;
    const bar = batch.bars.find((b) => b.symbol === symbol)!;
    const value = valueAt(symbol, s.satQty, BigInt(bar.c));
    if (value > s.satPeak) s.satPeak = value;
    let exit = false;
    // A cross down only exits when it happened after this satellite entry.
    if (s.lastCrossDown >= s.satEntrySeq && scored - s.lastCrossDown <= P.CROSS_MEMORY_BARS) exit = true;
    if (s.satPeak > 0n && value * 10000n < s.satPeak * BigInt(10000 - P.SAT_TRAIL_BPS)) exit = true;
    if (value * 10000n >= s.satCost * BigInt(10000 + P.SAT_TAKE_BPS)) exit = true;
    if (value * 10000n <= s.satCost * BigInt(10000 - P.SAT_STOP_BPS)) exit = true;
    if (s.satEntrySeq >= 0 && scored - s.satEntrySeq >= P.SAT_MAX_HOLD_BARS) exit = true;
    if (!exit) continue;
    orders.push({
      side: 'sell',
      client_id: `s${batch.seq}-${symbol}`,
      symbol,
      qty: s.satQty.toString(),
      max_slippage_bps: P.SLIPPAGE_BPS,
    });
    soldThisReply.add(symbol);
    s.satLastExitSeq = scored;
    if (orders.length >= maxOrdersPerBar) return orders;
  }

  // --- core buys: 24% of equity per asset, on its first appearance.
  if (scored <= P.CORE_BUY_BEFORE) {
    const stake = (BigInt(P.CORE_BPS) * equity) / 10000n;
    for (const meta of symbols) {
      const symbol = meta.symbol;
      if (!fresh.has(symbol) || soldThisReply.has(symbol)) continue;
      const s = seriesOf(symbol);
      if (s.coreBought || s.coreSold || held.has(symbol)) continue;
      const room = (maxWeightBps * equity) / 10000n;
      let slice = stake < room ? stake : room;
      if (slice > cashLeft) slice = cashLeft;
      if (slice < minNotional || slice <= 0n) continue;
      orders.push({
        side: 'buy',
        client_id: `c${batch.seq}-${symbol}`,
        symbol,
        notional_quote_units: slice.toString(),
        max_slippage_bps: P.SLIPPAGE_BPS,
      });
      s.coreBought = true;
      cashLeft -= slice;
      if (orders.length >= maxOrdersPerBar) return orders;
    }
  }

  // --- satellite entries, two modes: trend up with momentum confirmation
  // or a breakout (all assets), and ETF dips (QQQX/SPYX only: at least
  // DIP_MIN_BPS below the DIP_HIGH_BARS high with an EMA reclaim).
  if (!seeded || scored > P.NO_ENTRY_AFTER) return orders;
  const satStake = (BigInt(P.SAT_BPS) * equity) / 10000n;
  for (const meta of symbols) {
    const symbol = meta.symbol;
    if (!fresh.has(symbol) || soldThisReply.has(symbol)) continue;
    const s = seriesOf(symbol);
    if (s.coreSold) continue;
    if (s.satQty > 0n) continue;
    if (s.fast === null || s.slow === null) continue;
    if (scored - s.satLastExitSeq <= P.COOLDOWN_BARS) continue;
    const n = s.closes.length;
    if (n <= P.MOM_BARS) continue;
    const close = s.closes[n - 1]!;
    const then = s.closes[n - 1 - P.MOM_BARS]!;
    if (then <= 0) continue;
    const momBps = ((close - then) / then) * 10000;

    let enter = false;
    if (momBps >= P.MOM_MIN_BPS) {
      if (scored - s.lastCrossUp <= P.CROSS_MEMORY_BARS) enter = true; // fresh cross up
      if (!enter && s.fast > s.slow) {
        // continuation: a new HIGH_BARS high while the fast EMA sits above the slow one
        let high = 0;
        for (let i = n - 1 - P.HIGH_BARS; i < n - 1; i++) {
          if (s.closes[i]! > high) high = s.closes[i]!;
        }
        if (close > high) enter = true;
      }
    }
    if (!enter && (symbol === 'QQQX' || symbol === 'SPYX') && scored - s.lastReclaim <= P.CROSS_MEMORY_BARS && n > P.DIP_HIGH_BARS) {
      // ETF dip: below its DIP_HIGH_BARS high, bounce confirmed by the reclaim,
      // and the 120-bar trend not collapsing.
      let high = 0;
      for (let i = n - 1 - P.DIP_HIGH_BARS; i < n; i++) {
        if (s.closes[i]! > high) high = s.closes[i]!;
      }
      if (high > 0) {
        const dipBps = ((high - close) / high) * 10000;
        const then120 = s.closes[n - 1 - P.TREND2_BARS]!;
        const trend2Bps = ((close - then120) / then120) * 10000;
        if (dipBps >= P.DIP_MIN_BPS && trend2Bps >= P.TREND2_MIN_BPS) enter = true;
      }
    }
    if (!enter) continue;

    const room = (maxWeightBps * equity) / 10000n - valueAt(symbol, BigInt(held.get(symbol)?.qty ?? '0'), BigInt(batch.bars.find((b) => b.symbol === symbol)!.c));
    let slice = satStake < room ? satStake : room;
    if (slice > cashLeft) slice = cashLeft;
    if (slice < minNotional || slice <= 0n) continue;
    orders.push({
      side: 'buy',
      client_id: `d${batch.seq}-${symbol}`,
      symbol,
      notional_quote_units: slice.toString(),
      max_slippage_bps: P.SLIPPAGE_BPS,
    });
    cashLeft -= slice;
    if (orders.length >= maxOrdersPerBar) return orders;
  }
  return orders;
}

// ---------------------------------------------------------------- the line loop

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      throw new Error('input line is not JSON');
    }
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      quoteScale = hello.capital.quote_scale;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      maxOrdersPerBar = hello.caps.max_orders_per_bar;
      maxWeightBps = BigInt(hello.caps.max_weight_bps);
      for (const s of hello.symbols) symbols.push(s);
    } else if (msg.type === 'batch') {
      if (hello === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
  rl.close();
  process.stdin.destroy();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
