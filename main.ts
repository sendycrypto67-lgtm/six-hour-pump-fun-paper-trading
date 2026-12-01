// EXPLOSION: an early-launch scalper with a runner kicker for pump.fun paper trading.
// The grader runs `node /bot/main.ts`; all trading logic lives in strategy.ts and
// the wire protocol lives in the vendored SDK shim below. `createStrategy` takes the
// default parameters, so this file stays a thin wiring with nothing to tune in it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
