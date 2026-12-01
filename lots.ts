// lots.ts — bookkeeping for the two lots the bot holds.
//
// The replay allows at most one open position, but the strategy thinks in
// two lots inside it: a CORE lot (the trend position, sized in tranches) and
// a PROBE lot (one small scalp, bought while flat, sold on its own
// take-profit / stop / time rules). A ROTATION is a core sale whose proceeds
// are bought back a few bars later; the lot sold is remembered so the rebuy
// can be gated on a dip or a timeout.
//
// All quantities are raw units at the symbol's qty_scale. Amounts the bot
// decides are in quote units (micro-USDC). Every update comes from a fill
// the harness reported, so the lots always agree with the account: a
// rejected order changes nothing here.

export type LotKind = 'core' | 'probe' | 'rot' | 'dd';

export class Lots {
  /** Quantity held as the core (trend) lot. */
  coreQty = 0n;
  /** Quantity held as the probe (scalp) lot. */
  probeQty = 0n;
  /** Fill price of the probe lot, in price units. */
  probePrice = 0n;
  /** Bar index the probe lot filled on (-1 when none is held). */
  probeBar = -1;
  /** Quantity sold in the outstanding rotation (0 when none is out). */
  rotQty = 0n;
  /** Fill price of the rotation sale, in price units. */
  rotSellPrice = 0n;
  /** Bar index the rotation sale filled on (-1 when none is out). */
  rotSellBar = -1;

  get totalQty(): bigint {
    return this.coreQty + this.probeQty;
  }

  get hasProbe(): boolean {
    return this.probeQty > 0n;
  }

  get hasRotation(): boolean {
    return this.rotQty > 0n;
  }

  /** Fold a buy fill in. A core buy while a rotation is out IS the rebuy. */
  applyBuyFill(kind: LotKind, qty: bigint, price: bigint, bar: number): void {
    if (kind === 'probe') {
      this.probeQty += qty;
      this.probePrice = price;
      this.probeBar = bar;
    } else {
      this.coreQty += qty;
      if (this.rotQty > 0n) this.rotQty = 0n;
    }
  }

  /**
   * Fold a sell fill in. The sale is attributed to the probe lot first
   * (a probe exit never eats the core by accident), then to the core.
   * A rotation sale is remembered; a core or drawdown sale abandons any
   * outstanding rotation, because the position is being exited anyway.
   */
  applySellFill(kind: LotKind, qty: bigint, price: bigint, bar: number): void {
    const fromProbe = qty < this.probeQty ? qty : this.probeQty;
    this.probeQty -= fromProbe;
    if (this.probeQty === 0n) this.probeBar = -1;
    this.coreQty -= qty - fromProbe;
    if (kind === 'rot') {
      this.rotQty = qty;
      this.rotSellPrice = price;
      this.rotSellBar = bar;
    } else if (kind === 'core' || kind === 'dd') {
      this.rotQty = 0n;
      this.rotSellBar = -1;
    }
  }

  /** The probe lot is gone (sold, flattened, or abandoned by a full exit). */
  clearProbe(): void {
    this.probeQty = 0n;
    this.probeBar = -1;
  }

  /** The rotation is gone (bought back, or abandoned by an exit). */
  clearRotation(): void {
    this.rotQty = 0n;
    this.rotSellBar = -1;
  }
}
