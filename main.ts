// Calm Tide — deterministic hourly Solana trading bot (agent-fun/bars-replay/v1).
//
// Idea: stay invested like buy-and-hold unless the tape clearly turns down.
// Every 12 bars the bot scores each asset by volatility-normalised multi-horizon
// momentum (6h/24h/48h log returns), tilts weights mildly toward the stronger
// names (exp tilt, 24% cap per asset, assets scoring below -1 dropped), and sets
// total exposure asymmetrically from market breadth and the median 24h return:
// full (~98%) in an up/flat tape, ~40% when breadth sags, ~5% in a clear
// downtrend. Between rebalances it only trades when a position drifts more than
// 5% of equity from target, which keeps turnover (and the fee + slippage +
// pool-impact cost of every trade) low. Hard risk limits: 10% stop per position
// versus cost, and target exposure scaled to 60%/35% when equity drawdown from
// its peak passes 8%/13%. No clock, no randomness, no network: two runs on the
// same bars produce byte-identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between target recomputations
const BAND = 0.05; // trade only when |target - current| exceeds this share of equity
const STARTER_WEIGHT = 0.135; // cold-start weight per asset (7 assets -> 94.5% invested)
const CAP = 0.24; // per-asset target cap (harness max_weight is 25%)
const TILT = 0.25; // exp-tilt strength toward momentum winners
const DROP_SCORE = -1.0; // drop assets whose momentum score falls below this
const EXPO_FULL = 0.98;
const EXPO_MID = 0.4;
const EXPO_LOW = 0.05;
const STOP = 0.1; // exit a position 10% under its cost
const MAX_SLIPPAGE_BPS = 400;
const MIN_TRADE_QUOTE = 5_000_000n; // 5 USDC; harness minimum notional is 1 USDC

const history = new Map<string, number[]>(); // closes per symbol, oldest first
let targets = new Map<string, number>(); // target weight per symbol
let peakEquity = 0;
let ordersSent = 0;

function logReturn(closes: number[], bars: number): number {
  if (closes.length < 3) return 0;
  const k = Math.min(bars, closes.length - 1);
  const latest = closes[closes.length - 1];
  const earlier = closes[closes.length - 1 - k];
  // A zero/negative endpoint would make the log NaN and silently poison every
  // downstream score, breadth count and target weight; treat it as no signal.
  if (!(latest > 0) || !(earlier > 0)) return 0;
  return Math.log(latest / earlier);
}

function hourlyVol(closes: number[], bars = 24): number {
  if (closes.length < 4) return 0.01;
  const from = Math.max(1, closes.length - bars);
  const rets: number[] = [];
  for (let i = from; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Momentum score: blended log returns per unit of 24h volatility. */
function score(closes: number[]): number {
  const blended = 0.3 * logReturn(closes, 48) + 0.5 * logReturn(closes, 24) + 0.2 * logReturn(closes, 6);
  return blended / (hourlyVol(closes) * Math.sqrt(24));
}

function computeTargets(symbols: string[], equity: number): Map<string, number> {
  const scores = new Map<string, number>();
  const dayReturns: number[] = [];
  for (const s of symbols) {
    const closes = history.get(s) ?? [];
    scores.set(s, score(closes));
    dayReturns.push(logReturn(closes, 24));
  }
  const breadth = dayReturns.filter((r) => r > 0).length / symbols.length;
  const marketDay = median(dayReturns);

  // Asymmetric exposure: only de-risk on a clearly negative tape, so an
  // uptrend is ridden at near-full exposure instead of being timed away.
  let exposure = EXPO_FULL;
  if (breadth <= 0.3 || marketDay < -0.015) exposure = EXPO_LOW;
  else if (breadth <= 0.45 || marketDay < 0) exposure = EXPO_MID;

  // Drawdown derisking against the equity peak seen so far.
  if (peakEquity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.13) exposure *= 0.35;
    else if (drawdown > 0.08) exposure *= 0.6;
  }

  const weights = new Map<string, number>();
  let total = 0;
  for (const s of symbols) {
    const sc = scores.get(s) ?? 0;
    if (sc < DROP_SCORE) continue;
    const w = Math.exp(TILT * Math.max(-1.5, Math.min(1.5, sc)));
    weights.set(s, w);
    total += w;
  }
  const out = new Map<string, number>();
  for (const s of symbols) {
    const w = weights.get(s);
    out.set(s, w === undefined || total === 0 ? 0 : Math.min(CAP, (exposure * w) / total));
  }
  return out;
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    for (const bar of batch.bars) {
      const close = Number(BigInt(bar.c));
      // Skip a malformed (non-positive / non-finite) close rather than letting
      // it enter the history window, where it would corrupt volatility and
      // momentum for the next 96 bars.
      if (!Number.isFinite(close) || close <= 0) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      if (closes.length > 96) closes.shift();
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const tradeBar = state.seq - state.warmupBars;
    const historyLen = Math.max(...symbols.map((s) => (history.get(s) ?? []).length));

    if (tradeBar % REBALANCE_EVERY === 0) {
      if (tradeBar === 0 && historyLen <= 2) {
        // Cold start with no warm-up: begin near buy-and-hold, tilt later.
        targets = new Map(symbols.map((s) => [s, STARTER_WEIGHT]));
      } else {
        targets = computeTargets(symbols, equity);
      }
    }

    // Hard stop: a position 10% under cost is targeted to zero immediately.
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (pos !== undefined && pos.qty > 0n && pos.cost > 0n) {
        const value = state.value(s, pos.qty);
        if (value * 100n < pos.cost * BigInt(Math.round((1 - STOP) * 100))) targets.set(s, 0);
      }
    }

    // Guardrail insurance: at least 8 trades must happen; if activity has been
    // too quiet late in the window, tighten the band to force a rebalance.
    const band = tradeBar >= 60 && ordersSent < 10 ? 0.01 : BAND;

    const orders: OrderInput[] = [];
    const currentWeight = (s: string): number => {
      const pos = state.positions.get(s);
      if (pos === undefined || equity === 0) return 0;
      return Number(state.value(s, pos.qty)) / equity;
    };

    // Sells first. Their proceeds cannot fund buys in the same reply, so buys
    // below are sized against cash on hand; any shortfall is picked up on a
    // later bar while the deviation stays outside the band.
    for (const s of symbols) {
      const diff = (targets.get(s) ?? 0) - currentWeight(s);
      const pos = state.positions.get(s);
      if (diff < -band && pos !== undefined && pos.qty > 0n) {
        const value = Number(state.value(s, pos.qty));
        if (value <= 0) continue;
        const sellValue = Math.min(value, -diff * equity);
        if (sellValue < Number(MIN_TRADE_QUOTE)) continue;
        const qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.floor(value));
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    let cashLeft = state.cash;
    const buys = symbols
      .map((s) => ({ s, diff: (targets.get(s) ?? 0) - currentWeight(s) }))
      .filter((b) => b.diff > band)
      .sort((a, b) => b.diff - a.diff);
    const wanted = buys.reduce((a, b) => a + b.diff * equity, 0);
    for (const { s, diff } of buys) {
      let amount = diff * equity;
      if (wanted > Number(cashLeft) && wanted > 0) amount *= Number(cashLeft) / wanted;
      let notional = BigInt(Math.floor(amount));
      const room = state.weightRoom(s);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < MIN_TRADE_QUOTE) continue;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    }

    ordersSent += orders.length;
    return orders;
  },
});
