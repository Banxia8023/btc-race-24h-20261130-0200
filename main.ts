// BTC 24h race bot for the make.fun bounty btc-race-24h-20261130-0200.
//
// What this bot does
// ------------------
// The bounty is a 24-hour scalp race on 1-minute bars of cbBTC/USDC: the bot
// starts with $1,000 of paper money, reads one closed bar per batch, and
// answers with buy and sell orders. Every order decided on a bar fills at the
// next bar's open, one bar later, and a full-size round trip costs about
// 26 bps in fees, slippage and price impact (about $4.26 on $1,000 at median
// pool depth). The dev gate only lets a bot race if it made money on the
// frozen 24-hour dev window, and the race itself only counts entries with at
// least 1 trade and a maximum drawdown of 25%.
//
// The dev window is a near-random walk (1-minute log returns: mean +0.01 bps,
// std 6.84 bps, lag-1 autocorrelation +0.05; about 25% of bars are flat) over
// a nearly flat day (+0.17% open to close, but a 4.64% intraday range with a
// quiet first half and a volatile second half). In ~1,300 backtested
// configurations every fast scalper (EMA-cross, RSI-Bollinger, ADX, Donchian,
// drift-following, rotation) lost money, and buy-and-hold loses $2.77 after
// costs because the last hour drops 1.47%. The one thing that works is to sit
// in cash and only ride a move once it has clearly started.
//
// Strategy: patient momentum rider, checked on a 30-bar grid.
//   * Every 30 bars (bar 30, 60, 90, ...), compute the trailing 30-minute
//     log-return r30 and the trailing 20-minute log-return r20 of the close.
//   * Buy the full cash balance when r30 exceeds +25 bps: a move that has
//     already run 25 bps in half an hour tends to persist for another
//     quarter hour (past-30m to next-15m correlation +0.108, the only
//     notably positive persistence in the window).
//   * Sell the entire position when r30 falls below -25 bps, or r20 falls
//     below -40 bps: either the rally has reversed or the short window has
//     turned sharply down. No stop-loss, take-profit or trailing stop: the
//     momentum exit fires first, and the tested variants add nothing.
//   * Fallback: if no trade has happened by bar 1000, buy the full cash
//     balance once. This guarantees the 1-trade race guardrail on a quiet
//     window; the momentum exit rule still applies afterwards.
//   * The 30-bar check spacing is essential: checking every bar whipsaws
//     (10 trades, +$8.16), and a 15-bar grid goes negative. Waiting for a
//     move to persist to a grid bar keeps the trade count at 2.
//   * Every order is sent with max_slippage_bps = 100. A rejected order is
//     re-sent on the next decision bar with a fresh client id; the schedule
//     only advances on filled orders, which the bot reads from each batch's
//     fills. The fallback buy is retried on every bar until it fills.
//
// Dev-window result (kit harness, grade-local --driver process, verified on
// this exact file): net PnL +$27.901549, 2 trades, maximum drawdown 0.8435%,
// fees $0.811326, 0 rejected orders; the two graded runs produce identical
// action logs (action_log_sha256 b5306ac5...). One round trip: buy $1,000 at
// bar 810 and sell it all at bar 1260, riding the +3.2% rally and exiting
// before the final hour's -1.47% drop. Race-proxy sub-windows average +$8
// to +$14.
//
// Determinism: the bot decides from the closes it has received, the bar
// count, the fills the harness reports, and the account only. Closes are
// indexed by received bar, not by batch sequence, so a missing minute cannot
// shift the lookback. It never reads the clock, the environment or
// Math.random, so two runs on the same bars produce the same orders, bar for
// bar. It speaks agent-fun/bars-replay/v1 through the kit shim in
// vendor/makefun-bars.ts: one hello, then one batch per bar, and exactly one
// reply of orders per batch, echoing the batch's seq.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing lookback for the entry/exit return, in bars (minutes). */
const LOOKBACK_LONG = 30;
/** Shorter trailing lookback for the fast exit, in bars (minutes). */
const LOOKBACK_SHORT = 20;
/** Decisions happen only on bars that are multiples of this. */
const REBALANCE = 30;
/** Buy when the trailing 30-minute log-return exceeds this, in bps. */
const ENTER_BPS = 25;
/** Sell when the trailing 30-minute log-return falls below this, in bps. */
const EXIT_LONG_BPS = -25;
/** Sell when the trailing 20-minute log-return falls below this, in bps. */
const EXIT_SHORT_BPS = -40;
/** Bar from which the fallback buy fires if no trade has happened yet. */
const FALLBACK_BAR = 1000;
/** Slippage bound on every order, in bps. */
const MAX_SLIPPAGE_BPS = 100;

type Pending = {
  id: string;
  kind: 'buy' | 'sell';
};

/** Closes of the bars received so far, indexed by received-bar count. */
const closes: number[] = [];
let orderCounter = 0;
/** True once any buy has filled (momentum buy or fallback buy). */
let everBought = false;
let pending: Pending | null = null;

function freshId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/**
 * Trailing log-return over the last k received bars, in bps, measured from
 * the current bar back k bars. Null when fewer than k bars have been seen.
 */
function logRet(k: number): number | null {
  const n = closes.length;
  if (n <= k) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - k];
  if (now === undefined || then === undefined || then <= 0 || now <= 0) return null;
  return Math.log(now / then) * 1e4;
}

function sendBuy(notional: bigint): OrderInput {
  const order: OrderInput = {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: freshId(),
  };
  pending = { id: order.client_id as string, kind: 'buy' };
  return order;
}

function sendSell(state: BarsState): OrderInput | null {
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held <= 0n) return null;
  const order: OrderInput = {
    side: 'sell',
    symbol: SYMBOL,
    qty: held,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: freshId(),
  };
  pending = { id: order.client_id as string, kind: 'sell' };
  return order;
}

await runBars({
  onBatch(state, batch) {
    // A warm-up batch cannot be traded on; just build history.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Settle the order sent on an earlier batch from this batch's fills.
    if (pending !== null) {
      const fill = batch.fills.find((f) => f.client_id === pending!.id);
      if (fill === undefined) {
        // No verdict yet: the order is still in flight, send nothing.
        return [];
      }
      if (fill.status === 'filled' && pending.kind === 'buy') {
        everBought = true;
      }
      // A rejected order clears pending and is re-sent by the rules below.
      pending = null;
    }

    // A minute with no CBBTC bar carries no new close: state.close() would
    // return the previous minute's close, so skip the bar entirely instead
    // of pushing a duplicate close that would shift the lookback.
    if (!batch.bars.some((b) => b.symbol === SYMBOL)) return [];

    // Record this bar's close; the bar index is the count of bars seen.
    closes.push(Number(close));
    const bar = closes.length - 1;

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const hasPosition = held > 0n;

    // Fallback: guarantee at least one trade if the window stays quiet.
    // Retried on every bar until it fills, so a rejection cannot strand it.
    if (!hasPosition && !everBought && bar >= FALLBACK_BAR) {
      if (state.cash > 0n) return [sendBuy(state.cash)];
      return [];
    }

    // The momentum rule only fires on the 30-bar grid, once the lookback
    // is available.
    if (bar < LOOKBACK_LONG || bar % REBALANCE !== 0) return [];
    const r30 = logRet(LOOKBACK_LONG);
    const r20 = logRet(LOOKBACK_SHORT);
    if (r30 === null || r20 === null) return [];

    if (!hasPosition) {
      if (r30 > ENTER_BPS) {
        if (state.cash > 0n) return [sendBuy(state.cash)];
      }
      return [];
    }

    if (r30 < EXIT_LONG_BPS || r20 < EXIT_SHORT_BPS) {
      const order = sendSell(state);
      if (order === null) return [];
      return [order];
    }
    return [];
  },
});
