// Quick manual test: `npm run cycle:once`. Runs exactly one trading cycle
// and prints the result - no server, no scheduler. Works with zero
// configuration (falls back to synthetic price/news data), which is the
// fastest way to sanity-check the pipeline end to end.
import { runTradingCycle } from '../engine/tradingCycle.js';

const result = await runTradingCycle();
console.log(JSON.stringify(result, null, 2));
