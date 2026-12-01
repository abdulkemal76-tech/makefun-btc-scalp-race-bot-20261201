// backtest.mjs — verification harness for the scalper (dev tool only).
//
// Replays the kit's dev bars through the REAL strategy in strategy.ts and
// the harness's exact fill model (fee 4 bps, slippage 2 bps, constant-
// product impact against the bar's open depth, fills at the next bar's
// open, flatten at the last close). main.ts never imports this file.
//
// Usage:
//   node backtest.mjs [--dataset <bars.ndjson.gz>] [--full] [--slice s,e]
//                     [--cold] [--stress] [--determinism]
// Defaults: --full plus --cold plus --stress. Prints PnL in USDC, filled
// trades, and max drawdown % for the full dev window, each slice, and each
// stress window. Exits 1 when the full window fails the dev gate
// (PnL <= 0) or any cold 240-bar window makes fewer than 20 trades.

import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { createReadStream as fsReadStream } from 'node:fs';
import { Scalper } from './strategy.ts';

const KIT_BARS =
  '/home/hatch/workspace/makefun-btc-race-4h-20261201/btc-race-4h-20261201-1000-kit/dataset/bars/CBBTC.ndjson.gz';
const START_CASH = 1_000_000_000n; // $1,000 in quote units
const PRICE_SCALE = 5;

async function loadBars(path) {
  const bars = [];
  const lines = createInterface({ input: fsReadStream(path).pipe(createGunzip()) });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    bars.push({
      o: BigInt(r.o),
      h: BigInt(r.h),
      l: BigInt(r.l),
      c: BigInt(r.c),
      oDepth: BigInt(r.o_depth[0]),
      cDepth: BigInt(r.c_depth[0]),
    });
  }
  return bars;
}

/** The harness's buy fill, in integers (see the kit's bars engine). */
function buyFill(notional, open, depth) {
  const spend = (notional * 9996n) / 10000n;
  const price = (open * 10002n * (depth + spend)) / (10000n * depth);
  const qty = (spend * 10n ** 7n) / price;
  return { price, qty };
}

/** The harness's sell fill, in integers. */
function sellFill(qty, open, depth) {
  const value = (qty * open) / 10n ** 7n;
  const slipped = (open * 9998n * depth) / (10000n * (depth + value));
  const price = slipped < 1n ? 1n : slipped;
  const gross = (qty * price) / 10n ** 7n;
  const proceeds = (gross * 9996n) / 10000n;
  return { price, proceeds };
}

function valueOfQty(qty, price) {
  return (qty * price) / 10n ** 7n;
}

/**
 * Replay bars[start..end) through a fresh Scalper. Returns PnL (USDC),
 * filled trades, max drawdown %, the order log (for determinism), and the
 * counts per order kind.
 */
function simulate(bars, start, end) {
  const scalper = new Scalper({ priceScale: PRICE_SCALE, minNotional: 100_000_000n });
  let cash = START_CASH;
  let qty = 0n;
  let peak = START_CASH;
  let maxDd = 0;
  let trades = 0;
  let pending = null; // { side, amount, clientId, kind }
  const orderLog = [];
  const counts = { core: 0, probe: 0, rot: 0, dd: 0 };
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    const fills = [];
    if (pending !== null) {
      if (pending.side === 'buy') {
        const { price, qty: q } = buyFill(pending.amount, bar.o, bar.oDepth);
        cash -= pending.amount;
        qty += q;
        fills.push({ clientId: pending.clientId, side: 'buy', status: 'filled', qty: q, price });
      } else {
        const { price, proceeds } = sellFill(pending.amount, bar.o, bar.oDepth);
        cash += proceeds;
        qty -= pending.amount;
        fills.push({ clientId: pending.clientId, side: 'sell', status: 'filled', qty: pending.amount, price });
      }
      trades += 1;
      counts[pending.kind] += 1;
      pending = null;
    }
    const equity = cash + valueOfQty(qty, bar.c);
    if (equity > peak) peak = equity;
    const dd = Number(peak - equity) / Number(peak);
    if (dd > maxDd) maxDd = dd;
    if (i === end - 1) break; // the last batch's orders would be rejected
    const decision = scalper.onBar(bar.c, cash, equity, fills);
    if (decision !== null) {
      pending = decision;
      orderLog.push(`${i}:${decision.side}:${decision.amount}:${decision.clientId}`);
    }
  }
  // Flatten everything at the last close, against its close depth.
  const last = bars[end - 1];
  if (qty > 0n) {
    const { proceeds } = sellFill(qty, last.c, last.cDepth);
    cash += proceeds;
    qty = 0n;
  }
  return {
    pnl: Number(cash - START_CASH) / 1e6,
    trades,
    maxDd: maxDd * 100,
    orderLog,
    counts,
  };
}

function fmt(name, r) {
  return `  ${name.padEnd(28)} PnL $${r.pnl.toFixed(2).padStart(8)}  trades ${String(r.trades).padStart(3)}  maxDD ${r.maxDd.toFixed(2).padStart(5)}%  ${JSON.stringify(r.counts)}`;
}

const args = process.argv.slice(2);
const datasetIdx = args.indexOf('--dataset');
const dataset = datasetIdx >= 0 ? args[datasetIdx + 1] : KIT_BARS;
const bars = await loadBars(dataset);
const closes = bars.map((b) => Number(b.c) / 1e5);
console.log(`loaded ${bars.length} bars from ${dataset}`);

let failed = false;

if (args.includes('--slice')) {
  const [s, e] = args[args.indexOf('--slice') + 1].split(',').map(Number);
  console.log(fmt(`slice ${s}-${e - 1}`, simulate(bars, s, e)));
} else {
  const full = simulate(bars, 0, bars.length);
  console.log(`FULL DEV ${bars.length} bars: PnL $${full.pnl.toFixed(2)} trades ${full.trades} maxDD ${full.maxDd.toFixed(2)}% ${JSON.stringify(full.counts)}`);
  if (full.pnl <= 0) {
    console.log('DEV GATE: FAIL (PnL <= 0)');
    failed = true;
  }
  console.log('halves:');
  console.log(fmt('first half 0-719', simulate(bars, 0, 720)));
  console.log(fmt('second half 720-1439', simulate(bars, 720, 1440)));
  console.log('cold-start 240-bar windows (race-like):');
  let minTrades = Infinity;
  let minTradesAt = -1;
  for (let s = 0; s + 240 <= bars.length; s += 60) {
    const r = simulate(bars, s, s + 240);
    console.log(fmt(`cold 4h ${s}-${s + 239}`, r));
    if (r.trades < minTrades) {
      minTrades = r.trades;
      minTradesAt = s;
    }
  }
  console.log(`min trades in any cold 240-bar window: ${minTrades} @ ${minTradesAt}`);
  if (minTrades < 20) {
    console.log('RACE GUARDRAIL: FAIL (a 240-bar window makes fewer than 20 trades)');
    failed = true;
  }
  console.log('stress windows:');
  let worstDrop = [0, 0];
  let bestRally = [0, 0];
  let flattest = [Infinity, 0];
  for (let s = 0; s + 240 <= bars.length; s++) {
    const m = closes[s + 240 - 1] / closes[s] - 1;
    if (m < worstDrop[0]) worstDrop = [m, s];
    if (m > bestRally[0]) bestRally = [m, s];
    if (Math.abs(m) < flattest[0]) flattest = [Math.abs(m), s];
  }
  // choppiest: largest sum of |1m returns|
  let chop = [0, 0];
  for (let s = 0; s + 240 <= bars.length; s++) {
    let rv = 0;
    for (let i = s + 1; i < s + 240; i++) rv += Math.abs(closes[i] / closes[i - 1] - 1);
    if (rv > chop[0]) chop = [rv, s];
  }
  for (const [name, s] of [
    ['sharpest 4h DROP', worstDrop[1]],
    ['sharpest 4h RALLY', bestRally[1]],
    ['flattest 4h', flattest[1]],
    ['choppiest 4h', chop[1]],
  ]) {
    console.log(fmt(`${name} ${s}-${s + 239}`, simulate(bars, s, s + 240)));
  }
}

if (args.includes('--determinism')) {
  const a = simulate(bars, 0, bars.length);
  const b = simulate(bars, 0, bars.length);
  const same = a.orderLog.join('\n') === b.orderLog.join('\n');
  console.log(`determinism: two full runs ${same ? 'IDENTICAL' : 'DIFFER'} (${a.orderLog.length} orders each)`);
  if (!same) failed = true;
}

process.exit(failed ? 1 : 0);
