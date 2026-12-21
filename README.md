# Pump.fun 6H Paper Sprint bot

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Xutep/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Xutep/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic paper-trading bot for the make.fun `pumpfun-replay/v2`
harness (`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

## Strategy

Most new bonding curves die quietly; the ones that pay first show a burst
of distinct buyers lifting the curve well above its launch price without
the creator selling. `main.ts` (Node 22, standard library only) speaks
`agent-fun/replay/v2` on stdin/stdout and:

- tracks every coin's reserves, price history, trade counts, distinct
  buyers, and whether the creator has sold;
- enters only after confirmation: price at least ~1.8x launch, at
  least 8 SOL of real reserves, at least 12 distinct buyers and 20
  trades, buy share at least 72%, price near its peak, and a short-term
  pause (recent momentum between -18% and +4%) rather than a spike;
- stakes a small fixed amount, capped by the harness order-size limit,
  with at most five open positions;
- exits on take-profit, a trailing stop after a strong run, a hard stop,
  a maximum holding time, a quiet tape, or collapsing real reserves;
- lowers the entry bar in steps late in the run if too few distinct coins
  have been round-tripped for the activity guardrail.

No clock, no randomness, no network: decisions depend only on slot
numbers and the events in each batch, so two executions agree byte for
byte.

## Run

The grader runs `main.ts` with Node 22. Locally, from the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
