// Mean-reversion bot for the stocks 24h race (agent-fun/bars-replay/v1).
//
// Idea, from first principles: over a 24h window of one-minute bars the four
// xStocks drift slowly but wobble minute to minute. A price that has fallen
// far below its own recent average tends to crawl back toward it, and a price
// that has climbed back to the average has used up the reversion. So per
// symbol, over a trailing 240-minute window of log closes:
//
//   z = (log close - mean of log closes) / stddev of log closes
//
//   - buy when z falls below -2 (an unusually deep dip),
//   - add once more if it keeps falling to z below -3 (averaging down once),
//   - sell the whole position when z climbs back above 0 (reversion done),
//     or at +2.00% over cost (take profit), or at -1.50% under cost (stop).
//
// Sizing: each buy spends half of the cash still unspent in that reply,
// capped by the 50%-of-equity weight limit, so two symbols signalling at
// once split the cash and no single position can dominate. A sell always
// empties the position. Orders are capped at 100 bps of slippage past the
// close they were decided on, so a fill into a sudden gap is refused and
// retried on the next bar instead of filled for almost nothing.
//
// Safety: if equity ever falls more than 10% below its running peak this
// session, no new positions are opened (exits still run). Nothing here reads
// the clock, the environment or Math.random: every decision is a pure
// function of the bars received, so two runs on the same window produce
// identical orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Minutes of log closes in the trailing window behind z. */
const WINDOW = 240;
/** Enter on a dip this many standard deviations below the window mean. */
const ENTER_Z = -2.0;
/** Add once more if the dip deepens to this z. */
const ADD_Z = -3.5;
/** Exit once the price has reverted to (or above) its window mean. */
const EXIT_Z = 0.0;
/** Take profit at this return over cost, in basis points. */
const TAKE_PROFIT_BPS = 200;
/** Stop out at this loss under cost, in basis points. */
const STOP_LOSS_BPS = 150;
/** Each buy spends this share of the cash still unspent in the reply. */
const STAKE_NUM = 1n;
const STAKE_DEN = 2n;
/** Stop opening new positions once equity is this far below its peak (bps). */
const GUARD_BPS = 1000;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  /** Log closes of the trailing window, oldest first, at most WINDOW long. */
  closes: number[];
  /** Running sum and sum of squares of `closes`, for mean and variance. */
  sum: number;
  sumSq: number;
  /** Whether the one scale-in buy has already been used for this position. */
  added: boolean;
}

const series = new Map<string, Series>();

function track(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = { closes: [], sum: 0, sumSq: 0, added: false }));
  const x = Math.log(Number(bar.c));
  s.closes.push(x);
  s.sum += x;
  s.sumSq += x * x;
  if (s.closes.length > WINDOW) {
    const old = s.closes.shift()!;
    s.sum -= old;
    s.sumSq -= old * old;
  }
}

/** The symbol's z-score against its trailing window, or null before WINDOW bars. */
function zScore(s: Series): number | null {
  if (s.closes.length < WINDOW) return null;
  const mean = s.sum / WINDOW;
  const variance = s.sumSq / WINDOW - mean * mean;
  if (!(variance > 0)) return null;
  return (s.closes[s.closes.length - 1] - mean) / Math.sqrt(variance);
}

/** Return of a held position over its cost, in basis points (integer math). */
function returnBps(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): bigint {
  const value = state.value(symbol, held.qty);
  if (held.cost === 0n) return 0n;
  return ((value - held.cost) * BPS) / held.cost;
}

let peakEquity: bigint | null = null;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) track(bar);
    if (state.warmingUp) return [];

    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    const guarded = (peakEquity - state.equity) * BPS > peakEquity * BigInt(GUARD_BPS);

    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol)) continue;
      const z = zScore(s);
      if (z === null) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const ret = returnBps(state, symbol, held);
        if (z > EXIT_Z || ret >= BigInt(TAKE_PROFIT_BPS) || ret <= -BigInt(STOP_LOSS_BPS)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.added = false;
        } else if (!s.added && z < ADD_Z && !guarded) {
          // One scale-in while the dip deepens; sized like an entry below.
          // `added` is only set once the order is actually placed, so a
          // buy skipped for lack of cash is retried on the next bar.
          buys.push({ side: 'buy', symbol, notional_quote_units: 0n, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      if (!guarded && z < ENTER_Z) {
        buys.push({ side: 'buy', symbol, notional_quote_units: 0n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Sells first, then buys; size the buys in universe order against the
    // cash this reply has not spent yet. A sell's proceeds land at the next
    // open and never fund a buy of this reply.
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let cash = state.cash;
    let room = caps.max_open_positions - state.positions.size;
    for (const buy of buys) {
      if (orders.length >= caps.max_orders_per_bar) break;
      // A scale-in adds to a position that already exists, so it needs no
      // new open-position slot; a fresh entry does.
      const isAdd = state.positions.get(buy.symbol) !== undefined;
      if (!isAdd && room <= 0) break;
      let stake = (cash * STAKE_NUM) / STAKE_DEN;
      const weightRoom = state.weightRoom(buy.symbol);
      if (stake > weightRoom) stake = weightRoom;
      if (cash < stake) stake = cash;
      if (stake < minNotional) continue;
      orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= stake;
      if (isAdd) series.get(buy.symbol)!.added = true;
      else room--;
    }
    return orders;
  },
});
