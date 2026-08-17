// For running on your own machine (Mac or PC) rather than as a Firebase
// scheduled function. Fires the trading cycle on a cron schedule. Default:
// every 15 minutes, weekdays, 08:00-22:00 UTC (loosely covers European +
// US market hours including pre/post - narrow this to your actual target
// exchange's hours once you've picked one, to avoid wasted API calls
// outside trading hours).
import cron from 'node-cron';
import { runTradingCycle } from '../engine/tradingCycle.js';
import { runRecalibration } from '../strategy/recalibration.js';
import { env } from '../config/env.js';

const SCHEDULE = process.env.CRON_SCHEDULE ?? '*/15 8-22 * * 1-5';

export function startLocalScheduler() {
  console.log(`[scheduler] Starting local cron scheduler with schedule "${SCHEDULE}" (server timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  cron.schedule(SCHEDULE, async () => {
    console.log(`[scheduler] Running trading cycle at ${new Date().toISOString()}`);
    try {
      const result = await runTradingCycle();
      console.log(`[scheduler] Cycle complete:`, result);
    } catch (err) {
      console.error('[scheduler] Cycle failed:', err);
    }
  });

  console.log(
    `[scheduler] Starting weekly weight-recalibration cron with schedule "${env.RECALIBRATION_CRON_SCHEDULE}"`
  );
  cron.schedule(env.RECALIBRATION_CRON_SCHEDULE, () => {
    console.log(`[scheduler] Running weight recalibration at ${new Date().toISOString()}`);
    try {
      const outcome = runRecalibration();
      console.log(`[scheduler] Recalibration complete:`, outcome.run);
    } catch (err) {
      console.error('[scheduler] Recalibration failed:', err);
    }
  });
}
