// Chart resolution for /api/candles. Mapped to Saxo's Horizon (minutes) in
// broker/saxoClient.ts and to a synthetic candle spacing in data/marketData.ts.
export type ChartInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1D' | '1W';

export const CHART_INTERVALS: ChartInterval[] = ['1m', '5m', '15m', '1h', '4h', '1D', '1W'];

// How far back the chart looks, independent of candle granularity above.
export type ChartRange = '1H' | '6H' | '1D' | '1W' | '1M' | '3M' | '6M' | '12M';

export const CHART_RANGES: ChartRange[] = ['1H', '6H', '1D', '1W', '1M', '3M', '6M', '12M'];

export interface Candle {
  time: string; // ISO timestamp
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface NewsItem {
  headline: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string; // ISO timestamp
  // -1 (very negative) .. +1 (very positive). null if not scored.
  sentiment: number | null;
}

export type PatternSignalType =
  | 'golden_cross' // fast MA crosses above slow MA
  | 'death_cross' // fast MA crosses below slow MA
  | 'rsi_oversold_recovery' // RSI was <30 and is now turning up
  | 'rsi_overbought'
  | 'macd_bullish_cross' // MACD line crosses above its signal line
  | 'macd_bearish_cross'
  | 'bollinger_oversold' // close broke below the lower band
  | 'bollinger_overbought'
  | 'donchian_breakout_up' // close broke above the prior N-bar high
  | 'donchian_breakout_down'
  | 'box_breakout_up' // close broke above the box top (prior day's high, or a rolling consolidation range)
  | 'box_breakout_down'
  | 'box_trap_fade_up' // failed breakdown below the box floor, closed back inside - fade back up
  | 'box_trap_fade_down' // failed breakout above the box top, closed back inside - fade back down
  | 'box_giveback_up' // a confirmed (multi-bar) breakdown gave back to above the box bottom
  | 'box_giveback_down' // a confirmed (multi-bar) breakout gave back to below the box top
  | 'custom_expression_entry' // a user-defined strategy/expressionLanguage.ts entry expression evaluated true
  | 'custom_expression_exit' // ...its exit expression evaluated true
  | 'none';

export interface PatternResult {
  type: PatternSignalType;
  direction: -1 | 0 | 1;
  strength: number; // 0..1
  detail: string;
}

// A strategy id - either one of the seeded strategies (see
// strategy/seedStrategies.ts) or a slugified-label id for one a user
// created. No structural difference between the two - every strategy is
// just a row in the strategy_definitions table (store.ts), all equally
// editable/deletable. See strategy/strategyRegistry.ts.
export type PatternStrategyId = string;

// Every strategy - seeded or user-created - is compiled from this same
// shape (strategy/expressionLanguage.ts's compileExpression) into this same
// runtime interface. detect() is a pure function of candle history.
export interface PatternStrategy {
  id: string;
  label: string;
  description: string;
  detect: (candles: Candle[]) => PatternResult;
}

export interface NewsScore {
  averageSentiment: number; // -1..1
  articleCount: number;
  strength: number; // 0..1, scaled by both sentiment and volume of news
  source: 'ai' | 'keyword_fallback';
  aiReasoning?: string;
}

export interface CombinedSignal {
  symbol: string;
  action: 'buy' | 'sell' | 'hold';
  confidence: number; // 0..1
  pattern: PatternResult;
  news: NewsScore;
  reasoning: string;
  generatedAt: string;
}

export type TradeStatus = 'proposed' | 'blocked_by_risk' | 'placed' | 'rejected' | 'filled';

export interface TradeLogEntry {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  estimatedPrice: number;
  status: TradeStatus;
  mode: 'paper' | 'live';
  reasoning: string;
  riskNotes: string;
  createdAt: string;
  brokerOrderId?: string;
  // Links back to the signals row that produced this trade, so the
  // recalibration job can replay the exact pattern/news inputs under a
  // candidate weight set. Absent on trades logged before this column existed.
  signalId?: number;
}

export interface Position {
  symbol: string;
  quantity: number;
  averageEntryPrice: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  openedAt: string;
}

export interface AccountSnapshot {
  equity: number;
  cash: number;
  realizedPnlToday: number;
  positions: Position[];
  asOf: string;
}

export interface StrategyWeights {
  version: number;
  patternWeight: number; // how much pattern signal contributes vs news
  newsWeight: number;
  buyConfidenceThreshold: number;
  sellConfidenceThreshold: number;
  updatedAt: string;
  notes: string;
}

// A strategy as stored (its entry/exit expression source, not yet
// compiled) - see strategy/strategyRegistry.ts for how this becomes a
// runtime PatternStrategy, and store.ts for persistence.
export interface StrategyDefinition {
  id: string;
  label: string;
  description: string;
  entryExpr: string;
  exitExpr: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecalibrationRun {
  id: number;
  ranAt: string;
  roundTripsConsidered: number;
  baselineVersion: number;
  baselineScore: number;
  candidateVersion: number | null;
  candidateScore: number | null;
  promoted: boolean;
  notes: string;
}
