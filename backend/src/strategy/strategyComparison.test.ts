import { describe, expect, it } from 'vitest';
import { aggregateStrategyResults, backtestStrategy } from './strategyComparison.js';
import type { Candle, PatternResult, PatternStrategy } from '../types.js';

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

  it('reportFromIndex: detect() still sees warmup bars, but signals before it are ignored', () => {
    // idx:  0   1   2   3   4
    // dir:  1  -1   1  -1   0   <- a signal at idx 0 (in the warmup region) and idx 1 (also warmup) should have no effect
    const closes = [100, 110, 100, 120, 115];
    const candles = closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([1, -1, 1, -1, 0]);
    // reportFromIndex=2: only the idx=2 entry / idx=3 exit should be reported.
    const result = backtestStrategy(candles, strategy, 2);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ entryPrice: 100, exitPrice: 120 });
  });

  it('reportFromIndex: a position opened during warmup is not retroactively reported even if it would exit inside the reported window', () => {
    // idx:  0   1   2
    // dir:  1   0  -1   <- opened during warmup (idx 0), only the exit (idx 2) is inside the reported window
    const closes = [100, 105, 110];
    const candles = closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([1, 0, -1]);
    const result = backtestStrategy(candles, strategy, 1);
    // The exit signal at idx 2 has no open position to close (from the
    // reported window's perspective, nothing ever entered) - a live bot
    // that started watching at idx 1 would see exactly the same thing.
    expect(result.trades).toHaveLength(0);
    expect(result.openPositionAtEnd).toBe(false);
  });
});

describe('aggregateStrategyResults', () => {
  it('pools trade counts and averages returns across symbols, per strategy', () => {
    const candlesA = [100, 90].map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const candlesB = [100, 110].map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([1, -1]);

    const perSymbol = [
      { symbol: 'AAA', results: [backtestStrategy(candlesA, strategy)] },
      { symbol: 'BBB', results: [backtestStrategy(candlesB, strategy)] }
    ];

    const [agg] = aggregateStrategyResults(perSymbol);

    expect(agg.strategyId).toBe('sma_rsi_combined');
    expect(agg.totalTrades).toBe(2);
    expect(agg.winCount).toBe(1);
    expect(agg.lossCount).toBe(1);
    expect(agg.winRate).toBeCloseTo(0.5);
    // AAA: -10%, BBB: +10% -> average 0%, not a pooled sum.
    expect(agg.avgReturnPct).toBeCloseTo(0);
    expect(agg.bySymbol.map((r) => r.symbol)).toEqual(['AAA', 'BBB']);
  });

  it('reports a null win rate when no symbol produced a closed trade', () => {
    const candles = [100, 100].map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`));
    const strategy = scripted([0, 0]);
    const perSymbol = [{ symbol: 'AAA', results: [backtestStrategy(candles, strategy)] }];

    const [agg] = aggregateStrategyResults(perSymbol);

    expect(agg.winRate).toBeNull();
    expect(agg.totalTrades).toBe(0);
  });
});
