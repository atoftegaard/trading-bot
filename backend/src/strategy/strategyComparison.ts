// Simulates every pattern strategy walking forward through the same candle
// series, so you can see how each would have performed without actually
// running them live. Deliberately isolated from combineSignal/news/weights -
// this answers "what would this technical strategy alone have done", not
// "what would the full bot have done" (see strategy/backtester.ts for that,
// which replays real logged trades under candidate weight sets instead).
//
// Mirrors the live risk manager's "no shorting" rule (risk/riskManager.ts):
// long-only, one open position at a time, enter on a +1 direction while
// flat, exit on a -1 direction while long. A -1 while flat or a +1 while
// already long is a no-op here, exactly like a real cycle would reject it.
import type { PatternStrategy } from './patterns.js';
import type { Candle } from '../types.js';

export interface StrategyBacktestTrade {
  entryTime: string;
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  pnlPct: number;
}

export interface StrategyBacktestResult {
  strategyId: string;
  label: string;
  trades: StrategyBacktestTrade[];
  winCount: number;
  lossCount: number;
  totalReturnPct: number; // sum of closed-trade pnlPct, plus any still-open position's unrealized pnlPct
  openPositionAtEnd: boolean;
  // Present only when openPositionAtEnd - lets a chart overlay draw the
  // still-open entry even though it has no matching exit in `trades` yet.
  openPosition?: { entryTime: string; entryPrice: number };
}

/**
 * Walks the candle series bar by bar, calling `strategy.detect` on only the
 * history available up to that bar (exactly what a live cycle would have
 * seen at the time) - not the whole series at once, which would let later
 * strategies "see the future" and produce unrealistically good backtests.
 */
export function backtestStrategy(candles: Candle[], strategy: PatternStrategy): StrategyBacktestResult {
  const trades: StrategyBacktestTrade[] = [];
  let position: { entryTime: string; entryPrice: number } | null = null;

  for (let i = 0; i < candles.length; i++) {
    const result = strategy.detect(candles.slice(0, i + 1));
    const { time, close } = candles[i];

    if (result.direction === 1 && !position) {
      position = { entryTime: time, entryPrice: close };
    } else if (result.direction === -1 && position) {
      trades.push({
        entryTime: position.entryTime,
        entryPrice: position.entryPrice,
        exitTime: time,
        exitPrice: close,
        pnlPct: (close - position.entryPrice) / position.entryPrice
      });
      position = null;
    }
  }

  const lastClose = candles[candles.length - 1]?.close;
  const openUnrealizedPct = position && lastClose ? (lastClose - position.entryPrice) / position.entryPrice : 0;

  return {
    strategyId: strategy.id,
    label: strategy.label,
    trades,
    winCount: trades.filter((t) => t.pnlPct > 0).length,
    lossCount: trades.filter((t) => t.pnlPct <= 0).length,
    totalReturnPct: trades.reduce((sum, t) => sum + t.pnlPct, 0) + openUnrealizedPct,
    openPositionAtEnd: position !== null,
    openPosition: position ? { entryTime: position.entryTime, entryPrice: position.entryPrice } : undefined
  };
}

export function compareStrategies(candles: Candle[], strategies: PatternStrategy[]): StrategyBacktestResult[] {
  return strategies.map((s) => backtestStrategy(candles, s));
}
