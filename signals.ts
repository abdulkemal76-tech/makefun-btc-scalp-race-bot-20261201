// signals.ts — pure indicator math over 1-minute closes.
//
// Everything here is a deterministic function of the closes the bot has been
// sent: no clock, no randomness, no I/O. Closes are plain numbers in USD
// (price units divided by 10^price_scale); only ratios of closes are used,
// so float64 rounding cannot flip a decision between two runs on the same
// data.

/** Exponential moving average pair, updated one close at a time. */
export class EmaPair {
  private readonly fastPeriod: number;
  private readonly slowPeriod: number;
  private emaFast: number | null = null;
  private emaSlow: number | null = null;
  private seen = 0;

  constructor(fastPeriod: number, slowPeriod: number) {
    this.fastPeriod = fastPeriod;
    this.slowPeriod = slowPeriod;
  }

  /** Number of closes folded in so far. */
  get barsSeen(): number {
    return this.seen;
  }

  /** True once both EMAs have enough history to be meaningful. */
  get ready(): boolean {
    return this.seen >= this.slowPeriod + 2;
  }

  get fast(): number {
    return this.emaFast ?? 0;
  }

  get slow(): number {
    return this.emaSlow ?? 0;
  }

  update(closeUsd: number): void {
    const kf = 2 / (this.fastPeriod + 1);
    const ks = 2 / (this.slowPeriod + 1);
    this.emaFast = this.emaFast === null ? closeUsd : closeUsd * kf + this.emaFast * (1 - kf);
    this.emaSlow = this.emaSlow === null ? closeUsd : closeUsd * ks + this.emaSlow * (1 - ks);
    this.seen += 1;
  }
}

/**
 * The trend state after this bar, with a deadband so 1-minute noise does not
 * whipsaw the core in and out: the trend only turns long once the fast EMA
 * sits `deadbandBps` above the slow EMA, and only turns flat once it sits
 * that far below. Returns the (possibly unchanged) state.
 */
export function trendTransition(
  current: 'long' | 'flat',
  fast: number,
  slow: number,
  deadbandBps: number,
): 'long' | 'flat' {
  const band = deadbandBps / 10000;
  if (current === 'flat' && fast > slow * (1 + band)) return 'long';
  if (current === 'long' && fast < slow * (1 - band)) return 'flat';
  return current;
}

/**
 * The return of the latest close against the close `back` bars ago, in basis
 * points. Null before enough history exists.
 */
export function retBps(closes: number[], back: number): number | null {
  const n = closes.length;
  if (n <= back) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - back];
  if (then === 0) return null;
  return (now / then - 1) * 10000;
}

/**
 * The range (max-min) of the last `lookback` closes, in basis points of the
 * lowest close. Null before enough history exists. The strategy uses it as
 * a dead-flat filter: when the market has barely moved, a scalp cannot pay
 * its round-trip cost, so no probe or rotation fires.
 */
export function rangeBps(closes: number[], lookback: number): number | null {
  const n = closes.length;
  if (n < lookback) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = n - lookback; i < n; i++) {
    if (closes[i] > hi) hi = closes[i];
    if (closes[i] < lo) lo = closes[i];
  }
  if (lo === 0 || !isFinite(hi)) return null;
  return ((hi - lo) / lo) * 10000;
}
