// Pure, deterministic replay logic for the weekly recalibration job. No I/O
// here on purpose - it only takes data the caller already loaded from the
// store, so it's cheap to unit test and easy to reason about independently
// of SQLite or the scheduler.
import { combineSignal } from './signalEngine.js';
import type { CombinedSignal, StrategyWeights, TradeLogEntry } from '../types.js';

export interface RoundTrip {
  symbol: string;
  buySignal: CombinedSignal;
  quantity: number;
  buyPrice: number;
  sellPrice: number;
  realizedPnl: number;
}

/**
 * Matches buy/sell fills per symbol on a FIFO basis to reconstruct closed
 * round trips, and attaches the pattern/news breakdown of the signal that
 * triggered each buy lot (via TradeLogEntry.signalId). Trades without a
 * linked signal (e.g. logged before that column existed) are skipped - we
 * can't replay a decision we don't have the inputs for.
 *
 * Only entry decisions are replayed under candidate weights (see
 * scoreWeights below); exits use the actual historical sell price, since we
 * don't know what price a different sell threshold would have exited at.
 * This is a deliberate simplification, not an oversight.
 */
export function buildRoundTrips(trades: TradeLogEntry[], signalsById: Map<number, CombinedSignal>): RoundTrip[] {
  const filled = trades.filter((t) => t.status === 'filled').sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const openLots: Record<string, Array<{ quantity: number; price: number; signal: CombinedSignal | null }>> = {};
  const roundTrips: RoundTrip[] = [];

  for (const trade of filled) {
    if (trade.side === 'buy') {
      const signal = trade.signalId != null ? (signalsById.get(trade.signalId) ?? null) : null;
      (openLots[trade.symbol] ??= []).push({ quantity: trade.quantity, price: trade.estimatedPrice, signal });
      continue;
    }

    // Sell: consume open lots FIFO, emitting one round trip per lot consumed
    // (a single sell can close multiple earlier buy lots).
    let remaining = trade.quantity;
    const lots = openLots[trade.symbol] ?? [];
    while (remaining > 1e-9 && lots.length > 0) {
      const lot = lots[0];
      const qty = Math.min(lot.quantity, remaining);
      if (lot.signal) {
        roundTrips.push({
          symbol: trade.symbol,
          buySignal: lot.signal,
          quantity: qty,
          buyPrice: lot.price,
          sellPrice: trade.estimatedPrice,
          realizedPnl: (trade.estimatedPrice - lot.price) * qty
        });
      }
      lot.quantity -= qty;
      remaining -= qty;
      if (lot.quantity <= 1e-9) lots.shift();
    }
  }

  return roundTrips;
}

export interface WeightScore {
  score: number; // sum of realized P&L on round trips this weight set would still have entered
  roundTripsTaken: number;
  roundTripsConsidered: number;
}

/**
 * Replays each round trip's original pattern+news inputs through
 * combineSignal() with a candidate weight set. If the candidate would still
 * say "buy", its realized P&L counts toward the score; if the candidate
 * would have held or sold instead, it's treated as a trade avoided (scores
 * 0, neither reward nor penalty) rather than guessed at.
 */
export function scoreWeights(weights: StrategyWeights, roundTrips: RoundTrip[]): WeightScore {
  let score = 0;
  let roundTripsTaken = 0;

  for (const rt of roundTrips) {
    const replay = combineSignal(rt.symbol, rt.buySignal.pattern, rt.buySignal.news, weights);
    if (replay.action === 'buy') {
      score += rt.realizedPnl;
      roundTripsTaken++;
    }
  }

  return { score, roundTripsTaken, roundTripsConsidered: roundTrips.length };
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(max, value)) * 100) / 100;
}

/**
 * Generates a modest grid of neighboring weight sets around the baseline by
 * perturbing the pattern/news balance and the buy/sell confidence
 * thresholds a step or two in each direction. Deliberately small and local
 * (not a general optimizer) so the result stays close to and explainable in
 * terms of the current weights, rather than jumping to something exotic off
 * a few weeks of paper trades.
 */
export function generateCandidates(base: StrategyWeights): StrategyWeights[] {
  const patternSteps = [-0.2, -0.1, 0, 0.1, 0.2];
  const thresholdSteps = [-0.1, -0.05, 0, 0.05, 0.1];

  const candidates: StrategyWeights[] = [];
  for (const dp of patternSteps) {
    for (const dt of thresholdSteps) {
      const patternWeight = clamp(base.patternWeight + dp, 0.1, 0.9);
      const newsWeight = clamp(1 - patternWeight, 0.1, 0.9);
      const buyConfidenceThreshold = clamp(base.buyConfidenceThreshold + dt, 0.15, 0.6);
      const sellConfidenceThreshold = clamp(base.sellConfidenceThreshold + dt, 0.15, 0.6);
      candidates.push({
        ...base,
        patternWeight,
        newsWeight,
        buyConfidenceThreshold,
        sellConfidenceThreshold
      });
    }
  }
  return candidates;
}
