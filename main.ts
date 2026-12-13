// Tidepool Pyramid — entrypoint for make.fun's pumpfun-replay template.
// The grader runs `node /bot/main.ts`; strategy lives in strategy.ts and the
// replay shim is the kit SDK vendored byte for byte in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
