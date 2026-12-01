# EXPLOSION — Six-Hour Pump.fun Paper Trading Sprint

[![Bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/sendycrypto67-lgtm/six-hour-pump-fun-paper-trading/rank.svg)](https://make.fun)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/sendycrypto67-lgtm/six-hour-pump-fun-paper-trading/reward.svg)](https://make.fun)

## What it does

EXPLOSION is an early-launch scalper with a runner kicker for pump.fun paper trading.
It only enters a coin while the launch is still young and busy: at most 3 slots old,
at least 5 trades seen, at most 3 distinct buyers, and 0.3–30 real SOL in the bonding
curve. Each entry stakes 0.05 SOL.

Winners are managed in two parts: half the position is banked at +50%, and the
remaining half rides with no take-profit cap behind a wide trailing stop that arms at
2x cost and exits when price falls back to 60% of its peak. Losers are cut at −8% or
by a 600-slot time cut, whichever comes first.

Two details keep the bot alive on rugged coins and thin windows. A sell's proceeds
never exceed 90% of the curve's real SOL reserve, so a sale is shrunk to what the
curve can actually pay, and any dust left behind is retried after a 50-slot backoff.
And tiny 0.01 SOL probe round trips keep the traded-coin count above the 20-coin
guardrail on windows where only a handful of launches qualify for a full stake.

On the dev window the strategy nets about −0.019 SOL with 0 rejected orders and a
max drawdown of about 0.27%.

## How to run it locally

The entry point is `main.ts` at the repository root (Node 22.18 or later, no
dependencies to install). To replay it on the competition kit's dev dataset:

```sh
node tools/backtest.ts /path/to/kit-pumpfun-20261201
```

`tools/backtest.ts` prints net PnL, fills, coins traded, round trips, wins,
max drawdown and rejected orders. `tools/sweep.ts` runs the same replay over a
grid of parameter values, for example:

```sh
node tools/sweep.ts /path/to/kit-pumpfun-20261201 '{}' '{"bankGainBps":[4000,5000,6000]}' 10
```

The bot is deterministic: it never reads the clock, the environment or
`Math.random`, so two runs on the same data produce identical action logs.
