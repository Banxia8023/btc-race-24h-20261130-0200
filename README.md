# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Banxia8023/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Banxia8023/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A trading bot for the make.fun bounty "Race a BTC trading bot live for 24 hours". One self-contained Node 22 program (`main.ts`, standard library only plus the kit's vendored shim) that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, with $1,000 of paper money.

## Strategy

The dev window is a near-random walk (1-minute log returns: mean +0.01 bps, std 6.84 bps; ~25% of bars flat) over a nearly flat day (+0.17% open to close, but a 4.64% intraday range with a quiet first half and a volatile second half). A full-size round trip costs about 26 bps in fees, slippage and price impact, so in ~1,300 backtested configurations every fast scalper (EMA-cross, RSI-Bollinger, ADX, Donchian, drift-following, rotation) lost money, and buy-and-hold loses $2.77 after costs because the last hour drops 1.47%. The bot therefore sits in cash and only rides a move once it has clearly started:

- **Patient momentum, checked on a 30-bar grid:** every 30 bars, buy the full cash balance when the trailing 30-minute log-return exceeds +25 bps — a move that has already run 25 bps in half an hour tends to persist for another quarter hour (past-30m to next-15m correlation +0.108, the only notably positive persistence in the window).
- **Exit on reversal:** sell the entire position when the trailing 30-minute log-return falls below -25 bps, or the trailing 20-minute log-return falls below -40 bps. No stop-loss, take-profit or trailing stop: the momentum exit fires first, and the tested variants add nothing.
- **Fallback:** if no trade has happened by bar 1000, buy the full cash balance once, guaranteeing the race's 1-trade guardrail on a quiet window; the momentum exit rule still applies afterwards.
- **Robustness:** the 30-bar check spacing is essential — checking every bar whipsaws (10 trades, +$8.16) and a 15-bar grid goes negative. Every order uses `max_slippage_bps = 100`; a rejected order is re-sent with a fresh client id, and the schedule only advances on filled orders read from each batch's fills. Closes are indexed by received bar, so a missing minute cannot shift the lookback.

Graded on the frozen dev window with the kit's own harness (grade-local): **net PnL +$27.90, 2 trades, 0.84% maximum drawdown, $0.81 fees** — one round trip, buying $1,000 at bar 810 and selling it all at bar 1260, riding the +3.2% rally and exiting before the final hour's -1.47% drop. Race-proxy sub-windows of the dev window average +$8 to +$14.

## Files

- `main.ts` — the bot (speaks `agent-fun/bars-replay/v1` through the shim)
- `vendor/makefun-bars.ts` — the kit's bot shim, byte-identical to `sdk/makefun-bars.ts` in the competition kit

## Run it

Grade it on the dev window the way the server does (from inside the unpacked kit):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <path-to-this-repo> --driver process
```
