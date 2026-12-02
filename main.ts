// BTC scalp race bot — EMA(36)/EMA(144) trend core plus a pace mechanism.
//
// The harness speaks agent-fun/bars-replay/v1: it sends hello first, then one
// batch per bar, and this bot answers every batch with the orders to fill at
// the next bar's open. A buy decided on one bar fills at the next bar's open,
// so every decision here works off closed bars only: the close of the bar in
// the batch being answered is the freshest price the bot may use.
//
// Strategy, in short. The core rides the trend: the fast EMA(36) of closes
// against the slow EMA(144), entering on a cross up when the realised
// volatility of the last 30 bars is at least 3.5 bps, and leaving on a cross
// down. The slower pair was chosen because it made money on both dev windows
// on record, while the faster pairs lost on the newer window. The pace
// mechanism keeps the trade count up while the race window is short: while
// seq is below 240 it tops the fill count up towards 20 with small 100 USDC
// round trips, trimming the core position instead when one is held. Long only,
// one position at a time, deterministic throughout: no clock, no randomness,
// no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend core: EMA spans, volatility window and entry threshold.
const EMA_FAST_SPAN = 36;
const EMA_SLOW_SPAN = 144;
const VOL_WINDOW = 30; // bars of returns
const VOL_MIN_BPS = 3.5;

// Pace mechanism: only while the race window is young, keep fills coming.
const PACE_BEFORE_SEQ = 240;
const PACE_TARGET_FILLS = 20;
const PACE_MIN_GAP_BARS = 12;
const PACE_HOLD_BARS = 3;
const PACE_NOTIONAL_USDC = 100;
const TRIM_SELL_USDC = 110;
const TRIM_FLOOR_USDC = 105;
const CORE_TRIM_MIN_VALUE_USDC = 300;

const MAX_SLIPPAGE_BPS = 10000;

type Mode = 'flat' | 'pace' | 'core';
type Purpose = 'pace-buy' | 'pace-sell' | 'core-buy' | 'core-sell' | 'trim-sell' | 'trim-buyback';

interface Awaiting {
  clientId: string;
  side: 'buy' | 'sell';
  placedSeq: number;
  purpose: Purpose;
  nextMode: Mode;
}

// Indicator state, built bar by bar from closes in USDC per cbBTC.
const closes: number[] = [];
let fastEma: number | null = null;
let slowEma: number | null = null;
let prevDiff: number | null = null;

// Position mode and the order currently waiting for a fill.
let mode: Mode = 'flat';
let awaiting: Awaiting | null = null;
let sellAtSeq: number | null = null;
let buybackAtSeq: number | null = null;

// Filled orders, by the bar they filled on, for the pace count.
const fillBars: number[] = [];
let lastFillBar: number | null = null;

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// Population standard deviation of the given values.
function stddev(values: number[]): number {
  const m = mean(values);
  let sq = 0;
  for (const v of values) {
    const d = v - m;
    sq += d * d;
  }
  return Math.sqrt(sq / values.length);
}

// How many quote units a USDC amount is (quote scale 6: 1 USDC = 1_000_000).
function quoteUnits(usdc: number, quoteScale: number): bigint {
  return BigInt(usdc) * 10n ** BigInt(quoteScale);
}

// Quantity (raw units at qty scale) worth `usdc` at `priceRaw`, rounded up so
// the value is at least the target.
function qtyForUsdc(usdc: number, priceRaw: bigint, priceScale: number, qtyScale: number): bigint {
  const numerator = BigInt(usdc) * 10n ** BigInt(priceScale + qtyScale);
  return (numerator + priceRaw - 1n) / priceRaw;
}

function onBatch(state: BarsState, batch: Batch) {
  const symbol = state.symbols.get(SYMBOL);
  if (symbol === undefined) return [];
  const priceScale = symbol.price_scale;
  const qtyScale = symbol.qty_scale;
  const quoteScale = state.hello.capital.quote_scale;

  // 1. Fold in the fills this batch reports, and settle any order we placed.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === 'filled') {
      // A fill is counted at the seq of the batch that reports it: fill_bar
      // on the wire is the fill's timestamp in ms, not a bar number, so the
      // pace timers below all work off batch.seq.
      fillBars.push(batch.seq);
      lastFillBar = batch.seq;
      if (awaiting !== null && fill.client_id === awaiting.clientId) {
        if (awaiting.side === 'buy') {
          mode = awaiting.nextMode;
          if (awaiting.purpose === 'pace-buy') sellAtSeq = batch.seq + PACE_HOLD_BARS;
        } else if (awaiting.purpose === 'trim-sell') {
          buybackAtSeq = batch.seq + PACE_HOLD_BARS;
        } else {
          mode = 'flat';
        }
        awaiting = null;
      }
    } else if (awaiting !== null && fill.client_id === awaiting.clientId) {
      // Rejected: the order is gone, the mode is unchanged.
      awaiting = null;
    }
  }

  // An order still unfilled two bars after it was placed is dropped.
  if (awaiting !== null && batch.seq - awaiting.placedSeq >= 2) awaiting = null;

  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (heldQty === 0n && awaiting === null) {
    // Nothing held and nothing on the way: back to flat, timers cleared.
    mode = 'flat';
    sellAtSeq = null;
    buybackAtSeq = null;
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  // 2. Indicators from this bar's close.
  const price = Number(bar.c) / 10 ** priceScale;
  closes.push(price);
  const count = closes.length;
  if (count === EMA_FAST_SPAN) fastEma = mean(closes.slice(0, EMA_FAST_SPAN));
  else if (count > EMA_FAST_SPAN && fastEma !== null) {
    const alpha = 2 / (EMA_FAST_SPAN + 1);
    fastEma = price * alpha + fastEma * (1 - alpha);
  }
  if (count === EMA_SLOW_SPAN) slowEma = mean(closes.slice(0, EMA_SLOW_SPAN));
  else if (count > EMA_SLOW_SPAN && slowEma !== null) {
    const alpha = 2 / (EMA_SLOW_SPAN + 1);
    slowEma = price * alpha + slowEma * (1 - alpha);
  }

  let volBps: number | null = null;
  if (count > VOL_WINDOW) {
    const returns: number[] = [];
    for (let i = count - VOL_WINDOW; i < count; i++) {
      returns.push(closes[i] / closes[i - 1] - 1);
    }
    volBps = stddev(returns) * 10000;
  }

  let crossUp = false;
  let crossDown = false;
  if (fastEma !== null && slowEma !== null) {
    const diff = fastEma - slowEma;
    if (prevDiff !== null) {
      crossUp = prevDiff <= 0 && diff > 0;
      crossDown = prevDiff >= 0 && diff < 0;
    }
    prevDiff = diff;
  }

  if (state.warmingUp) return [];
  if (awaiting !== null) return [];

  const priceRaw = BigInt(bar.c);

  // 3. Core exit: a cross down closes the whole core position.
  if (mode === 'core' && crossDown && heldQty > 0n) {
    const clientId = state.clientId();
    awaiting = { clientId, side: 'sell', placedSeq: batch.seq, purpose: 'core-sell', nextMode: 'flat' };
    buybackAtSeq = null;
    return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
  }

  // 4. Pace sell: three bars after the pace buy filled, sell it all. The
  // three-bar hold is what keeps the round trip cheap: the buy and the sell
  // are priced a few opens apart, so the pair pays the spread and the pool
  // impact twice but never sits through a trend move it was not bought for.
  if (mode === 'pace' && sellAtSeq !== null && batch.seq >= sellAtSeq && heldQty > 0n) {
    const clientId = state.clientId();
    awaiting = { clientId, side: 'sell', placedSeq: batch.seq, purpose: 'pace-sell', nextMode: 'flat' };
    sellAtSeq = null;
    return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
  }

  // 5. Trim buyback: three bars after the trim sell, buy 100 USDC back.
  if (mode === 'core' && buybackAtSeq !== null && batch.seq >= buybackAtSeq) {
    const clientId = state.clientId();
    awaiting = { clientId, side: 'buy', placedSeq: batch.seq, purpose: 'trim-buyback', nextMode: 'core' };
    buybackAtSeq = null;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: quoteUnits(PACE_NOTIONAL_USDC, quoteScale), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
  }

  // 6. Pace: while the window is young and fills are scarce, top them up.
  // Flat, it buys 100 USDC and sells three bars after the fill. Holding a
  // core position worth at least 300 USDC, it trims instead: sells about
  // 110 USDC of it and buys 100 USDC back three bars later.
  if (batch.seq < PACE_BEFORE_SEQ) {
    const recentFills = fillBars.filter((f) => f > batch.seq - PACE_BEFORE_SEQ).length;
    const gapOk = lastFillBar === null || batch.seq - lastFillBar >= PACE_MIN_GAP_BARS;
    if (recentFills < PACE_TARGET_FILLS && gapOk) {
      if (mode === 'flat' && heldQty === 0n) {
        const clientId = state.clientId();
        awaiting = { clientId, side: 'buy', placedSeq: batch.seq, purpose: 'pace-buy', nextMode: 'pace' };
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: quoteUnits(PACE_NOTIONAL_USDC, quoteScale), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
      }
      if (mode === 'core' && heldQty > 0n) {
        const value = state.value(SYMBOL, heldQty, priceRaw);
        if (value >= quoteUnits(CORE_TRIM_MIN_VALUE_USDC, quoteScale)) {
          let qty = qtyForUsdc(TRIM_SELL_USDC, priceRaw, priceScale, qtyScale);
          if (qty > heldQty) qty = heldQty;
          // A partial sell under 100 USDC is refused unless it empties the
          // position, so keep the trim at or above the 105 USDC floor.
          while (state.value(SYMBOL, qty, priceRaw) < quoteUnits(TRIM_FLOOR_USDC, quoteScale) && qty < heldQty) qty += 1n;
          const clientId = state.clientId();
          awaiting = { clientId, side: 'sell', placedSeq: batch.seq, purpose: 'trim-sell', nextMode: 'core' };
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
        }
      }
    }
  }

  // 7. Core entry: cross up with enough volatility, flat, buy with all cash.
  // No core entry is taken while a pace position is held: the pace sell
  // comes first.
  if (mode === 'flat' && heldQty === 0n && crossUp && volBps !== null && volBps >= VOL_MIN_BPS) {
    const cash = state.cash;
    if (cash >= quoteUnits(PACE_NOTIONAL_USDC, quoteScale)) {
      const clientId = state.clientId();
      awaiting = { clientId, side: 'buy', placedSeq: batch.seq, purpose: 'core-buy', nextMode: 'core' };
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
    }
  }

  return [];
}

await runBars({ onBatch });
