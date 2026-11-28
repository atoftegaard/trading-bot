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
import type { Candle, PatternStrategy } from '../types.js';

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
 *
 * `reportFromIndex` lets the caller hand in extra *leading* history purely
 * as warmup context - `detect()` still sees it (so calendar-day-based
 * indicators like pdh()/pdl() have a complete prior day to look back on
 * even when the requested display range alone wouldn't contain one), but
 * signals before that index are ignored rather than opening/closing
 * simulated trades, the same way a live bot never acts on history from
 * before it started watching. Defaults to 0 (report on everything) so
 * existing callers that already pass exactly the candles they want
 * reported on are unaffected.
 */
export function backtestStrategy(candles: Candle[], strategy: PatternStrategy, reportFromIndex = 0): StrategyBacktestResult {
  const trades: StrategyBacktestTrade[] = [];
  let position: { entryTime: string; entryPrice: number } | null = null;

  for (let i = 0; i < candles.length; i++) {
    const result = strategy.detect(candles.slice(0, i + 1));
    if (i < reportFromIndex) continue; // warmup-only bar - indicators see it, but nothing acts on it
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

export function compareStrategies(candles: Candle[], strategies: PatternStrategy[], reportFromIndex = 0): StrategyBacktestResult[] {
  return strategies.map((s) => backtestStrategy(candles, s, reportFromIndex));
}

/** A single symbol's result for one strategy, tagged with which symbol it came from. */
export interface StrategyBacktestBySymbol extends StrategyBacktestResult {
  symbol: string;
}

export interface AggregatedStrategyResult {
  strategyId: string;
  label: string;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  // null rather than 0 when there are no closed trades to rate yet -
  // distinguishes "no data" from "0% win rate".
  winRate: number | null;
  // Mean of each symbol's totalReturnPct, not a pooled sum - keeps the
  // figure a comparable "% return per symbol" regardless of watchlist size.
  avgReturnPct: number;
  openPositionSymbols: string[];
  bySymbol: StrategyBacktestBySymbol[];
}

/**
 * Merges one compareStrategies() result set per watchlist symbol into a
 * single per-strategy ranking, so strategies (not instruments) are what's
 * being compared - the point of the comparison is lost if it only ever
 * ran against one hand-picked symbol.
 */
export function aggregateStrategyResults(
  perSymbol: Array<{ symbol: string; results: StrategyBacktestResult[] }>
): AggregatedStrategyResult[] {
  const byStrategy = new Map<string, AggregatedStrategyResult>();

  for (const { symbol, results } of perSymbol) {
    for (const r of results) {
      let agg = byStrategy.get(r.strategyId);
      if (!agg) {
        agg = {
          strategyId: r.strategyId,
          label: r.label,
          totalTrades: 0,
          winCount: 0,
          lossCount: 0,
          winRate: null,
          avgReturnPct: 0,
          openPositionSymbols: [],
          bySymbol: []
        };
        byStrategy.set(r.strategyId, agg);
      }
      agg.totalTrades += r.trades.length;
      agg.winCount += r.winCount;
      agg.lossCount += r.lossCount;
      if (r.openPositionAtEnd) agg.openPositionSymbols.push(symbol);
      agg.bySymbol.push({ ...r, symbol });
    }
  }

  for (const agg of byStrategy.values()) {
    const closed = agg.winCount + agg.lossCount;
    agg.winRate = closed > 0 ? agg.winCount / closed : null;
    agg.avgReturnPct = agg.bySymbol.reduce((sum, r) => sum + r.totalReturnPct, 0) / agg.bySymbol.length;
  }

  return [...byStrategy.values()];
}
