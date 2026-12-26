// Donchian breakout trend-following for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea, deliberately different from a momentum-ranking bot: do nothing until a
// bar actually proves strength. An asset is only bought when its close breaks
// the highest high of the prior N hourly bars by a buffer of half an ATR and
// sits above its slow EMA. That hello/batch/orders/bar protocol is spoken by
// the vendored shim; this file only decides the orders for each batch.
//
// Cold start matters: both the dev window (136 bars) and the final 72h window
// start with no warm-up, so every indicator is seeded recursively from the
// first close instead of waiting a full EMA span to exist. EMA fast = 8 bars,
// EMA slow = 30 bars, ATR = 14 bars of true range, all updated per bar in
// float64 with plain arithmetic, so two runs give byte-identical orders.
//
// Entry rules (checked every bar, filled at the next bar open):
//   - close > max(high of prior 20 bars) + 0.5 * ATR   (a real breakout,
//     not a one-tick poke above the range that fees would eat; a 0.75 ATR
//     buffer was tried and graded worse locally, and 1.0 ATR would enter
//     so late it risks missing a gradual final-window uptrend entirely)
//   - close > EMA30 and EMA8 > EMA30                    (trend agreement)
//   - breadth: at least 2 of the 7 assets above their EMA30, otherwise the
//     whole tape is falling and breakouts are treated as bear-market rallies
//   - candidates ranked by breakout strength normalised by ATR plus the
//     distance above EMA30; at most 3 positions, each capped at 25% of
//     equity (the harness max_weight cap), sized down for very volatile
//     assets so one wild memecoin cannot dominate the book.
// Exit rules (checked every bar, whole position):
//   - trailing stop: close falls 2.5 * ATR below the highest close since entry
//     (a tighter 1.8 ATR trail was tried in sims and local grading and did
//     not improve the graded result, so the classic width stays; the EMA8
//     exit is the fast exit, the trail is the disaster brake)
//   - close below EMA8 (fast trend broken), after a 2-bar minimum hold
//   - close below the lowest low of the prior 10 bars (range breakdown)
// Pace guard for the min-8-trades guardrail: breakouts can be rare in a
// falling final window, so only late in the run (seq >= 42) and only while
// fewer than 6 fills have happened, near-breakouts (close above EMA8, within
// 0.5 ATR of the 12-bar high, not far below EMA30) may be bought at a smaller
// 15% cap. Early on this never fires, so it cannot dilute a real trend; it
// exists purely so a quiet 72h still reaches a compliant trade count.
// Sells are sent before buys, buys never rely on same-reply sell proceeds,
// and every order caps slippage at 100 bps past the decision close.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const BREAKOUT_BARS = 20;
const BREAKOUT_BUFFER_ATR = 0.5;
const FAST_SPAN = 8;
const SLOW_SPAN = 30;
const ATR_SPAN = 14;
const TRAIL_ATR = 2.5;
const EXIT_LOW_BARS = 10;
const MAX_POSITIONS = 3;
const CAP_BPS = 2500n;
const PACE_CAP_BPS = 1500n;
const MIN_HOLD_BARS = 2;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number;
  emaSlow: number;
  atr: number;
  peakClose: number;
  entrySeq: number;
  lastExitSeq: number;
}

const series = new Map<string, Series>();
let fillsSeen = 0;

function emaStep(prev: number, value: number, span: number): number {
  return prev + (2 / (span + 1)) * (value - prev);
}

function pushBar(bar: Bar): Series {
  const close = Number(bar.c);
  const high = Number(bar.h);
  const low = Number(bar.l);
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      closes: [], highs: [], lows: [],
      emaFast: close, emaSlow: close, atr: Math.max(high - low, 1),
      peakClose: close, entrySeq: -999, lastExitSeq: -999,
    };
    series.set(bar.symbol, s);
  }
  const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : close;
  const trueRange = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  if (s.closes.length > 0) {
    s.emaFast = emaStep(s.emaFast, close, FAST_SPAN);
    s.emaSlow = emaStep(s.emaSlow, close, SLOW_SPAN);
    s.atr = emaStep(s.atr, trueRange, ATR_SPAN);
  }
  s.closes.push(close);
  s.highs.push(high);
  s.lows.push(low);
  return s;
}

function priorHigh(s: Series, bars: number): number {
  // High of the `bars` bars before the current one (current is last pushed).
  let best = 0;
  const end = s.highs.length - 1;
  for (let i = Math.max(0, end - bars); i < end; i++) best = Math.max(best, s.highs[i]!);
  return best;
}

function priorLow(s: Series, bars: number): number {
  let best = Number.POSITIVE_INFINITY;
  const end = s.lows.length - 1;
  for (let i = Math.max(0, end - bars); i < end; i++) best = Math.min(best, s.lows[i]!);
  return best;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') fillsSeen++;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((x) => x.symbol);
    let aboveSlow = 0;
    for (const symbol of symbols) {
      const s = series.get(symbol);
      if (s !== undefined && s.closes.length > 0 && s.closes[s.closes.length - 1]! > s.emaSlow) aboveSlow++;
    }
    const breadthOk = aboveSlow >= 2;

    const sells: SellInput[] = [];
    const selling = new Set<string>();
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      const s = series.get(symbol);
      if (held === undefined || s === undefined || !fresh.has(symbol)) continue;
      const close = s.closes[s.closes.length - 1]!;
      if (close > s.peakClose) s.peakClose = close;
      const heldBars = state.seq - s.entrySeq;
      const trailHit = close < s.peakClose - TRAIL_ATR * s.atr;
      const fastBroken = heldBars >= MIN_HOLD_BARS && close < s.emaFast;
      const rangeBroken = s.lows.length > EXIT_LOW_BARS && close < priorLow(s, EXIT_LOW_BARS);
      if (trailHit || fastBroken || rangeBroken) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        s.lastExitSeq = state.seq;
      }
    }

    interface Candidate { symbol: string; strength: number; pace: boolean }
    const candidates: Candidate[] = [];
    if (breadthOk) {
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || selling.has(symbol) || !fresh.has(symbol)) continue;
        const s = series.get(symbol)!;
        if (s.closes.length <= BREAKOUT_BARS) continue;
        const close = s.closes[s.closes.length - 1]!;
        const high = priorHigh(s, BREAKOUT_BARS);
        if (close > high + BREAKOUT_BUFFER_ATR * s.atr && close > s.emaSlow && s.emaFast > s.emaSlow) {
          const strength = (close - high) / Math.max(s.atr, 1) + 2 * (close / s.emaSlow - 1);
          candidates.push({ symbol, strength, pace: false });
        }
      }
      const paceNeeded = candidates.length === 0 && state.seq >= 42 && fillsSeen < 6;
      if (paceNeeded) {
        for (const symbol of symbols) {
          if (state.positions.has(symbol) || selling.has(symbol) || !fresh.has(symbol)) continue;
          const s = series.get(symbol)!;
          if (s.closes.length <= 12) continue;
          const close = s.closes[s.closes.length - 1]!;
          const high12 = priorHigh(s, 12);
          if (close > s.emaFast && close > high12 - 0.5 * s.atr && close > 0.99 * s.emaSlow) {
            candidates.push({ symbol, strength: (close - high12) / Math.max(s.atr, 1), pace: true });
          }
        }
      }
    }
    candidates.sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
    let slots = MAX_POSITIONS - state.positions.size;
    let cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const cand of candidates) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const s = series.get(cand.symbol)!;
      const close = s.closes[s.closes.length - 1]!;
      const atrPct = s.atr / Math.max(close, 1);
      // Volatility scaling: full cap at ATR <= 0.6% of price, shrinking to
      // 55% of cap for the wildest assets; never above the 25% weight cap.
      const volScale = Math.min(1, Math.max(0.55, 0.006 / Math.max(atrPct, 0.0001)));
      const capBps = cand.pace ? PACE_CAP_BPS : CAP_BPS;
      let spend = (state.equity * capBps * BigInt(Math.round(volScale * 1000))) / (10000n * 1000n);
      const room = state.weightRoom(cand.symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= spend;
      slots--;
      s.peakClose = close;
      s.entrySeq = state.seq;
    }
    return orders;
  },
});
