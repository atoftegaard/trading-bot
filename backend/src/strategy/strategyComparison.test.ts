import { describe, expect, it } from 'vitest';
import { backtestStrategy } from './strategyComparison.js';
import type { PatternStrategy } from './patterns.js';
import type { Candle, PatternResult } from '../types.js';

function candle(close: number, time = '2026-08-01T00:00:00.000Z'): Candle {
  return { time, open: close, high: close, low: close, close, volume: 0 };
}

function none(): PatternResult {
  return { type: 'none', direction: 0, strength: 0, detail: '' };
}

function directed(direction: -1 | 1): PatternResult {
  return { type: 'none', direction, strength: 1, detail: '' };
}

/** A scripted strategy: index i's signal is `directions[i]` (undefined -> flat). */
function scripted(directions: Array<-1 | 0 | 1>): PatternStrategy {
  return {
    id: 'sma_rsi_combined',
    label: 'scripted',
    description: '',
    detect: (candles: Candle[]) => {
      const dir = directions[candles.length - 1] ?? 0;
      return dir === 0 ? none() : directed(dir);
    }
  };
}

describe('backtestStrategy', () => {
  it('buys on +1 while flat and sells on -1 while long, ignoring no-op signals', () => {
    // idx:      0    1    2    3    4    5    6
    // dir:      0    1    1   -1   -1    1    0
    // close:  100  100  100  110  110   90   95
    const closes = [100, 100, 100, 110, 110, 90, 95];
    const candles = closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([0, 1, 1, -1, -1, 1, 0]);

    const result = backtestStrategy(candles, strategy);

    // The +1 at idx 2 is a no-op (already long since idx 1); the -1 at idx 4
    // is a no-op (already flat since idx 3 closed it).
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ entryPrice: 100, exitPrice: 110 });
    expect(result.trades[0].pnlPct).toBeCloseTo(0.1);
    expect(result.winCount).toBe(1);
    expect(result.lossCount).toBe(0);
    expect(result.openPositionAtEnd).toBe(true);
    expect(result.openPosition).toMatchObject({ entryTime: '2026-08-01T05:00:00.000Z', entryPrice: 90 });
    // Closed trade (0.10) + unrealized on the idx-5 entry at 90, marked at
    // the last close of 95: (95-90)/90.
    expect(result.totalReturnPct).toBeCloseTo(0.1 + (95 - 90) / 90);
  });

  it('never shorts: a -1 signal while flat is a no-op', () => {
    const candles = [100, 90].map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([-1, -1]);
    const result = backtestStrategy(candles, strategy);
    expect(result.trades).toHaveLength(0);
    expect(result.openPositionAtEnd).toBe(false);
    expect(result.totalReturnPct).toBe(0);
  });

  it('counts a losing round trip', () => {
    const candles = [100, 90].map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([1, -1]);
    const result = backtestStrategy(candles, strategy);
    expect(result.trades).toHaveLength(1);
    expect(result.winCount).toBe(0);
    expect(result.lossCount).toBe(1);
    expect(result.totalReturnPct).toBeCloseTo(-0.1);
  });
});
