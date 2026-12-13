# Tidepool Pyramid — Pump.fun 6h Free Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Mastomy2/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Mastomy2/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). It trades 10 SOL of paper money
on a 6-hour Pump.fun replay. Paper money only; no real funds are traded.

## Strategy

Tail capture, not win rate: most new bonding curves die back to their create
price, while a small minority run to completion. The bot waits for crowd
confirmation (distinct non-creator buyers, buy volume dominating sell volume,
a meaningful real reserve, a bounded run-up from the create price) before a
small first stake, then pyramids into proven strength — every add needs the
price above the last buy plus fresh net inflow, and the per-reply size cap
grows with the curve's real reserve, so winners can absorb real size. Every
position exits whole on the first of: take-profit, stop-loss, an armed
trailing stop, a creator sell, sell-volume capitulation, or a time stop.
Small probe round-trips are paced only if the 20-coin guardrail is at risk.

Everything is a pure function of the batches the harness sends: no clock, no
randomness, no I/O, no network. The two graded executions produce
byte-identical action logs.

## Layout

- `main.ts` — entrypoint: hands the strategy to the replay shim.
- `strategy.ts` — the strategy (entry gates, pyramid adds, exits, probes).
- `vendor/makefun-bot.ts` — the kit's replay SDK, vendored byte for byte.

## License

MIT — see `LICENSE`.
