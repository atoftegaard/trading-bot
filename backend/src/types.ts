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
  | 'none';

export interface PatternResult {
  type: PatternSignalType;
  strength: number; // 0..1
  detail: string;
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
