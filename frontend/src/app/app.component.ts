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
  PatternStrategyOption,
  AssetType,
  pricePrecision,
  ChartInterval,
  CHART_INTERVALS,
  StrategyBacktestResponse,
  StrategyBacktestResult,
  ChartSimOverlay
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
  strategyOptions: PatternStrategyOption[] = [];
  activeStrategyId = '';
  loading = false;
  recalibrating = false;
  changingStrategy = false;
  errorMessage = '';

  readonly backtestIntervals = CHART_INTERVALS;
  backtestSymbol = '';
  backtestInterval: ChartInterval = '15m';
  backtestResponse: StrategyBacktestResponse | null = null;
  backtestLoading = false;
  backtestError = '';
  chartSimOverlay: ChartSimOverlay | null = null;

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
    this.api.getWatchlist().subscribe({
      next: (w) => {
        this.watchlist = w;
        if (!this.backtestSymbol && w.length) this.backtestSymbol = w[0].symbol;
      }
    });
    this.api.getStrategies().subscribe({
      next: (r) => {
        this.strategyOptions = r.options;
        if (!this.changingStrategy) this.activeStrategyId = r.active;
      }
    });
  }

  get activeStrategyDescription(): string {
    return this.strategyOptions.find((s) => s.id === this.activeStrategyId)?.description ?? '';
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
    if (!this.backtestSymbol) return;
    this.backtestLoading = true;
    this.backtestError = '';
    this.chartSimOverlay = null; // last run's results are gone once a new run starts
    this.api.getStrategyBacktest(this.backtestSymbol, this.backtestInterval).subscribe({
      next: (r) => {
        this.backtestLoading = false;
        this.backtestResponse = r;
      },
      error: (e) => {
        this.backtestLoading = false;
        this.backtestError = e.error?.error ?? e.message;
      }
    });
  }

  showOnChart(result: StrategyBacktestResult): void {
    if (!this.backtestResponse) return;
    this.chartSimOverlay = {
      symbol: this.backtestResponse.symbol,
      interval: this.backtestResponse.interval,
      range: this.backtestResponse.range,
      result
    };
  }

  clearChartOverlay(): void {
    this.chartSimOverlay = null;
  }

  toggleKillSwitch(): void {
    const next = !this.status?.killSwitchEngaged;
    this.api.setKillSwitch(next).subscribe(() => this.refreshAll());
  }
}
