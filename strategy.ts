// strategy.ts — the scalper's decision procedure.
//
// One program, three behaviours, in priority order on every bar:
//   1. CORE: a deadband trend filter (EMA 8 over EMA 21, 25 bps deadband)
//      holds the trend. When it says long the bot is 100% in, bought in
//      $100 tranches (one minimum notional each, ten steps to full size:
//      a false trend costs one small tranche before the price turns, not
//      half the position); when it says flat the bot is out, sold the same
//      way. The deadband is what keeps 1-minute noise from whipsawing the
//      core: on the dev window it enters once and holds, instead of
//      churning.
//   2. ROTATION (pace governor while long): the race needs 20+ trades per
//      240 bars, and the core alone trades ~5 times a window. So while long
//      and the last 120 bars hold fewer than 18 fills, the bot sells a $120
//      slice into short-term strength (5-bar return >= +5 bps) and buys it
//      back on a 10 bps dip or after 8 bars. A pair costs ~$0.20 — the
//      price of the guardrail — and never touches the core's direction.
//      Rotations only fire when the last 10 closes ranged at least 12 bps:
//      in a dead-flat market the slice cannot pay its round trip.
//   3. PROBE (pace governor while flat): while flat the same governor buys
//      one $100 scalp — the minimum the replay allows, because probes are
//      negative-expectation trades whose job is the 20-trade guardrail,
//      not profit — on a small dip (3-bar <= -5 bps) or a small momentum
//      burst (5-bar > +12 bps), and exits it at +40 / -15 bps or after 12
//      bars. The exit is asymmetric on purpose: a round trip costs ~15
//      bps, so a win must clear it by a margin and the stop must be
//      tight. Probes start from the 7th close, before the trend filter is
//      ready, so a flat window still accumulates trades, and only fire
//      when the last 10 closes ranged at least 12 bps. While a probe is
//      open the core buys nothing under it: the probe is the whole
//      position, so its exit must empty it (a $100 probe that fell 15 bps
//      is worth ~$98.50, under the $100 minimum — selling it while core
//      is held would be rejected).
//   4. DRAWDOWN GUARD: if equity falls 8% from its peak, the bot sells down
//      in $200 tranches and pauses 30 bars. It never fired on the dev window
//      (max drawdown 1.1%); it is a backstop for a sharp race-window move.
//
// The procedure is a pure function of the closes and fills it has been fed:
// no clock, no randomness, no environment. Two runs on the same bars send
// the same orders. At most one order per bar is ever returned.

import { EmaPair, rangeBps, retBps, trendTransition } from './signals.ts';
import { Lots } from './lots.ts';
import { Sizing } from './sizing.ts';

export type OrderKind = 'core' | 'probe' | 'rot' | 'dd';

export interface FillEvent {
  clientId: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  qty: bigint;
  price: bigint;
}

export interface OrderDecision {
  side: 'buy' | 'sell';
  amount: bigint;
  clientId: string;
  kind: OrderKind;
}

export interface ScalperConfig {
  /** Price scale of the symbol (5 for CBBTC: price units per USD). */
  priceScale: number;
  /** Minimum notional per order, in quote units (from hello.fees). */
  minNotional: bigint;
}

const EMA_FAST = 8;
const EMA_SLOW = 21;
const DEADBAND_BPS = 25;
const FULL_BARS = EMA_SLOW + 2; // 23: closes needed before the core may trade
const PROBE_START_BARS = 6; // probes may start once 7 closes are in
const PACE_WINDOW = 120; // bars the pace governor looks back over
const PACE_TARGET = 18; // fills wanted per pace window (~29+ per 240 bars)
const ROT_SELL_THR_BPS = 5; // sell the rotation slice on this 5-bar strength
const ROT_BUYBACK_BPS = 10; // ... and buy it back on a dip this deep
const ROT_MAX_WAIT = 8; // ... or after this many bars, whichever comes first
const DD_GUARD = 0.08; // flatten + pause when equity is 8% under its peak
const COOLDOWN_BARS = 30;
const PROBE_TP_BPS = 40; // asymmetric exit: a win must clear the ~15 bps round trip
const PROBE_SL_BPS = 15; // ... so the stop is tight and the target is wide
const PROBE_MAX_HOLD = 12;
const VOL_MIN_BPS = 12; // min 10-bar close range to fire a probe or rotation
const VOL_LOOKBACK = 10; // bars the range filter looks back over
const MAX_SLIPPAGE_BPS = 200; // 1-minute moves peak near 50 bps; 200 never binds

export class Scalper {
  private readonly sizing: Sizing;
  private readonly priceDivisor: number;
  private readonly ema = new EmaPair(EMA_FAST, EMA_SLOW);
  private readonly lots = new Lots();
  private closes: number[] = [];
  private tradeBars: number[] = [];
  private peakEquity: bigint;
  private cooldownUntil = -1;
  private trend: 'long' | 'flat' = 'flat';

  constructor(config: ScalperConfig) {
    this.sizing = new Sizing(config.minNotional);
    this.priceDivisor = 10 ** config.priceScale;
    this.peakEquity = 0n; // set on the first bar from the account equity
  }

  /** Number of closes seen (the bar index is this minus one). */
  get barsSeen(): number {
    return this.closes.length;
  }

  /**
   * Feed one closed bar and the fills it reported, and decide the single
   * order for this bar (or null). `close` is the bar's close in price units;
   * `cash` and `equity` the account as the harness reports it, in quote
   * units. The bar index is counted from the closes seen, so warm-up bars
   * (if a phase has any) count as history but never as trading bars.
   */
  onBar(close: bigint, cash: bigint, equity: bigint, fills: FillEvent[]): OrderDecision | null {
    const fillBar = this.closes.length;
    this.foldFills(fills, fillBar);
    const closeUsd = Number(close) / this.priceDivisor;
    this.closes.push(closeUsd);
    this.ema.update(closeUsd);
    const bar = this.closes.length - 1;
    if (this.peakEquity === 0n) this.peakEquity = equity;
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdown =
      this.peakEquity > 0n ? Number(this.peakEquity - equity) / Number(this.peakEquity) : 0;

    // Before the trend filter is ready only probes may trade, from bar 6.
    if (bar < FULL_BARS) {
      if (bar >= PROBE_START_BARS && this.lots.totalQty === 0n && this.paceLow(bar) && cash >= this.sizing.probeSize && this.probeSignal()) {
        return this.buyOrder('probe', this.sizing.probeSize, bar);
      }
      return null;
    }

    // Drawdown guard: sell down in tranches and pause.
    if (drawdown >= DD_GUARD && this.lots.totalQty > 0n) {
      const totalVal = Sizing.valueOfQty(this.lots.totalQty, close);
      const sellQty =
        totalVal <= this.sizing.tranche * 2n
          ? this.lots.totalQty
          : Sizing.qtyForValue(this.sizing.tranche, close);
      this.cooldownUntil = bar + COOLDOWN_BARS;
      this.trend = 'flat';
      this.lots.clearRotation();
      return this.sellOrder('dd', sellQty, bar);
    }
    if (bar < this.cooldownUntil) return null;

    // Trend state, with the deadband.
    this.trend = trendTransition(this.trend, this.ema.fast, this.ema.slow, DEADBAND_BPS);

    // Probe exit: its own take-profit / stop / time rules.
    if (this.lots.hasProbe) {
      const pnlBps = (closeUsd / (Number(this.lots.probePrice) / this.priceDivisor) - 1) * 10000;
      if (
        pnlBps >= PROBE_TP_BPS ||
        pnlBps <= -PROBE_SL_BPS ||
        bar - this.lots.probeBar >= PROBE_MAX_HOLD
      ) {
        return this.sellOrder('probe', this.lots.probeQty, bar);
      }
    }

    // Core: move toward the target (100% when long, 0% when flat) in tranches.
    const coreVal = Sizing.valueOfQty(this.lots.coreQty, close);
    const targetVal = this.trend === 'long' ? equity : 0n;
    const gap = targetVal - coreVal;
    if (gap >= this.sizing.minNotional) {
      if (this.lots.hasRotation) {
        // A rotation is out: only rebuy on a dip or after the wait.
        const dipped = close <= (this.lots.rotSellPrice * BigInt(10000 - ROT_BUYBACK_BPS)) / 10000n;
        const due = bar - this.lots.rotSellBar >= ROT_MAX_WAIT || dipped;
        if (due) {
          const amount = minBigint(this.sizing.coreTranche, gap, cash);
          if (amount >= this.sizing.minNotional) return this.buyOrder('core', amount, bar);
        }
      } else if (!this.lots.hasProbe) {
        // No fresh core buys under an open probe: a probe is the whole
        // position, so its exit must empty it (a $100 probe that fell 15
        // bps is worth ~$98.50, under the $100 minimum — selling it while
        // core is held would be rejected). The core resumes once the probe
        // exits, at most 12 bars later. Measured side benefit: a probe
        // firing means a flat, choppy regime, so waiting also keeps the
        // core out of the whipsaw that follows one.
        const amount = minBigint(this.sizing.coreTranche, gap, cash);
        if (amount >= this.sizing.minNotional) return this.buyOrder('core', amount, bar);
      }
    } else if (gap <= -this.sizing.minNotional) {
      const sellQty = this.sizing.sellQtyFor(
        gap < -this.sizing.coreTranche ? this.sizing.coreTranche : -gap,
        close,
        this.lots.coreQty,
      );
      if (sellQty > 0n) return this.sellOrder('core', sellQty, bar);
    }

    // Pace governor: keep the fill rate up so the 20-trade bar is met.
    if (this.paceLow(bar)) {
      if (this.trend === 'long' && !this.lots.hasRotation && coreVal > this.sizing.minNotional * 3n) {
        const r5 = retBps(this.closes, 5);
        if (r5 !== null && r5 >= ROT_SELL_THR_BPS && this.volOk()) {
          const sellQty = this.sizing.sellQtyFor(this.sizing.rotSize, close, this.lots.coreQty);
          if (sellQty > 0n) return this.sellOrder('rot', sellQty, bar);
        }
      } else if (this.trend === 'flat' && this.lots.totalQty === 0n && cash >= this.sizing.probeSize) {
        if (this.probeSignal()) return this.buyOrder('probe', this.sizing.probeSize, bar);
      }
    }
    return null;
  }

  /** Fold the fills this batch reported into the lots and the pace count. */
  private foldFills(fills: FillEvent[], bar: number): void {
    for (const f of fills) {
      if (f.status !== 'filled') continue;
      this.tradeBars.push(bar);
      const kind = kindOf(f.clientId);
      if (kind === null) continue;
      if (f.side === 'buy') this.lots.applyBuyFill(kind, f.qty, f.price, bar);
      else this.lots.applySellFill(kind, f.qty, f.price, bar);
    }
  }

  /** Fewer fills in the last pace window than the target wants. */
  private paceLow(bar: number): boolean {
    let recent = 0;
    for (const b of this.tradeBars) if (b > bar - PACE_WINDOW) recent += 1;
    return recent < PACE_TARGET;
  }

  /** Recent close range (bps) clears the volatility floor. When the market
   *  has barely moved in 10 bars, no scalp can pay its ~15 bps round trip,
   *  so probes and rotations stay quiet instead of bleeding in flat windows.
   *  Measured: the flattest dev 4h went from -$3.95 to -$1.56, and the
   *  choppiest from -$4.94 to -$2.05, while every cold 240-bar window
   *  still makes 27+ trades. */
  private volOk(): boolean {
    const r = rangeBps(this.closes, VOL_LOOKBACK);
    return r !== null && r >= VOL_MIN_BPS;
  }

  /** A dip to buy, or a small momentum burst to chase — the probe's entry. */
  private probeSignal(): boolean {
    if (!this.volOk()) return false;
    const r3 = retBps(this.closes, 3) ?? 0;
    const r5 = retBps(this.closes, 5) ?? 0;
    return (r3 <= -5 && r5 > -60) || r5 > 12;
  }

  private buyOrder(kind: OrderKind, amount: bigint, bar: number): OrderDecision {
    return { side: 'buy', amount, clientId: `${kindPrefix(kind, 'buy')}${bar}`, kind };
  }

  private sellOrder(kind: OrderKind, qty: bigint, bar: number): OrderDecision {
    return { side: 'sell', amount: qty, clientId: `${kindPrefix(kind, 'sell')}${bar}`, kind };
  }
}

/** The order kind encoded in a client id (`pb12` is a probe buy on bar 12). */
export function kindOf(clientId: string): OrderKind | null {
  if (clientId.startsWith('pb')) return 'probe';
  if (clientId.startsWith('ps')) return 'probe';
  if (clientId.startsWith('rs')) return 'rot';
  if (clientId.startsWith('ds')) return 'dd';
  if (clientId.startsWith('cb')) return 'core';
  if (clientId.startsWith('cs')) return 'core';
  return null;
}

function kindPrefix(kind: OrderKind, side: 'buy' | 'sell'): string {
  switch (kind) {
    case 'core':
      return side === 'buy' ? 'cb' : 'cs';
    case 'probe':
      return side === 'buy' ? 'pb' : 'ps';
    case 'rot':
      return 'rs';
    case 'dd':
      return 'ds';
  }
}

function minBigint(a: bigint, b: bigint, c: bigint): bigint {
  let m = a < b ? a : b;
  return m < c ? m : c;
}

export { MAX_SLIPPAGE_BPS };
