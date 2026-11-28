import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ApiService,
  Status,
  TradeLogEntry,
  AccountSnapshot,
  StrategyWeights,
  RecalibrationRun,
  WatchlistEntry,
  AssetType,
  pricePrecision,
  ChartInterval,
  CHART_INTERVALS,
  StrategyBacktestResponse,
  AggregatedStrategyResult,
  ComparisonRange,
  COMPARISON_RANGE_OPTIONS,
  ChartSimOverlay,
  StrategyDefinition,
  StrategyDefinitionInput
} from './api.service';
import { StockChartComponent } from './stock-chart.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, StockChartComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit {
  status: Status | null = null;
  trades: TradeLogEntry[] = [];
  account: AccountSnapshot | null = null;
  weights: StrategyWeights | null = null;
  recalibrationRuns: RecalibrationRun[] = [];
  watchlist: WatchlistEntry[] = [];
  newTicker: WatchlistEntry = { symbol: '', exchange: '', displayName: '', assetType: 'Stock' };
  activeStrategyId = '';
  loading = false;
  recalibrating = false;
  changingStrategy = false;
  errorMessage = '';

  readonly backtestIntervals = CHART_INTERVALS;
  readonly comparisonRanges = COMPARISON_RANGE_OPTIONS;
  // '' = every watchlist symbol, pooled per strategy. A specific symbol
  // narrows the same run down to just that one.
  backtestSymbol = '';
  backtestRange: ComparisonRange = '1D';
  backtestInterval: ChartInterval = '15m';
  backtestResponse: StrategyBacktestResponse | null = null;
  backtestLoading = false;
  backtestError = '';
  chartSimOverlay: ChartSimOverlay | null = null;
  // Which symbol's simulated trades "Show on chart" plots for each strategy
  // row - defaults to the first symbol that actually traded, but the user
  // can switch it since a pooled run covers the whole watchlist.
  backtestChartSymbol: Record<string, string> = {};

  strategies: StrategyDefinition[] = [];
  strategyDefForm: StrategyDefinitionInput = { label: '', description: '', entryExpr: '', exitExpr: '' };
  editingStrategyDefId: string | null = null;
  strategyDefSaving = false;
  strategyDefError = '';

  constructor(private api: ApiService) {}

  ngOnInit(): void {
    this.refreshAll();
    // Light polling so the dashboard stays current if the backend's own
    // cron scheduler fires a cycle (or weekly recalibration) in the background.
    setInterval(() => this.refreshAll(), 30_000);
  }

  refreshAll(): void {
    this.api.getStatus().subscribe({
      next: (s) => (this.status = s),
      error: (e) => (this.errorMessage = `Could not reach backend at localhost:4000 - is it running? (${e.message})`)
    });
    this.api.getTrades().subscribe({ next: (t) => (this.trades = t) });
    this.api.getPositions().subscribe({ next: (a) => (this.account = a) });
    this.api.getWeights().subscribe({ next: (w) => (this.weights = w.current) });
    this.api.getRecalibrationRuns().subscribe({ next: (r) => (this.recalibrationRuns = r) });
    this.api.getWatchlist().subscribe({ next: (w) => (this.watchlist = w) });
    this.api.getStrategies().subscribe({
      next: (r) => {
        if (!this.changingStrategy) this.activeStrategyId = r.active;
      }
    });
    this.api.getStrategyDefinitions().subscribe({ next: (r) => (this.strategies = r.strategies) });
  }

  get activeStrategyDescription(): string {
    return this.strategies.find((s) => s.id === this.activeStrategyId)?.description ?? '';
  }

  /** Angular `number` pipe format string: 5 decimals for FX, 2-6 for everything else. */
  precisionFor(assetType: AssetType): string {
    return pricePrecision(assetType);
  }

  changeStrategy(): void {
    this.changingStrategy = true;
    this.api.setActiveStrategy(this.activeStrategyId).subscribe({
      next: () => {
        this.changingStrategy = false;
        this.refreshAll();
      },
      error: (e) => {
        this.changingStrategy = false;
        this.errorMessage = e.error?.error ?? e.message;
      }
    });
  }

  saveStrategyDefinition(): void {
    const input: StrategyDefinitionInput = {
      label: this.strategyDefForm.label.trim(),
      description: this.strategyDefForm.description.trim(),
      entryExpr: this.strategyDefForm.entryExpr.trim(),
      exitExpr: this.strategyDefForm.exitExpr.trim()
    };
    if (!input.label || !input.entryExpr || !input.exitExpr) return;
    this.strategyDefSaving = true;
    this.strategyDefError = '';
    const request = this.editingStrategyDefId
      ? this.api.updateStrategyDefinition(this.editingStrategyDefId, input)
      : this.api.createStrategyDefinition(input);
    request.subscribe({
      next: () => {
        this.strategyDefSaving = false;
        this.cancelEditStrategyDefinition();
        this.refreshAll();
      },
      error: (e) => {
        this.strategyDefSaving = false;
        this.strategyDefError = e.error?.error ?? e.message;
      }
    });
  }

  editStrategyDefinition(s: StrategyDefinition): void {
    this.editingStrategyDefId = s.id;
    this.strategyDefForm = { label: s.label, description: s.description, entryExpr: s.entryExpr, exitExpr: s.exitExpr };
    this.strategyDefError = '';
  }

  cancelEditStrategyDefinition(): void {
    this.editingStrategyDefId = null;
    this.strategyDefForm = { label: '', description: '', entryExpr: '', exitExpr: '' };
    this.strategyDefError = '';
  }

  deleteStrategyDefinition(s: StrategyDefinition): void {
    if (!confirm(`Delete "${s.label}"? This can't be undone.${s.id === this.activeStrategyId ? ' It is currently the active strategy - selection will fall back to the default.' : ''}`)) {
      return;
    }
    this.api.deleteStrategyDefinition(s.id).subscribe({
      next: () => {
        if (this.editingStrategyDefId === s.id) this.cancelEditStrategyDefinition();
        this.refreshAll();
      },
      error: (e) => (this.errorMessage = e.error?.error ?? e.message)
    });
  }

  addTicker(): void {
    const symbol = this.newTicker.symbol.trim();
    const exchange = this.newTicker.exchange.trim();
    if (!symbol || !exchange) return;
    this.api
      .addWatchlistEntry({
        symbol,
        exchange,
        displayName: this.newTicker.displayName.trim(),
        assetType: this.newTicker.assetType
      })
      .subscribe({
        next: (w) => {
          this.watchlist = w;
          this.newTicker = { symbol: '', exchange: '', displayName: '', assetType: 'Stock' };
        },
        error: (e) => (this.errorMessage = e.error?.error ?? e.message)
      });
  }

  removeTicker(symbol: string): void {
    this.api.removeWatchlistEntry(symbol).subscribe({
      next: (w) => (this.watchlist = w),
      error: (e) => (this.errorMessage = e.error?.error ?? e.message)
    });
  }

  runCycleNow(): void {
    this.loading = true;
    this.api.runCycle().subscribe({
      next: () => {
        this.loading = false;
        this.refreshAll();
      },
      error: (e) => {
        this.loading = false;
        this.errorMessage = e.message;
      }
    });
  }

  recalibrateNow(): void {
    this.recalibrating = true;
    this.api.recalibrateNow().subscribe({
      next: () => {
        this.recalibrating = false;
        this.refreshAll();
      },
      error: (e) => {
        this.recalibrating = false;
        this.errorMessage = e.message;
      }
    });
  }

  runStrategyBacktest(): void {
    this.backtestLoading = true;
    this.backtestError = '';
    this.chartSimOverlay = null; // last run's results are gone once a new run starts
    this.api.getStrategyBacktest(this.backtestRange, this.backtestInterval, this.backtestSymbol).subscribe({
      next: (r) => {
        this.backtestLoading = false;
        this.backtestResponse = r;
        this.backtestChartSymbol = {};
        for (const result of r.results) {
          const preferred = result.bySymbol.find((s) => s.trades.length || s.openPositionAtEnd) ?? result.bySymbol[0];
          if (preferred) this.backtestChartSymbol[result.strategyId] = preferred.symbol;
        }
      },
      error: (e) => {
        this.backtestLoading = false;
        this.backtestError = e.error?.error ?? e.message;
      }
    });
  }

  showOnChart(result: AggregatedStrategyResult): void {
    if (!this.backtestResponse) return;
    const symbol = this.backtestChartSymbol[result.strategyId];
    const bySymbol = result.bySymbol.find((s) => s.symbol === symbol);
    if (!bySymbol) return;
    const { interval, range } = this.backtestResponse;
    // What the strategy's decisions are actually based on (e.g. pdh()/pdl()
    // for a box breakout), not just the resulting markers - fetched
    // separately since it's per symbol/strategy, not part of the pooled
    // comparison response. Markers still show even if this fails.
    this.api.getStrategyIndicators(symbol, result.strategyId, interval, range).subscribe({
      next: (r) => (this.chartSimOverlay = { symbol, interval, range, result: bySymbol, indicatorSeries: r.series }),
      error: () => (this.chartSimOverlay = { symbol, interval, range, result: bySymbol, indicatorSeries: [] })
    });
  }

  clearChartOverlay(): void {
    this.chartSimOverlay = null;
  }

  toggleKillSwitch(): void {
    const next = !this.status?.killSwitchEngaged;
    this.api.setKillSwitch(next).subscribe(() => this.refreshAll());
  }
}
