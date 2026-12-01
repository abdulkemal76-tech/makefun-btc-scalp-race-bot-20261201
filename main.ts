// main.ts — entrypoint for the BTC scalp race bot.
//
// Thin wiring only: the wire protocol lives in vendor/makefun-bars.ts and
// every trading decision lives in strategy.ts. This file reads the hello
// (symbol, price scale, minimum notional), feeds each batch's close and
// fills to the strategy, and answers with the one order the strategy
// returns, if any.
//
// The bot is long-only, holds at most one position, never reads the clock,
// the environment or any file, and never rolls randomness: two runs on the
// same bars send the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import { Scalper, MAX_SLIPPAGE_BPS } from './strategy.ts';
import type { FillEvent } from './strategy.ts';

let scalper: Scalper | null = null;
let symbol = '';

await runBars({
  onHello(state) {
    const first = [...state.symbols.keys()][0];
    symbol = first ?? '';
    const info = first === undefined ? undefined : state.symbols.get(first);
    scalper = new Scalper({
      priceScale: info?.price_scale ?? 5,
      minNotional: BigInt(state.hello.fees.min_notional_quote_units),
    });
  },

  onBatch(state, batch) {
    if (scalper === null || symbol === '') return [];
    const close = state.close(symbol);
    if (close === null) return [];
    const fills: FillEvent[] = batch.fills.map((f) => ({
      clientId: f.client_id,
      side: f.side,
      status: f.status,
      qty: BigInt(f.qty),
      price: BigInt(f.price),
    }));
    // Feed every bar to the strategy (warm-up bars build its history),
    // but never send an order decided on one: the replay rejects those.
    const decision = scalper.onBar(close, state.cash, state.equity, fills);
    if (decision === null || state.warmingUp) return [];
    if (decision.side === 'buy') {
      return [
        {
          side: 'buy',
          symbol,
          notional_quote_units: decision.amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: decision.clientId,
        },
      ];
    }
    return [
      {
        side: 'sell',
        symbol,
        qty: decision.amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: decision.clientId,
      },
    ];
  },
});
