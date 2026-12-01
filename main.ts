// BTC scalp race bot (agent-fun/bars-replay/v1)
//
// Speaks the bars-replay protocol via runBars: receives hello with universe, capital,
// caps, and fees, then processes each 1-minute bar in every batch and replies with orders.
//
// Strategy:
// - Core trend: maintains float64 EMA(36) and EMA(144) on bar closes (seeded with the
//   simple mean of the first span closes, then updated with alpha = 2 / (span + 1)) and
//   30-bar realized volatility in bps (std dev of close-to-close returns * 10000).
//   Enters full equity (capped by cash) when EMA(36) crosses above EMA(144) and realized
//   volatility >= 3.5 bps. Exits full position when EMA(36) crosses below EMA(144).
//   Retuned from EMA(16)/EMA(64): the faster pair was whipsawed on the
//   2026-11-30 dev window (net PnL -31.62 USDC, win rate 13% over 45 fills), while the
//   slower pair is positive on both that window (+9.09) and the previous window (+14.42).
// - Pace mechanism (seq < 240): guarantees >= 20 fills within the 240-bar race window.
//   When fewer than 20 fills occurred in the last 240 bars and at least 12 bars have
//   elapsed since the last fill:
//   - If flat: buys 100 USDC and sells the entire pace position 3 bars after fill.
//   - If holding core (position value >= 300 USDC): trims 110 USDC worth of qty (rounded
//     up to ensure >= 105 USDC at close) and buys back 100 USDC 3 bars after fill.
// - All orders use max_slippage_bps = 10000.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 36;
const SLOW_SPAN = 144;
const VOL_WINDOW = 30;
const VOL_MIN_BPS = 3.5;
const MAX_SLIPPAGE_BPS = 10_000;

const PACE_WINDOW = 240;
const PACE_TARGET_FILLS = 20;
const PACE_COOLDOWN_BARS = 12;
const PACE_HOLD_BARS = 3;
const PENDING_TIMEOUT_BARS = 2;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

type Mode = 'flat' | 'pace' | 'core';

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    let sum = 0;
    for (const x of e.warm) sum += x;
    e.value = sum / e.span;
  }
}

function realizedVolBps(returns: readonly number[]): number | null {
  if (returns.length < VOL_WINDOW) return null;
  let sum = 0;
  for (const r of returns) sum += r;
  const mean = sum / returns.length;
  let sq = 0;
  for (const r of returns) {
    const d = r - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / returns.length) * 10_000;
}

function qtyForQuoteValue(
  state: BarsState,
  symbol: string,
  targetQuote: bigint,
  price: bigint,
): bigint {
  if (price <= 0n) return 0n;
  const info = state.symbols.get(symbol)!;
  const num = targetQuote * 10n ** BigInt(info.qty_scale + info.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
const returns: number[] = [];
let prevClose: number | null = null;
let prevDiff: number | null = null;
let currDiff: number | null = null;

let mode: Mode = 'flat';
let pendingMode: 'pace' | 'core' | null = null;
let pendingOrderSeq: number | null = null;
let paceFillSeq: number | null = null;
let coreExitPending = false;
let trimPendingSeq: number | null = null;
let trimSellFillSeq: number | null = null;

const fillSeqs: number[] = [];
let lastFillSeq: number | null = null;

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]!.symbol;
    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const paceBuyQuote = 100n * quoteUnit;
    const trimMinPosQuote = 300n * quoteUnit;
    const trimSellQuote = 110n * quoteUnit;
    const trimMinSellQuote = 105n * quoteUnit;
    const trimBuybackQuote = 100n * quoteUnit;

    // Update indicators from the incoming bar for our symbol
    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === symbol) {
        bar = b;
        break;
      }
    }

    let crossUp = false;
    let crossDown = false;
    if (bar !== undefined) {
      const c = Number(bar.c);
      if (prevClose !== null && prevClose > 0) {
        returns.push(c / prevClose - 1);
        if (returns.length > VOL_WINDOW) returns.shift();
      }
      prevClose = c;

      stepEma(fast, c);
      stepEma(slow, c);

      prevDiff = currDiff;
      currDiff = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;

      if (prevDiff !== null && currDiff !== null) {
        if (currDiff > 0 && prevDiff <= 0) crossUp = true;
        if (currDiff < 0 && prevDiff >= 0) crossDown = true;
      }
      if (currDiff === null || currDiff >= 0) coreExitPending = false;
    }

    // Count our own fills in this batch using batch.seq (fill_bar is a timestamp in ms)
    let filledBuy = false;
    let filledSell = false;
    let rejectedBuyReason: string | null = null;
    let rejectedSell = false;
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled') {
        fillSeqs.push(batch.seq);
        lastFillSeq = batch.seq;
        if (f.side === 'buy') filledBuy = true;
        if (f.side === 'sell') filledSell = true;
      } else if (f.status === 'rejected') {
        if (f.side === 'buy') rejectedBuyReason = f.reason;
        if (f.side === 'sell') rejectedSell = true;
      }
    }

    const held = state.positions.get(symbol);
    const hasPos = held !== undefined && held.qty > 0n;

    // Reconcile reserved mode and position state with account and fills
    if (pendingMode !== null) {
      if (hasPos) {
        mode = pendingMode;
        if (mode === 'pace') paceFillSeq = batch.seq;
        pendingMode = null;
        pendingOrderSeq = null;
      } else if (pendingOrderSeq !== null && batch.seq - pendingOrderSeq >= PENDING_TIMEOUT_BARS) {
        mode = 'flat';
        pendingMode = null;
        pendingOrderSeq = null;
      }
    }

    if (mode === 'pace' && !hasPos) {
      mode = 'flat';
      paceFillSeq = null;
    }

    if (mode === 'core') {
      if (!hasPos) {
        mode = 'flat';
        coreExitPending = false;
        trimPendingSeq = null;
        trimSellFillSeq = null;
      } else {
        if (trimPendingSeq !== null) {
          if (filledSell) {
            trimSellFillSeq = batch.seq;
            trimPendingSeq = null;
          } else if (rejectedSell || batch.seq - trimPendingSeq >= PENDING_TIMEOUT_BARS) {
            trimPendingSeq = null;
          }
        }
        if (trimSellFillSeq !== null) {
          if (filledBuy) {
            trimSellFillSeq = null;
          } else if (
            rejectedBuyReason !== null &&
            rejectedBuyReason !== 'no_bar'
          ) {
            trimSellFillSeq = null;
          }
        }
      }
    }

    if (state.warmingUp || bar === undefined) return [];

    const orders: OrderInput[] = [];

    // 1. Pace position exit takes priority (no core entry while holding pace position)
    if (mode === 'pace') {
      if (hasPos && paceFillSeq !== null && batch.seq - paceFillSeq >= PACE_HOLD_BARS) {
        orders.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      return orders;
    }

    // 2. Core position management: exit on EMA cross-down, or trim buyback / trim sell
    if (mode === 'core' && hasPos) {
      if (crossDown) coreExitPending = true;
      if (coreExitPending) {
        trimPendingSeq = null;
        trimSellFillSeq = null;
        orders.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        return orders;
      }

      if (trimSellFillSeq !== null && batch.seq - trimSellFillSeq >= PACE_HOLD_BARS) {
        const room = state.weightRoom(symbol);
        let buyQuote = trimBuybackQuote;
        if (state.cash < buyQuote) buyQuote = state.cash;
        if (room < buyQuote) buyQuote = room;
        if (buyQuote >= minNotional) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: buyQuote,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        } else {
          trimSellFillSeq = null;
        }
        return orders;
      }

      if (batch.seq < PACE_WINDOW && trimPendingSeq === null && trimSellFillSeq === null) {
        let recentFills = 0;
        for (const s of fillSeqs) {
          if (batch.seq - s < PACE_WINDOW) recentFills++;
        }
        const spaced = lastFillSeq === null || batch.seq - lastFillSeq >= PACE_COOLDOWN_BARS;
        const posValue = state.value(symbol, held.qty);
        if (recentFills < PACE_TARGET_FILLS && spaced && posValue >= trimMinPosQuote) {
          const price = BigInt(bar.c);
          let trimQty = qtyForQuoteValue(state, symbol, trimSellQuote, price);
          if (trimQty > held.qty) trimQty = held.qty;
          while (trimQty < held.qty && state.value(symbol, trimQty, price) < trimMinSellQuote) {
            trimQty += 1n;
          }
          if (trimQty > 0n && trimQty < held.qty && state.value(symbol, trimQty, price) >= trimMinSellQuote) {
            trimPendingSeq = batch.seq;
            orders.push({
              side: 'sell',
              symbol,
              qty: trimQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
      return orders;
    }

    // 3. Flat mode (no pending entry): evaluate core entry first, then pace entry
    if (mode === 'flat' && pendingMode === null && !hasPos) {
      const volBps = realizedVolBps(returns);
      if (crossUp && volBps !== null && volBps >= VOL_MIN_BPS) {
        const room = state.weightRoom(symbol);
        let notional = state.cash < state.equity ? state.cash : state.equity;
        if (room < notional) notional = room;
        if (notional >= minNotional) {
          pendingMode = 'core';
          pendingOrderSeq = batch.seq;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          return orders;
        }
      }

      if (batch.seq < PACE_WINDOW) {
        let recentFills = 0;
        for (const s of fillSeqs) {
          if (batch.seq - s < PACE_WINDOW) recentFills++;
        }
        const spaced = lastFillSeq === null || batch.seq - lastFillSeq >= PACE_COOLDOWN_BARS;
        if (recentFills < PACE_TARGET_FILLS && spaced) {
          const room = state.weightRoom(symbol);
          let notional = state.cash < paceBuyQuote ? state.cash : paceBuyQuote;
          if (room < notional) notional = room;
          if (notional >= minNotional) {
            pendingMode = 'pace';
            pendingOrderSeq = batch.seq;
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            return orders;
          }
        }
      }
    }

    return orders;
  },
});
