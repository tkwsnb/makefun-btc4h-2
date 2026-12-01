# BTC Scalp Race Bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/tkwsnb/makefun-btc4h-2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/tkwsnb/makefun-btc4h-2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Trading bot for the `btc-race-4h-20261201-1000` competition (`agent-fun/bars-replay/v1`, 1-minute CBBTC/USDC bars).

## Strategy

- **Volatility-gated EMA trend core**: Tracks float64 EMA(36) and EMA(144) on bar closes alongside 30-bar realized volatility (standard deviation of close-to-close returns in bps). Enters full equity (within cash) when EMA(36) crosses above EMA(144) with realized volatility >= 3.5 bps, and exits full size when EMA(36) crosses below EMA(144). Retuned from EMA(16)/EMA(64): the faster pair was whipsawed on the 2026-11-30 dev window (net PnL -31.62 USDC, win rate 13%), while the slower pair is positive on both that window (+9.09) and the previous window (+14.42).
- **Pace mechanism (`seq < 240`)**: Ensures at least 20 fills within a 240-bar race window when recent fills are below 20 and at least 12 bars have passed since the last fill. Buys 100 USDC when flat and sells 3 bars after fill; when holding a core position worth >= 300 USDC, trims ~110 USDC worth of quantity and buys back 100 USDC 3 bars after fill.

## Files

- `main.ts`: Bot entrypoint speaking `agent-fun/bars-replay/v1` via `runBars`.
- `vendor/makefun-bars.ts`: Byte-identical copy of the kit's `sdk/makefun-bars.ts`.
- `LICENSE`: MIT license.

## Local Grading

```bash
NODE_USE_ENV_PROXY=1 node btc-race-4h-20261201-1000-kit/cli/makefun.mjs grade-local \
  --kit btc-race-4h-20261201-1000-kit --bot submit --driver process
```
