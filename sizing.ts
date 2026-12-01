// sizing.ts — how much to buy or sell, in quote units and in raw quantity.
//
// Every size is derived from the exchange's own minimum notional (from
// hello.fees), so the bot adapts if the competition ever changes it:
//   - a core tranche is 1x the minimum ($100 at the $100 minimum). The
//     core still reaches 100% of equity, but in ten $100 steps instead of
//     five $200 ones: a false trend costs one small tranche before the
//     price turns, not half the position, and a whipsaw round trip is
//     half as expensive. Measured on the dev window, $100 tranches cut
//     the deadband-20 loss from -$10.66 to -$1.92 while keeping the
//     deadband-25 win (+$14.06 -> +$15.70 with the probe changes below).
//   - the drawdown guard still sells in 2x tranches (the old `tranche`),
//     because flattening in a crash wants speed, not patience.
//   - a rotation sells 1.2x the minimum ($120: its proceeds after fees are
//     still above the minimum, so the buy-back can always fire),
//   - a probe buys 1x the minimum ($100: the smallest the replay allows).
//     Probes are negative-expectation trades whose job is the 20-trade
//     guardrail, not profit — 48 probes lost $12.13 at $150 on the dev
//     window and $8.47 at $100 for the same 48 round trips, so the
//     minimum size buys the same trade count for a third less bleed.
// A round trip on the minimum size costs ~15 bps (4 fee + 2 slippage +
// ~1.4 impact per leg at this pool's depth); on a $200 tranche ~19 bps.
// Sells are floored $0.01 above the minimum so integer truncation in the
// quantity conversion can never push a sale under the minimum notional.

export class Sizing {
  readonly minNotional: bigint;
  readonly tranche: bigint;
  readonly coreTranche: bigint;
  readonly rotSize: bigint;
  readonly probeSize: bigint;

  constructor(minNotionalQuoteUnits: bigint) {
    this.minNotional = minNotionalQuoteUnits;
    this.tranche = minNotionalQuoteUnits * 2n;
    this.coreTranche = minNotionalQuoteUnits;
    this.rotSize = (minNotionalQuoteUnits * 12n) / 10n;
    this.probeSize = minNotionalQuoteUnits;
  }

  /**
   * The quantity of the symbol worth `value` quote units at `price`
   * (price in price units; qty_scale 8, price_scale 5, quote_scale 6, so
   * value = qty * price / 10^7). Truncates, like the replay does.
   */
  static qtyForValue(value: bigint, price: bigint): bigint {
    return (value * 10n ** 7n) / price;
  }

  /** What `qty` of the symbol is worth at `price`, in quote units. */
  static valueOfQty(qty: bigint, price: bigint): bigint {
    return (qty * price) / 10n ** 7n;
  }

  /**
   * The quantity to sell for a target value, floored just above the
   * minimum notional and capped at what is held (selling everything is
   * always allowed, whatever it is worth).
   */
  sellQtyFor(targetValue: bigint, price: bigint, heldQty: bigint): bigint {
    const floor = this.minNotional + 100_000n; // $100.01
    const value = targetValue < floor ? floor : targetValue;
    const qty = Sizing.qtyForValue(value, price);
    return qty > heldQty ? heldQty : qty;
  }
}
