import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

// Mirrors of the backend's src/types.ts shapes (kept minimal and duplicated
// here rather than shared, since frontend/backend are separate npm
// projects in this scaffold - fine for now, worth a shared package later
// if the types drift).
export interface Status {
  mode: 'paper' | 'live';
  saxoEnvironment: 'sim' | 'live';
  aiConfigured: boolean;
  killSwitchEngaged: boolean;
  lastCycle: CycleResult | null;
}

export interface CycleResult {
  ranAt: string;
  symbolsProcessed: number;
  tradesProposed: number;
  tradesPlaced: number;
  notes: string[];
}

export type AssetType = 'Stock' | 'FxSpot';

export interface TradeLogEntry {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  estimatedPrice: number;
  status: string;
  mode: string;
  reasoning: string;
  riskNotes: string;
  createdAt: string;
  currency: string;
  assetType: AssetType;
}

export interface Position {
  symbol: string;
  quantity: number;
  averageEntryPrice: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  openedAt: string;
  currency: string;
  assetType: AssetType;
}

export interface AccountSnapshot {
  equity: number;
  cash: number;
  realizedPnlToday: number;
  positions: Position[];
  asOf: string;
  currency: string;
}

export interface StrategyWeights {
  version: number;
  patternWeight: number;
  newsWeight: number;
  buyConfidenceThreshold: number;
  sellConfidenceThreshold: number;
  updatedAt: string;
  notes: string;
}

export interface WeightsResponse {
  current: StrategyWeights;
  history: StrategyWeights[];
}

export interface WatchlistEntry {
  symbol: string;
  exchange: string;
  displayName: string;
  assetType: AssetType;
  currency?: string; // server-derived from exchange; never sent when adding a ticker
}

export type ChartInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1D' | '1W';
export const CHART_INTERVALS: ChartInterval[] = ['1m', '5m', '15m', '1h', '4h', '1D', '1W'];

export type ChartRange = '1H' | '6H' | '1D' | '1W' | '1M' | '3M' | '6M' | '12M';
export const CHART_RANGES: ChartRange[] = ['1H', '6H', '1D', '1W', '1M', '3M', '6M', '12M'];

export interface Candle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CandlesResponse {
  candles: Candle[];
  demo: boolean;
  currency: string;
  assetType: AssetType;
}

export interface Quote {
  price: number;
  time: string;
  demo: boolean;
  currency: string;
  assetType: AssetType;
}

/** FX pairs are conventionally quoted to 5 decimals (pips); everything else gets generous-but-bounded precision instead of a hard 2-decimal cap. */
export function pricePrecision(assetType: AssetType): string {
  return assetType === 'FxSpot' ? '1.5-5' : '1.2-6';
}

export interface PatternStrategyOption {
  id: string;
  label: string;
  description: string;
}

export interface StrategiesResponse {
  active: string;
  options: PatternStrategyOption[];
}

export interface StrategyDefinition {
  id: string;
  label: string;
  description: string;
  entryExpr: string;
  exitExpr: string;
  minHistory: number;
}

export interface StrategyDefinitionInput {
  label: string;
  description: string;
  entryExpr: string;
  exitExpr: string;
}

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
  totalReturnPct: number;
  openPositionAtEnd: boolean;
  openPosition?: { entryTime: string; entryPrice: number };
}

/** One symbol's backtest result for one strategy, as part of an aggregated run. */
export interface StrategyBacktestBySymbol extends StrategyBacktestResult {
  symbol: string;
}

export interface AggregatedStrategyResult {
  strategyId: string;
  label: string;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  winRate: number | null;
  avgReturnPct: number;
  openPositionSymbols: string[];
  bySymbol: StrategyBacktestBySymbol[];
}

// Comparison timespans the backend accepts - a subset of ChartRange (see
// backend's COMPARISON_RANGES).
export type ComparisonRange = '1D' | '1W' | '1M' | '6M' | '12M';

export const COMPARISON_RANGE_OPTIONS: { value: ComparisonRange; label: string }[] = [
  { value: '1D', label: 'Latest trading day' },
  { value: '1W', label: 'Last week' },
  { value: '1M', label: 'Last month' },
  { value: '6M', label: 'Last 6 months' },
  { value: '12M', label: 'Last year' }
];

export interface StrategyBacktestResponse {
  interval: ChartInterval;
  range: ComparisonRange;
  symbols: string[];
  demo: boolean;
  results: AggregatedStrategyResult[];
}

export interface IndicatorPoint {
  time: number; // unix seconds, matching the candle chart's own bar times
  value: number;
}

// overlay = same scale as price (sma, pdh/pdl, bollinger bands, ...) - plot
// directly on the candlestick pane. oscillator = its own scale (RSI 0-100,
// MACD) - needs a separate pane, would look broken plotted against price.
export interface IndicatorSeries {
  name: string; // e.g. "sma(10)" - already formatted for display
  kind: 'overlay' | 'oscillator';
  points: IndicatorPoint[];
}

export interface StrategyIndicatorsResponse {
  symbol: string;
  interval: ChartInterval;
  range: ChartRange;
  series: IndicatorSeries[];
}

/** Tells the chart which symbol/interval/range to switch to, which strategy's simulated trades to overlay as markers, and what indicator values those decisions were based on. */
export interface ChartSimOverlay {
  symbol: string;
  interval: ChartInterval;
  range: ChartRange;
  result: StrategyBacktestResult;
  indicatorSeries: IndicatorSeries[];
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

@Injectable({ providedIn: 'root' })
export class ApiService {
  // Change if your backend runs on a different host/port.
  private readonly baseUrl = 'http://localhost:4000';

  constructor(private http: HttpClient) {}

  getStatus(): Observable<Status> {
    return this.http.get<Status>(`${this.baseUrl}/api/status`);
  }

  runCycle(): Observable<CycleResult> {
    return this.http.post<CycleResult>(`${this.baseUrl}/api/run-cycle`, {});
  }

  getTrades(): Observable<TradeLogEntry[]> {
    return this.http.get<TradeLogEntry[]>(`${this.baseUrl}/api/trades`);
  }

  getPositions(): Observable<AccountSnapshot> {
    return this.http.get<AccountSnapshot>(`${this.baseUrl}/api/positions`);
  }

  setKillSwitch(on: boolean): Observable<{ killSwitchEngaged: boolean }> {
    return this.http.post<{ killSwitchEngaged: boolean }>(`${this.baseUrl}/api/kill-switch`, { on });
  }

  getWeights(): Observable<WeightsResponse> {
    return this.http.get<WeightsResponse>(`${this.baseUrl}/api/weights`);
  }

  getRecalibrationRuns(): Observable<RecalibrationRun[]> {
    return this.http.get<RecalibrationRun[]>(`${this.baseUrl}/api/recalibration-runs`);
  }

  recalibrateNow(): Observable<{ run: RecalibrationRun; promotedWeights: StrategyWeights | null }> {
    return this.http.post<{ run: RecalibrationRun; promotedWeights: StrategyWeights | null }>(
      `${this.baseUrl}/api/recalibrate`,
      {}
    );
  }

  getWatchlist(): Observable<WatchlistEntry[]> {
    return this.http.get<WatchlistEntry[]>(`${this.baseUrl}/api/watchlist`);
  }

  addWatchlistEntry(entry: WatchlistEntry): Observable<WatchlistEntry[]> {
    return this.http.post<WatchlistEntry[]>(`${this.baseUrl}/api/watchlist`, entry);
  }

  removeWatchlistEntry(symbol: string): Observable<WatchlistEntry[]> {
    return this.http.delete<WatchlistEntry[]>(`${this.baseUrl}/api/watchlist/${encodeURIComponent(symbol)}`);
  }

  getCandles(symbol: string, interval: ChartInterval, range: ChartRange): Observable<CandlesResponse> {
    return this.http.get<CandlesResponse>(`${this.baseUrl}/api/candles/${encodeURIComponent(symbol)}`, {
      params: { interval, range }
    });
  }

  getQuote(symbol: string): Observable<Quote> {
    return this.http.get<Quote>(`${this.baseUrl}/api/quote/${encodeURIComponent(symbol)}`);
  }

  /** Omit `symbol` (or pass '') to run every watchlist symbol pooled per strategy; pass one to narrow to just that symbol. */
  getStrategyBacktest(range: ComparisonRange, interval: ChartInterval, symbol?: string): Observable<StrategyBacktestResponse> {
    return this.http.get<StrategyBacktestResponse>(`${this.baseUrl}/api/strategy-backtest`, {
      params: symbol ? { range, interval, symbol } : { range, interval }
    });
  }

  getStrategyIndicators(symbol: string, strategyId: string, interval: ChartInterval, range: ChartRange): Observable<StrategyIndicatorsResponse> {
    return this.http.get<StrategyIndicatorsResponse>(`${this.baseUrl}/api/strategy-indicators/${encodeURIComponent(symbol)}`, {
      params: { strategyId, interval, range }
    });
  }

  getStrategies(): Observable<StrategiesResponse> {
    return this.http.get<StrategiesResponse>(`${this.baseUrl}/api/strategies`);
  }

  setActiveStrategy(id: string): Observable<{ active: string }> {
    return this.http.post<{ active: string }>(`${this.baseUrl}/api/strategy`, { id });
  }

  getStrategyDefinitions(): Observable<{ strategies: StrategyDefinition[] }> {
    return this.http.get<{ strategies: StrategyDefinition[] }>(`${this.baseUrl}/api/strategy-definitions`);
  }

  createStrategyDefinition(input: StrategyDefinitionInput): Observable<StrategyDefinition> {
    return this.http.post<StrategyDefinition>(`${this.baseUrl}/api/strategy-definitions`, input);
  }

  updateStrategyDefinition(id: string, input: StrategyDefinitionInput): Observable<StrategyDefinition> {
    return this.http.put<StrategyDefinition>(`${this.baseUrl}/api/strategy-definitions/${encodeURIComponent(id)}`, input);
  }

  deleteStrategyDefinition(id: string): Observable<{ deleted: string }> {
    return this.http.delete<{ deleted: string }>(`${this.baseUrl}/api/strategy-definitions/${encodeURIComponent(id)}`);
  }
}
