[![BTC scalp race](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/abdulkemal76-tech/makefun-btc-scalp-race-bot-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/abdulkemal76-tech/makefun-btc-scalp-race-bot-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC scalp race bot — robust 1-minute scalper with drawdown guard

Entry for the make.fun bounty [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261201-1000).

A deterministic trading bot for Coinbase Wrapped BTC (cbBTC) on 1-minute bars. It starts with $1,000 of paper money, reads one closed bar at a time, and answers with buy/sell orders that fill at the next bar's open. Nothing is traded for real.

## Strategy

- **Deadband trend core** (EMA 8 over EMA 21, 25 bps deadband) rides the trend at 100% when long and 0% when flat, entering in small $100 tranches so one false trend costs little.
- **Pace governor** keeps the fill rate high enough for the 20-trade guardrail: while long it sells a $120 slice into short-term strength and buys it back on a dip; while flat it buys one $100 dip/momentum probe exited at +40/−15 bps.
- **Volatility filter**: a 10-bar close range of at least 12 bps gates probes and rotations, so the bot stays quiet in flat chop instead of bleeding fees.
- **Drawdown guard**: an 8% equity-drawdown guard sells down in tranches and pauses trading.
- Every size derives from the harness minimum notional, so no sell is ever refused for being below the $100 minimum.

## Verified results (kit `grade-local`, official harness, `--driver process`)

| Window | Net PnL (USDC) | Trades | Max drawdown |
|---|---:|---:|---:|
| Full dev window (1440 bars) | +15.60 | 187 | 1.05% |
| First half | −6.98 | — | — |
| Second half | +12.61 | — | — |
| Cold 240-bar windows (min–max) | −5.89 … +9.64 | 27–37 | ≤ 0.85% |
| Sharpest 4h drop / rally / flat / chop | −3.42 / +11.93 / −1.56 / −2.05 | 34–36 | ≤ 0.81% |

Two executions reproduce byte for byte (deterministic). At 2× fees the dev window still nets +$7.41.

## Layout

- `main.ts` — entrypoint: wires the SDK shim to the strategy, one reply per batch.
- `strategy.ts` — the decision procedure.
- `signals.ts` — EMA pair, deadband trend transition, bps returns, range filter.
- `lots.ts` — core/probe/rotation lot bookkeeping with probe-first sell attribution.
- `sizing.ts` — position sizing derived from the harness minimum notional.
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` SDK shim, byte-for-byte.
- `backtest.mjs` — dev-only replay harness (not imported by `main.ts`).

## Run locally

```sh
node --import ~/workspace/makefun-kit/noclose.mjs <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
