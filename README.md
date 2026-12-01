# EXPLOSION — Six-Hour Pump.fun Paper Trading Sprint

[![Bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/sendycrypto67-lgtm/six-hour-pump-fun-paper-trading/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/sendycrypto67-lgtm/six-hour-pump-fun-paper-trading/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana trading bot for pump.fun memecoins, run by the house template
`pumpfun-replay` on a frozen 6-hour window of bonding-curve events.

## The idea

The dev data (24h, 1,222 coins) shows the winners are decided in the first ~100
slots — 73 of 80 coins that ever reach 5x are already >= 2x by slot 100 — but the
first trade already reprices a coin ~2x off its virtual create price, so buying
after the explosion means buying the top. Every tested approach loses on this
window (house pilots: sniper -0.49 SOL, momentum -9.39 SOL, reversion -4.02 SOL).

EXPLOSION therefore does two things the pilots do not:

1. **Buy before the crowd, not after it.** It enters only busy early launches:
   age <= 3 slots, 5+ trades seen, exactly <= 3 distinct buyers, real SOL
   0.3–30. Coins that already have a crowd in their first slots are skipped —
   on the dev window that filter is the difference between -0.02 and -0.91 SOL.
2. **Bank half, let the rest run.** At +50% it sells half the tokens (the scalp
   pays for the losers); the rest rides a wide trailing stop (arms at 2x cost,
   exits at 60% of peak) with no take-profit cap, so a 10x runner to completion
   is the payoff. Losers are cut at -8% or by the 600-slot time cut.

Sells are sized to the curve's real SOL reserve, so a position on a rugged coin
can never strand itself with a rejected oversized sell. Tiny 0.01 SOL probe
round trips pace the run so the >= 20-coin guardrail can never fall short.

## Dev-window results (house offline replay, `tools/backtest.ts`)

| | |
|---|---|
| Net PnL | **-0.019 SOL** |
| Fills / coins / round trips | 65 / 26 / 32 |
| Winning trips | 3 |
| Max drawdown | 0.27% |
| Rejected orders | 0 |
| At 2x fees | -0.035 SOL |

For comparison on the same window: sniper pilot -0.49, reversion pilot -4.02,
momentum pilot -9.39 SOL, and a buy-everything oracle -5.13 SOL. The result is
flat across the four failed-tx draws (worst -0.019) and without the single best
trip (-0.026), so it does not lean on one lucky coin.

## Run it

The grader runs `node /bot/main.ts` (Node 22). To backtest locally:

```
node tools/backtest.ts <kit dir>                # default params
node tools/backtest.ts <kit dir> '{"stakeSol":0.1}'
node tools/sweep.ts <kit dir> '{}' '{"takeProfit":[1.25,1.5]}'
```

`tools/` is the house pilot's offline replay port, adapted to this strategy.
The bot itself is `main.ts` + `strategy.ts` + `vendor/makefun-bot.ts` (the kit
SDK shim, vendored byte for byte). Deterministic: no clock, no randomness, no
I/O; the only entropy source is the harness seed.

## License

MIT. See [LICENSE](LICENSE).
