import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildRoundTrips, generateCandidates, scoreWeights } from './backtester.js';
import { defaultWeights } from './signalEngine.js';
import type { CombinedSignal, TradeLogEntry } from '../types.js';

function makeSignal(overrides: Partial<CombinedSignal> = {}): CombinedSignal {
  return {
    symbol: 'AAPL',
    action: 'buy',
    confidence: 0.6,
    pattern: { type: 'golden_cross', direction: 1, strength: 0.8, detail: 'test' },
    news: { averageSentiment: 0.5, articleCount: 3, strength: 0.6, source: 'ai' },
    reasoning: 'test',
    generatedAt: '2026-08-01T00:00:00.000Z',
    ...overrides
  };
}

function makeTrade(overrides: Partial<TradeLogEntry>): TradeLogEntry {
  return {
    id: randomUUID(),
    symbol: 'AAPL',
    side: 'buy',
    quantity: 10,
    estimatedPrice: 100,
    status: 'filled',
    mode: 'paper',
    reasoning: '',
    riskNotes: '',
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides
  };
}

describe('buildRoundTrips', () => {
  it('pairs a buy and a later sell into one profitable round trip', () => {
    const signal = makeSignal();
    const trades = [
      makeTrade({ side: 'buy', quantity: 10, estimatedPrice: 100, createdAt: '2026-08-01T00:00:00.000Z', signalId: 1 }),
      makeTrade({ side: 'sell', quantity: 10, estimatedPrice: 110, createdAt: '2026-08-05T00:00:00.000Z' })
    ];
    const roundTrips = buildRoundTrips(trades, new Map([[1, signal]]));
    expect(roundTrips).toHaveLength(1);
    expect(roundTrips[0].realizedPnl).toBeCloseTo(100); // (110-100)*10
  });

  it('splits a sell across multiple FIFO buy lots', () => {
    const signal = makeSignal();
    const trades = [
      makeTrade({ side: 'buy', quantity: 5, estimatedPrice: 100, createdAt: '2026-08-01T00:00:00.000Z', signalId: 1 }),
      makeTrade({ side: 'buy', quantity: 5, estimatedPrice: 120, createdAt: '2026-08-02T00:00:00.000Z', signalId: 2 }),
      makeTrade({ side: 'sell', quantity: 10, estimatedPrice: 130, createdAt: '2026-08-05T00:00:00.000Z' })
    ];
    const roundTrips = buildRoundTrips(trades, new Map([[1, signal], [2, signal]]));
    expect(roundTrips).toHaveLength(2);
    expect(roundTrips[0].realizedPnl).toBeCloseTo(150); // (130-100)*5
    expect(roundTrips[1].realizedPnl).toBeCloseTo(50); // (130-120)*5
  });

  it('skips buy lots with no linked signal', () => {
    const trades = [
      makeTrade({ side: 'buy', quantity: 10, estimatedPrice: 100, createdAt: '2026-08-01T00:00:00.000Z' }),
      makeTrade({ side: 'sell', quantity: 10, estimatedPrice: 110, createdAt: '2026-08-05T00:00:00.000Z' })
    ];
    const roundTrips = buildRoundTrips(trades, new Map());
    expect(roundTrips).toHaveLength(0);
  });

  it('ignores non-filled trades', () => {
    const signal = makeSignal();
    const trades = [
      makeTrade({ side: 'buy', quantity: 10, estimatedPrice: 100, status: 'blocked_by_risk', signalId: 1 }),
      makeTrade({ side: 'sell', quantity: 10, estimatedPrice: 110 })
    ];
    const roundTrips = buildRoundTrips(trades, new Map([[1, signal]]));
    expect(roundTrips).toHaveLength(0);
  });
});

describe('scoreWeights', () => {
  it('counts realized P&L for round trips the candidate would still buy', () => {
    const bullishSignal = makeSignal({
      pattern: { type: 'golden_cross', direction: 1, strength: 1, detail: '' },
      news: { averageSentiment: 1, articleCount: 5, strength: 1, source: 'ai' }
    });
    const roundTrips = [
      { symbol: 'AAPL', buySignal: bullishSignal, quantity: 10, buyPrice: 100, sellPrice: 110, realizedPnl: 100 }
    ];
    const result = scoreWeights(defaultWeights, roundTrips);
    expect(result.roundTripsTaken).toBe(1);
    expect(result.score).toBeCloseTo(100);
  });

  it('excludes round trips a stricter candidate would have skipped', () => {
    const weakSignal = makeSignal({
      pattern: { type: 'golden_cross', direction: 1, strength: 0.1, detail: '' },
      news: { averageSentiment: 0.1, articleCount: 1, strength: 0.1, source: 'ai' }
    });
    const roundTrips = [
      { symbol: 'AAPL', buySignal: weakSignal, quantity: 10, buyPrice: 100, sellPrice: 90, realizedPnl: -100 }
    ];
    const strictWeights = { ...defaultWeights, buyConfidenceThreshold: 0.9 };
    const result = scoreWeights(strictWeights, roundTrips);
    expect(result.roundTripsTaken).toBe(0);
    expect(result.score).toBe(0);
  });
});

describe('generateCandidates', () => {
  it('keeps patternWeight/newsWeight complementary and within bounds', () => {
    const candidates = generateCandidates(defaultWeights);
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) {
      expect(c.patternWeight + c.newsWeight).toBeCloseTo(1);
      expect(c.patternWeight).toBeGreaterThanOrEqual(0.1);
      expect(c.patternWeight).toBeLessThanOrEqual(0.9);
      expect(c.buyConfidenceThreshold).toBeGreaterThanOrEqual(0.15);
      expect(c.buyConfidenceThreshold).toBeLessThanOrEqual(0.6);
    }
  });
});
