// The "continuously learns and improves" piece described in CONTEXT.md,
// deliberately built as a slow, auditable loop rather than something that
// updates on every trade:
//
//   1. Pull closed paper-trading round trips (see backtester.ts) and the
//      pattern/news signal that triggered each one.
//   2. Backtest the current weights and a small neighborhood of candidate
//      weights against that same history.
//   3. Only promote a candidate if it beats the current weights by a
//      configured margin on enough samples - never applied live untested.
//   4. Log the outcome either way (promoted or not) so *why* the weights
//      did or didn't change is always inspectable later.
import { defaultWeights } from './signalEngine.js';
import { buildRoundTrips, generateCandidates, scoreWeights, type RoundTrip } from './backtester.js';
import { env } from '../config/env.js';
import * as store from '../store/store.js';
import type { CombinedSignal, RecalibrationRun, StrategyWeights } from '../types.js';

export interface RecalibrationOutcome {
  run: RecalibrationRun;
  promotedWeights: StrategyWeights | null;
}

function loadRoundTrips(): RoundTrip[] {
  // Round trips only close over paper trades right now - going live doesn't
  // change this job, but real Saxo fills would need the same signalId
  // linkage before they'd feed into it.
  const trades = store.listTrades(5000).filter((t) => t.mode === 'paper');
  const signalIds = new Set(trades.map((t) => t.signalId).filter((id): id is number => id != null));
  const signalsById = new Map<number, CombinedSignal>();
  for (const id of signalIds) {
    const signal = store.getSignalById(id);
    if (signal) signalsById.set(id, signal);
  }
  return buildRoundTrips(trades, signalsById);
}

/**
 * Runs one recalibration pass. Safe to call any time (manual trigger or the
 * weekly cron) - if there isn't enough history yet it just logs that and
 * leaves the current weights untouched.
 */
export function runRecalibration(): RecalibrationOutcome {
  const baseline = store.getLatestWeights() ?? defaultWeights;
  const roundTrips = loadRoundTrips();
  const baselineResult = scoreWeights(baseline, roundTrips);

  if (roundTrips.length < env.MIN_ROUND_TRIPS_FOR_RECALIBRATION) {
    const run = store.logRecalibrationRun({
      ranAt: new Date().toISOString(),
      roundTripsConsidered: roundTrips.length,
      baselineVersion: baseline.version,
      baselineScore: baselineResult.score,
      candidateVersion: null,
      candidateScore: null,
      promoted: false,
      notes: `Not enough closed paper trades yet to recalibrate (${roundTrips.length}/${env.MIN_ROUND_TRIPS_FOR_RECALIBRATION} round trips). Weights unchanged.`
    });
    return { run, promotedWeights: null };
  }

  const candidates = generateCandidates(baseline);
  let best = { weights: baseline, result: baselineResult };
  for (const candidate of candidates) {
    const result = scoreWeights(candidate, roundTrips);
    if (result.score > best.result.score) {
      best = { weights: candidate, result };
    }
  }

  // Require a real improvement, not float noise: beat baseline by the
  // configured margin (relative if baseline made money, a flat $1 floor if
  // baseline was flat/negative so a tiny relative % doesn't trivially pass).
  const requiredScore =
    baselineResult.score > 0
      ? baselineResult.score * (1 + env.RECALIBRATION_IMPROVEMENT_MARGIN)
      : baselineResult.score + Math.max(1, Math.abs(baselineResult.score) * env.RECALIBRATION_IMPROVEMENT_MARGIN);

  const improved = best.weights !== baseline && best.result.score > requiredScore;

  if (!improved) {
    const run = store.logRecalibrationRun({
      ranAt: new Date().toISOString(),
      roundTripsConsidered: roundTrips.length,
      baselineVersion: baseline.version,
      baselineScore: baselineResult.score,
      candidateVersion: null,
      candidateScore: best.result.score,
      promoted: false,
      notes: `Best candidate scored ${best.result.score.toFixed(2)} vs baseline ${baselineResult.score.toFixed(2)} over ${roundTrips.length} round trips - did not clear the ${(env.RECALIBRATION_IMPROVEMENT_MARGIN * 100).toFixed(0)}% improvement bar. Weights unchanged.`
    });
    return { run, promotedWeights: null };
  }

  const promoted: StrategyWeights = {
    ...best.weights,
    version: baseline.version + 1,
    updatedAt: new Date().toISOString(),
    notes:
      `Auto-recalibrated from v${baseline.version}: backtested score ${best.result.score.toFixed(2)} ` +
      `(took ${best.result.roundTripsTaken}/${roundTrips.length} round trips) vs baseline ${baselineResult.score.toFixed(2)} ` +
      `(took ${baselineResult.roundTripsTaken}/${roundTrips.length}).`
  };
  store.saveWeights(promoted);

  const run = store.logRecalibrationRun({
    ranAt: new Date().toISOString(),
    roundTripsConsidered: roundTrips.length,
    baselineVersion: baseline.version,
    baselineScore: baselineResult.score,
    candidateVersion: promoted.version,
    candidateScore: best.result.score,
    promoted: true,
    notes: promoted.notes
  });

  return { run, promotedWeights: promoted };
}
