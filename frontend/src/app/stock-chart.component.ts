// Live candlestick chart with interval selection and manual line/rectangle
// drawing tools, built on lightweight-charts (TradingView's open-source
// charting library - not the same as their licensed charting_library, no
// account/approval needed). Trade markers and price data poll on their own
// timers rather than sharing AppComponent's refresh loop, since this
// component decides its own symbol/interval independent of the rest of the
// dashboard.
//
// Drawings are rendered on a plain <canvas> overlaid on the chart, not
// lightweight-charts' own primitives plugin API - see toPixel/timeToX for
// why. The overlay sits with pointer-events:none by default so the chart
// underneath keeps normal pan/zoom; it's flipped to pointer-events:auto only
// while the cursor is over a drawing (see handleCrosshairMove /
// setOverlayInteractive), so our own mouse handlers can take over
// select/drag/drop for just that shape without blocking chart interaction
// everywhere else.
import {
  Component,
  ElementRef,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild,
  AfterViewInit
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  LineSeries,
  ColorType,
  type CandlestickData,
  type IChartApi,
  type IChartApiBase,
  type IPrimitivePaneRenderer,
  type IPrimitivePaneView,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ISeriesPrimitive,
  type Logical,
  type LogicalRange,
  type MouseEventParams,
  type PrimitivePaneViewZOrder,
  type SeriesAttachedParameter,
  type SeriesMarker,
  type Time
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import {
  ApiService,
  WatchlistEntry,
  TradeLogEntry,
  ChartInterval,
  CHART_INTERVALS,
  ChartRange,
  CHART_RANGES,
  Quote,
  AssetType,
  pricePrecision,
  ChartSimOverlay
} from './api.service';

type DrawingKind = 'line' | 'rectangle';
type DrawingHandle = 'body' | 'p1' | 'p2';

interface Drawing {
  id: string;
  kind: DrawingKind;
  time1: number;
  price1: number;
  time2: number;
  price2: number;
}

interface DataPoint {
  time: number;
  price: number;
}

interface Hit {
  id: string;
  handle: DrawingHandle;
}

interface DragState {
  id: string;
  handle: DrawingHandle;
  startTime: number;
  startPrice: number;
  origP1: DataPoint;
  origP2: DataPoint;
}

interface OhlcTooltip {
  x: number;
  y: number;
  timeLabel: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface DayBand {
  x: number;
  width: number;
}

class DayBackgroundPaneRenderer implements IPrimitivePaneRenderer {
  constructor(
    private readonly bands: DayBand[],
    private readonly color: string
  ) {}

  draw(): void {}

  drawBackground(target: CanvasRenderingTarget2D): void {
    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context;
      ctx.fillStyle = this.color;
      for (const band of this.bands) {
        ctx.fillRect(
          Math.round(band.x * scope.horizontalPixelRatio),
          0,
          Math.max(1, Math.round(band.width * scope.horizontalPixelRatio)),
          scope.bitmapSize.height
        );
      }
    });
  }
}

class DayBackgroundPaneView implements IPrimitivePaneView {
  private bands: DayBand[] = [];

  constructor(
    private readonly source: DayBackgroundPrimitive,
    private readonly color: string
  ) {}

  update(): void {
    this.bands = this.source.computeBands();
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'bottom';
  }

  renderer(): IPrimitivePaneRenderer {
    return new DayBackgroundPaneRenderer(this.bands, this.color);
  }
}

/**
 * Shades every other calendar day behind the candles (attached as a
 * bottom-zOrder series primitive, so it paints behind the candlestick
 * series) so adjacent trading days are easy to tell apart at a glance -
 * the vertical gridlines alone don't make day boundaries obvious once
 * you're looking at hundreds of intraday bars. The first day of whatever
 * range is loaded is left unpainted (the card's own background shows
 * through); every other day after that alternates in a subtle fill.
 */
class DayBackgroundPrimitive implements ISeriesPrimitive<Time> {
  private chart?: IChartApiBase<Time>;
  private requestUpdate: (() => void) | null = null;
  private times: number[] = [];
  private readonly view: DayBackgroundPaneView;

  constructor(color: string) {
    this.view = new DayBackgroundPaneView(this, color);
  }

  attached({ chart, requestUpdate }: SeriesAttachedParameter<Time>): void {
    this.chart = chart;
    this.requestUpdate = requestUpdate;
  }

  detached(): void {
    this.chart = undefined;
    this.requestUpdate = null;
  }

  /** `times` must be ascending UTC-seconds bar times, matching the series' current data exactly. */
  setData(times: number[]): void {
    this.times = times;
    this.requestUpdate?.();
  }

  updateAllViews(): void {
    this.view.update();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  computeBands(): DayBand[] {
    if (!this.chart || !this.times.length) return [];
    const timeScale = this.chart.timeScale();
    const halfBar = timeScale.options().barSpacing / 2;
    const bands: DayBand[] = [];
    let dayKey = '';
    let dayIndex = -1;
    let bandStartX = 0;
    let lastX = 0;

    for (const time of this.times) {
      const x = timeScale.timeToCoordinate(time as Time);
      if (x === null) continue;
      const key = new Date(time * 1000).toISOString().slice(0, 10);
      if (key !== dayKey) {
        if (dayIndex % 2 === 1) bands.push({ x: bandStartX, width: lastX + halfBar - bandStartX });
        dayKey = key;
        dayIndex++;
        bandStartX = x - halfBar;
      }
      lastX = x;
    }
    if (dayIndex % 2 === 1) bands.push({ x: bandStartX, width: lastX + halfBar - bandStartX });
    return bands;
  }
}

const CANDLE_POLL_MS = 15_000; // full history resync - catches new bars rolling over
const LIVE_TICK_MS = 1_000; // fast quote ticks - updates the current forming bar in place
const HANDLE_HIT_RADIUS = 8;
const LINE_HIT_TOLERANCE = 6;
// A bar is a swing high/low if its high/low is strictly more extreme than
// this many bars on both sides - the standard "fractal" definition.
const SWING_LOOKBACK = 2;
// Right after fitContent() the visible logical range's `from` sits within a
// hair of 0 even when the whole dataset fits snugly in the viewport - that's
// not the user asking for more history, so the threshold has to be safely
// negative (i.e. the visible window has to reach past the first loaded bar
// by this many bars) before treating it as a real pan/zoom past the edge.
const HISTORY_EXPAND_LOGICAL_THRESHOLD = -5;
const SELECTED_SYMBOL_STORAGE_KEY = 'chartSelectedSymbol';

@Component({
  selector: 'app-stock-chart',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './stock-chart.component.html',
  styleUrl: './stock-chart.component.css'
})
export class StockChartComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() watchlist: WatchlistEntry[] = [];
  @Input() trades: TradeLogEntry[] = [];
  @Input() simOverlay: ChartSimOverlay | null = null;

  @ViewChild('chartContainer', { static: true }) containerRef!: ElementRef<HTMLDivElement>;
  @ViewChild('drawCanvas', { static: true }) canvasRef!: ElementRef<HTMLCanvasElement>;

  readonly intervals = CHART_INTERVALS;
  readonly ranges = CHART_RANGES;
  selectedSymbol = '';
  selectedInterval: ChartInterval = '15m';
  selectedRange: ChartRange = '1D';
  tool: 'cursor' | DrawingKind = 'cursor';
  selectedDrawingId: string | null = null;
  demoData = false;
  loading = false;
  errorMessage = '';
  livePrice: number | null = null;
  livePriceUp: boolean | null = null;
  showSwings = false;
  hoverTooltip: OhlcTooltip | null = null;
  currency = 'USD';
  currentAssetType: AssetType = 'Stock';

  private chart?: IChartApi;
  private series?: ISeriesApi<'Candlestick'>;
  private dayBackground?: DayBackgroundPrimitive;
  private markersApi?: ISeriesMarkersPluginApi<Time>;
  private swingMarkersApi?: ISeriesMarkersPluginApi<Time>;
  private simMarkersApi?: ISeriesMarkersPluginApi<Time>;
  // What a simulated strategy's decisions were based on (e.g. pdh()/pdl()
  // lines for a box breakout) - recreated from scratch on every update
  // rather than diffed, since the whole set changes together with the overlay.
  private simIndicatorSeries: ISeriesApi<'Line'>[] = [];
  // Drives the small color-coded legend in the template - kept in sync
  // alongside simIndicatorSeries by updateSimulatedIndicators().
  simIndicatorLegend: { name: string; color: string }[] = [];
  private allCandles: CandlestickData<Time>[] = [];
  private drawings: Drawing[] = [];
  private pendingPoint: DataPoint | null = null;
  private pendingPreview: DataPoint | null = null;
  private hoveredHit: Hit | null = null;
  private dragState: DragState | null = null;
  private resizeObserver?: ResizeObserver;
  private candlePollHandle?: ReturnType<typeof setInterval>;
  private liveTickHandle?: ReturnType<typeof setInterval>;
  private lastBar: CandlestickData<Time> | null = null;
  private viewReady = false;

  constructor(private api: ApiService) {}

  ngAfterViewInit(): void {
    this.viewReady = true;
    this.initChart();
    this.pickDefaultSymbolIfNeeded();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['watchlist'] && this.viewReady) this.pickDefaultSymbolIfNeeded();
    if (changes['trades'] && this.chart) this.updateMarkers();
    if (changes['simOverlay'] && this.viewReady) this.applySimOverlay();
  }

  ngOnDestroy(): void {
    if (this.candlePollHandle) clearInterval(this.candlePollHandle);
    if (this.liveTickHandle) clearInterval(this.liveTickHandle);
    this.resizeObserver?.disconnect();
    this.chart?.remove();
  }

  @HostListener('window:keydown', ['$event'])
  onKeyDown(e: KeyboardEvent): void {
    if (!this.selectedDrawingId || (e.key !== 'Delete' && e.key !== 'Backspace')) return;
    const target = e.target as HTMLElement | null;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return; // don't hijack form fields elsewhere on the page
    e.preventDefault();
    this.deleteSelected();
  }

  private pickDefaultSymbolIfNeeded(): void {
    if (this.selectedSymbol || !this.watchlist.length) return;
    const remembered = localStorage.getItem(SELECTED_SYMBOL_STORAGE_KEY);
    const stillOnWatchlist = remembered && this.watchlist.some((w) => w.symbol === remembered);
    this.selectedSymbol = stillOnWatchlist ? remembered : this.watchlist[0].symbol;
    this.onSymbolChange();
  }

  onSymbolChange(): void {
    localStorage.setItem(SELECTED_SYMBOL_STORAGE_KEY, this.selectedSymbol);
    this.tool = 'cursor';
    this.pendingPoint = null;
    this.pendingPreview = null;
    this.selectedDrawingId = null;
    this.hoveredHit = null;
    this.dragState = null;
    this.setOverlayInteractive(false);
    this.livePrice = null;
    this.livePriceUp = null;
    this.hoverTooltip = null;
    this.currentAssetType = this.watchlist.find((w) => w.symbol === this.selectedSymbol)?.assetType ?? 'Stock';
    this.loadDrawings();
    this.loadCandles();
    this.restartCandlePolling();
    this.restartLiveTicking();
  }

  onIntervalChange(): void {
    this.loadCandles();
  }

  onRangeChange(): void {
    this.loadCandles();
  }

  setTool(tool: 'cursor' | DrawingKind): void {
    this.tool = tool;
    this.pendingPoint = null;
    this.pendingPreview = null;
    this.selectedDrawingId = null;
    this.hoveredHit = null;
    this.setOverlayInteractive(false);
    this.redrawOverlay();
  }

  clearDrawings(): void {
    this.drawings = [];
    this.selectedDrawingId = null;
    this.hoveredHit = null;
    this.saveDrawings();
    this.redrawOverlay();
  }

  toggleSwings(): void {
    this.showSwings = !this.showSwings;
    this.updateSwingMarkers();
  }

  /**
   * Switches the chart to whatever symbol/interval/range a simulated
   * backtest was run against (so the markers land on the right candles) and
   * (re)plots that strategy's simulated trades. If only the overlay's
   * selected strategy changed but the symbol/interval/range already match
   * what's loaded, just redraws the markers instead of a needless refetch.
   */
  private applySimOverlay(): void {
    if (!this.simOverlay) {
      this.updateSimulatedMarkers();
      this.updateSimulatedIndicators();
      return;
    }
    const { symbol, interval, range } = this.simOverlay;
    const symbolChanged = symbol !== this.selectedSymbol;
    const paramsChanged = interval !== this.selectedInterval || range !== this.selectedRange;
    this.selectedSymbol = symbol;
    this.selectedInterval = interval;
    this.selectedRange = range;
    if (symbolChanged) {
      this.onSymbolChange(); // full reset + candle reload, which also (re)plots sim markers once loaded
    } else if (paramsChanged) {
      this.loadCandles();
    } else {
      this.updateSimulatedMarkers();
      this.updateSimulatedIndicators();
    }
  }

  /** Angular `number` pipe format string for the current symbol: 5 decimals for FX, 2-6 for stocks. */
  get displayPrecision(): string {
    return pricePrecision(this.currentAssetType);
  }

  get tooltipStyle(): Record<string, string> {
    if (!this.hoverTooltip) return {};
    const containerWidth = this.containerRef?.nativeElement.clientWidth ?? 0;
    const flip = this.hoverTooltip.x > containerWidth - 170;
    return {
      left: flip ? `${this.hoverTooltip.x - 162}px` : `${this.hoverTooltip.x + 14}px`,
      top: `${this.hoverTooltip.y + 14}px`
    };
  }

  deleteSelected(): void {
    if (!this.selectedDrawingId) return;
    this.drawings = this.drawings.filter((d) => d.id !== this.selectedDrawingId);
    this.selectedDrawingId = null;
    this.hoveredHit = null;
    this.setOverlayInteractive(false);
    this.saveDrawings();
    this.redrawOverlay();
  }

  private initChart(): void {
    const container = this.containerRef.nativeElement;
    this.chart = createChart(container, {
      autoSize: true,
      // attributionLogo:false is explicitly supported for this - see the
      // README for the equivalent credit this keeps in the codebase instead.
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#8b949e', attributionLogo: false },
      grid: { vertLines: { color: '#21262d' }, horzLines: { color: '#21262d' } },
      timeScale: { timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: '#2d333b' }
    });
    (window as any).__dbg = this; // TEMP DEBUG - remove after verification

    this.series = this.chart.addSeries(CandlestickSeries, {
      upColor: '#26a69a',
      downColor: '#ef5350',
      borderVisible: false,
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350'
    });

    this.dayBackground = new DayBackgroundPrimitive('rgba(255, 255, 255, 0.04)');
    this.series.attachPrimitive(this.dayBackground);

    // autoScale defaults to true, which expands the price scale's
    // auto-range to keep every marker fully in view - so toggling swing
    // markers or a sim overlay on/off changes that range and the candles
    // visibly jump as the price axis rescales. Markers are just annotations
    // here, not something that should ever move the price axis.
    const markerOptions = { autoScale: false };
    this.markersApi = createSeriesMarkers<Time>(this.series, [], markerOptions);
    this.swingMarkersApi = createSeriesMarkers<Time>(this.series, [], markerOptions);
    this.simMarkersApi = createSeriesMarkers<Time>(this.series, [], markerOptions);

    this.chart.subscribeClick((param) => this.handleClick(param));
    this.chart.subscribeCrosshairMove((param) => this.handleCrosshairMove(param));
    this.chart.timeScale().subscribeVisibleTimeRangeChange(() => this.redrawOverlay());
    this.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => this.maybeExpandHistory(range));

    this.resizeObserver = new ResizeObserver(() => {
      this.resizeCanvas();
      this.redrawOverlay();
    });
    this.resizeObserver.observe(container);
    this.resizeCanvas();
  }

  private resizeCanvas(): void {
    const canvas = this.canvasRef.nativeElement;
    const rect = this.containerRef.nativeElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, rect.width * dpr);
    canvas.height = Math.max(1, rect.height * dpr);
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
    canvas.getContext('2d')?.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private restartCandlePolling(): void {
    if (this.candlePollHandle) clearInterval(this.candlePollHandle);
    // Background resync, not a user-initiated range change - keep whatever
    // the user is currently looking at instead of snapping back to fitContent.
    this.candlePollHandle = setInterval(() => this.loadCandles({ preserveVisibleRange: true }), CANDLE_POLL_MS);
  }

  /**
   * Auto-escalates `selectedRange` to the next-wider option (following
   * CHART_RANGES' ascending order) when the user pans/zooms out close to the
   * left edge of the currently loaded history, so zooming out reveals more
   * candles instead of blank space. Reloads with the same visible time
   * window preserved rather than resetting the zoom.
   *
   * This can fire while a sim overlay is showing (e.g. a narrow overlay
   * range like "1D" often doesn't fill the viewport on its own) and widen
   * the loaded candles past what the overlay's markers/indicator lines were
   * computed over - that's fine, see simOverlayStale()'s comment for why
   * the overlay stays correctly positioned rather than needing to clear.
   */
  private maybeExpandHistory(logicalRange: LogicalRange | null): void {
    if (!logicalRange || this.loading || logicalRange.from >= HISTORY_EXPAND_LOGICAL_THRESHOLD) return;
    const currentIndex = this.ranges.indexOf(this.selectedRange);
    if (currentIndex === -1 || currentIndex === this.ranges.length - 1) return; // already at the widest range
    this.selectedRange = this.ranges[currentIndex + 1];
    this.loadCandles({ preserveVisibleRange: true });
  }

  private restartLiveTicking(): void {
    if (this.liveTickHandle) clearInterval(this.liveTickHandle);
    this.liveTickHandle = setInterval(() => this.pollLiveQuote(), LIVE_TICK_MS);
    this.pollLiveQuote();
  }

  private loadCandles(opts: { preserveVisibleRange?: boolean } = {}): void {
    if (!this.selectedSymbol || !this.series || !this.chart) return;
    // Captured up front so a wider re-fetch (poll resync or history
    // auto-expand) can restore exactly what the user was looking at,
    // instead of the view jumping back to fitContent underneath them.
    const savedVisibleRange = opts.preserveVisibleRange ? this.chart.timeScale().getVisibleRange() : null;
    this.loading = true;
    this.errorMessage = '';
    this.api.getCandles(this.selectedSymbol, this.selectedInterval, this.selectedRange).subscribe({
      next: (res) => {
        this.loading = false;
        this.demoData = res.demo;
        this.currency = res.currency;
        this.currentAssetType = res.assetType;
        const data: CandlestickData<Time>[] = res.candles.map((c) => ({
          time: Math.floor(new Date(c.time).getTime() / 1000) as Time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close
        }));
        this.series!.setData(data);
        this.dayBackground?.setData(data.map((d) => d.time as number));
        this.allCandles = data;
        this.lastBar = data.length ? data[data.length - 1] : null;
        if (savedVisibleRange) {
          this.chart!.timeScale().setVisibleRange(savedVisibleRange);
        } else {
          this.chart!.timeScale().fitContent();
        }
        this.updateMarkers();
        this.updateSwingMarkers();
        this.updateSimulatedMarkers();
        this.updateSimulatedIndicators();
        this.redrawOverlay();
      },
      error: (e) => {
        this.loading = false;
        this.errorMessage = e.error?.error ?? e.message;
      }
    });
  }

  /**
   * Fast quote poll: updates the current forming bar's high/low/close in
   * place (via series.update, not a full re-fetch+re-render) so the chart
   * ticks continuously between the slower candle-history resyncs above,
   * matching how a real live-trading chart feels. Errors are swallowed
   * here rather than surfaced - the slower candle poll already reports
   * persistent connectivity problems, and flashing an error every second
   * for a transient quote hiccup would be worse than just skipping a tick.
   */
  private pollLiveQuote(): void {
    if (!this.selectedSymbol) return;
    this.api.getQuote(this.selectedSymbol).subscribe({
      next: (q) => this.applyLiveTick(q),
      error: () => {}
    });
  }

  private applyLiveTick(q: Quote): void {
    this.livePriceUp = this.livePrice === null ? null : q.price > this.livePrice;
    this.livePrice = q.price;
    this.currency = q.currency;
    this.currentAssetType = q.assetType;
    if (!this.series || !this.lastBar) return;
    const updated: CandlestickData<Time> = {
      time: this.lastBar.time,
      open: this.lastBar.open,
      high: Math.max(this.lastBar.high, q.price),
      low: Math.min(this.lastBar.low, q.price),
      close: q.price
    };
    this.series.update(updated);
    this.lastBar = updated;
    this.redrawOverlay();
  }

  private updateMarkers(): void {
    if (!this.markersApi || !this.selectedSymbol) return;
    const markers: SeriesMarker<Time>[] = this.trades
      .filter((t) => t.symbol === this.selectedSymbol)
      .map(
        (t): SeriesMarker<Time> => ({
          time: Math.floor(new Date(t.createdAt).getTime() / 1000) as Time,
          position: t.side === 'buy' ? 'belowBar' : 'aboveBar',
          color: t.side === 'buy' ? '#26a69a' : '#ef5350',
          shape: t.side === 'buy' ? 'arrowUp' : 'arrowDown',
          text: `${t.side.toUpperCase()} ${t.quantity}@${t.estimatedPrice.toFixed(2)}`
        })
      )
      .sort((a, b) => (a.time as number) - (b.time as number));
    this.markersApi.setMarkers(markers);
  }

  /**
   * A bar is a swing high if its high is strictly greater than the highs of
   * SWING_LOOKBACK bars on both sides (swing low: same idea with lows) -
   * the standard "fractal" definition. The still-forming last bar is
   * excluded entirely (its high/low is still changing) rather than just
   * left unconfirmed, so toggling this on never flags something that a
   * moment later turns out to have been wrong.
   */
  private computeSwingMarkers(): SeriesMarker<Time>[] {
    const candles = this.allCandles;
    const confirmedCount = candles.length - 1; // exclude the live/forming last bar
    const markers: SeriesMarker<Time>[] = [];

    for (let i = SWING_LOOKBACK; i < confirmedCount - SWING_LOOKBACK; i++) {
      const c = candles[i];
      let isHigh = true;
      let isLow = true;
      for (let k = 1; k <= SWING_LOOKBACK && (isHigh || isLow); k++) {
        if (candles[i - k].high >= c.high || candles[i + k].high >= c.high) isHigh = false;
        if (candles[i - k].low <= c.low || candles[i + k].low <= c.low) isLow = false;
      }
      if (isHigh) {
        markers.push({ time: c.time, position: 'aboveBar', color: '#f97316', shape: 'circle', text: 'H' });
      }
      if (isLow) {
        markers.push({ time: c.time, position: 'belowBar', color: '#a855f7', shape: 'circle', text: 'L' });
      }
    }
    return markers;
  }

  private updateSwingMarkers(): void {
    if (!this.swingMarkersApi) return;
    this.swingMarkersApi.setMarkers(this.showSwings ? this.computeSwingMarkers() : []);
  }

  /**
   * True once the overlay no longer applies to what's on screen - only a
   * symbol change actually invalidates it (showing one instrument's
   * simulated trades/indicators over a different instrument's candles
   * would be meaningless). An interval/range change alone (e.g. scrolling
   * far enough to trigger history auto-expand) does *not* clear it:
   * marketData.ts's synthetic candle generator is anchored to a fixed
   * point in time, so the same symbol/interval always agrees on a given
   * calendar bar's price regardless of how much history was requested -
   * the overlay's markers/indicator lines stay correctly positioned, they
   * just won't extend into whatever newly-revealed older history the
   * expanded range shows.
   */
  private simOverlayStale(): boolean {
    if (!this.simOverlay) return true;
    return this.simOverlay.symbol !== this.selectedSymbol;
  }

  /**
   * Plots a strategy comparison's simulated entries/exits, distinct in
   * shape and color from real trade fills (updateMarkers, above) so it's
   * obvious these never actually executed. Cleared once simOverlayStale()
   * so stale markers never get shown against the wrong candles.
   */
  private updateSimulatedMarkers(): void {
    if (!this.simMarkersApi) return;
    if (this.simOverlayStale()) {
      this.simMarkersApi.setMarkers([]);
      return;
    }
    const overlay = this.simOverlay!;
    const toTime = (iso: string): Time => Math.floor(new Date(iso).getTime() / 1000) as Time;
    const markers: SeriesMarker<Time>[] = [];
    for (const t of overlay.result.trades) {
      markers.push({
        time: toTime(t.entryTime),
        position: 'belowBar',
        color: '#60a5fa',
        shape: 'circle',
        text: 'SIM BUY'
      });
      markers.push({
        time: toTime(t.exitTime),
        position: 'aboveBar',
        color: t.pnlPct >= 0 ? '#26a69a' : '#ef5350',
        shape: 'circle',
        text: `SIM SELL ${t.pnlPct >= 0 ? '+' : ''}${(t.pnlPct * 100).toFixed(1)}%`
      });
    }
    if (overlay.result.openPosition) {
      markers.push({
        time: toTime(overlay.result.openPosition.entryTime),
        position: 'belowBar',
        color: '#60a5fa',
        shape: 'circle',
        text: 'SIM BUY (open)'
      });
    }
    markers.sort((a, b) => (a.time as number) - (b.time as number));
    this.simMarkersApi.setMarkers(markers);
  }

  // Cycled across every plotted indicator line, overlay and oscillator
  // alike, so lines stay visually distinct regardless of how many a
  // strategy references.
  private static readonly INDICATOR_COLORS = ['#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#38bdf8', '#fb923c'];

  /**
   * Plots what a simulated strategy's decisions are actually based on -
   * every indicator function its entry/exit expressions reference (e.g.
   * pdh()/pdl() for a box breakout), not just the resulting buy/sell
   * markers. Price-scale indicators (sma, pdh/pdl, bollinger bands, ...) go
   * directly on the candlestick pane; oscillators (RSI, MACD) get their own
   * pane below it since their scale has nothing to do with price. Recreated
   * from scratch each call - simplest way to keep it in sync with whatever
   * the current overlay is, and this only runs on overlay/candle changes,
   * not per-frame.
   */
  private updateSimulatedIndicators(): void {
    if (!this.chart) return;
    for (const s of this.simIndicatorSeries) this.chart.removeSeries(s);
    this.simIndicatorSeries = [];
    this.simIndicatorLegend = [];

    if (this.simOverlayStale()) return;

    this.simOverlay!.indicatorSeries.forEach((series, i) => {
      const color = StockChartComponent.INDICATOR_COLORS[i % StockChartComponent.INDICATOR_COLORS.length];
      const paneIndex = series.kind === 'oscillator' ? 1 : 0;
      const line = this.chart!.addSeries(
        LineSeries,
        { color, lineWidth: 1, title: series.name, priceLineVisible: false, lastValueVisible: false },
        paneIndex
      );
      line.setData(series.points.map((p) => ({ time: p.time as Time, value: p.value })));
      this.simIndicatorSeries.push(line);
      this.simIndicatorLegend.push({ name: series.name, color });
    });
  }

  // --- Drawing placement (tool = line/rectangle) ---

  private handleClick(param: MouseEventParams<Time>): void {
    const tool = this.tool;
    if (tool === 'cursor') {
      // Clicks on an existing drawing are captured directly by the overlay
      // canvas (see onCanvasMouseDown) while pointer-events is toggled on
      // for it - so a click that reaches the chart itself here always means
      // "empty area". Use it to deselect.
      if (this.selectedDrawingId) {
        this.selectedDrawingId = null;
        this.redrawOverlay();
      }
      return;
    }
    if (!param.point || param.time === undefined || !this.series) return;
    const price = this.series.coordinateToPrice(param.point.y);
    if (price === null) return;
    const time = param.time as number;

    if (!this.pendingPoint) {
      this.pendingPoint = { time, price };
      this.pendingPreview = { time, price };
    } else {
      this.drawings.push({
        id: crypto.randomUUID(),
        kind: tool,
        time1: this.pendingPoint.time,
        price1: this.pendingPoint.price,
        time2: time,
        price2: price
      });
      this.pendingPoint = null;
      this.pendingPreview = null;
      this.tool = 'cursor'; // single-shot: back to cursor once a shape is placed
      this.saveDrawings();
    }
    this.redrawOverlay();
  }

  private handleCrosshairMove(param: MouseEventParams<Time>): void {
    this.updateOhlcTooltip(param);

    if (this.tool === 'cursor') {
      // Only fires while the overlay is pointer-events:none, i.e. while NOT
      // already hovering a shape (see setOverlayInteractive) - so this is
      // purely "did the cursor just enter a shape's hit area".
      if (!param.point) return;
      const hit = this.hitTest(param.point.x, param.point.y);
      if (hit) this.enterHover(hit);
      return;
    }
    if (!this.pendingPoint || !param.point || param.time === undefined || !this.series) return;
    const price = this.series.coordinateToPrice(param.point.y);
    if (price === null) return;
    this.pendingPreview = { time: param.time as number, price };
    this.redrawOverlay();
  }

  /** Shows the OHLC popover for whichever candle is under the crosshair. */
  private updateOhlcTooltip(param: MouseEventParams<Time>): void {
    if (!this.series || !param.point) {
      this.hoverTooltip = null;
      return;
    }
    const bar = param.seriesData.get(this.series) as Partial<CandlestickData<Time>> | undefined;
    if (!bar || bar.open === undefined || bar.high === undefined || bar.low === undefined || bar.close === undefined) {
      this.hoverTooltip = null;
      return;
    }
    const timeLabel = new Date((param.time as number) * 1000).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    this.hoverTooltip = {
      x: param.point.x,
      y: param.point.y,
      timeLabel,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close
    };
  }

  // --- Select / drag / drop on the overlay canvas itself ---
  // These template-bound handlers only ever fire while pointer-events is
  // 'auto' on the canvas, which is only while hovering (or dragging) a
  // drawing - see setOverlayInteractive.

  onCanvasMouseMove(e: MouseEvent): void {
    const { x, y } = this.canvasPoint(e);
    if (this.dragState) {
      this.updateDrag(x, y);
      return;
    }
    const hit = this.hitTest(x, y);
    if (hit) {
      this.enterHover(hit);
    } else {
      this.exitHover();
    }
  }

  onCanvasMouseDown(e: MouseEvent): void {
    if (!this.hoveredHit) return;
    const { x, y } = this.canvasPoint(e);
    const drawing = this.drawings.find((d) => d.id === this.hoveredHit!.id);
    if (!drawing) return;
    const mouseTime = this.xToTime(x);
    const mousePrice = this.series?.coordinateToPrice(y) ?? null;
    if (mouseTime === null || mousePrice === null) return;

    this.selectedDrawingId = drawing.id;
    this.dragState = {
      id: drawing.id,
      handle: this.hoveredHit.handle,
      startTime: mouseTime,
      startPrice: mousePrice,
      origP1: { time: drawing.time1, price: drawing.price1 },
      origP2: { time: drawing.time2, price: drawing.price2 }
    };
    this.redrawOverlay();
  }

  onCanvasMouseUp(): void {
    if (!this.dragState) return;
    this.dragState = null;
    this.saveDrawings();
  }

  onCanvasMouseLeave(): void {
    if (this.dragState) return; // keep dragging even if the mouse briefly leaves the canvas bounds
    this.exitHover();
  }

  private enterHover(hit: Hit): void {
    this.hoveredHit = hit;
    this.hoverTooltip = null;
    this.setOverlayInteractive(true);
    const drawing = this.drawings.find((d) => d.id === hit.id);
    this.canvasRef.nativeElement.style.cursor =
      hit.handle === 'body' ? 'move' : drawing?.kind === 'line' ? 'crosshair' : 'nwse-resize';
  }

  private exitHover(): void {
    this.hoveredHit = null;
    this.setOverlayInteractive(false);
  }

  private setOverlayInteractive(interactive: boolean): void {
    const canvas = this.canvasRef?.nativeElement;
    if (!canvas) return;
    canvas.style.pointerEvents = interactive ? 'auto' : 'none';
    if (!interactive) canvas.style.cursor = 'default';
  }

  private updateDrag(px: number, py: number): void {
    if (!this.dragState || !this.series) return;
    const mouseTime = this.xToTime(px);
    const mousePrice = this.series.coordinateToPrice(py);
    if (mouseTime === null || mousePrice === null) return;
    const drawing = this.drawings.find((d) => d.id === this.dragState!.id);
    if (!drawing) return;
    const { handle, startTime, startPrice, origP1, origP2 } = this.dragState;

    if (handle === 'p1') {
      drawing.time1 = mouseTime;
      drawing.price1 = mousePrice;
    } else if (handle === 'p2') {
      drawing.time2 = mouseTime;
      drawing.price2 = mousePrice;
    } else {
      const dt = mouseTime - startTime;
      const dp = mousePrice - startPrice;
      drawing.time1 = origP1.time + dt;
      drawing.price1 = origP1.price + dp;
      drawing.time2 = origP2.time + dt;
      drawing.price2 = origP2.price + dp;
    }
    this.redrawOverlay();
  }

  private canvasPoint(e: MouseEvent): { x: number; y: number } {
    const rect = this.canvasRef.nativeElement.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  /**
   * Selected shape's handles are checked first (so they can be grabbed even
   * where they overlap another shape's body), then every drawing's body,
   * most-recently-drawn first.
   */
  private hitTest(px: number, py: number): Hit | null {
    if (this.selectedDrawingId) {
      const d = this.drawings.find((x) => x.id === this.selectedDrawingId);
      if (d) {
        const p1 = this.toPixel({ time: d.time1, price: d.price1 });
        const p2 = this.toPixel({ time: d.time2, price: d.price2 });
        if (p1 && Math.hypot(px - p1.x, py - p1.y) <= HANDLE_HIT_RADIUS) return { id: d.id, handle: 'p1' };
        if (p2 && Math.hypot(px - p2.x, py - p2.y) <= HANDLE_HIT_RADIUS) return { id: d.id, handle: 'p2' };
      }
    }

    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const d = this.drawings[i];
      const p1 = this.toPixel({ time: d.time1, price: d.price1 });
      const p2 = this.toPixel({ time: d.time2, price: d.price2 });
      if (!p1 || !p2) continue;
      if (d.kind === 'rectangle') {
        const minX = Math.min(p1.x, p2.x);
        const maxX = Math.max(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const maxY = Math.max(p1.y, p2.y);
        if (px >= minX && px <= maxX && py >= minY && py <= maxY) return { id: d.id, handle: 'body' };
      } else if (this.distanceToSegment(px, py, p1.x, p1.y, p2.x, p2.y) <= LINE_HIT_TOLERANCE) {
        return { id: d.id, handle: 'body' };
      }
    }
    return null;
  }

  private distanceToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  private redrawOverlay(): void {
    const canvas = this.canvasRef?.nativeElement;
    if (!canvas || !this.chart || !this.series) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = this.containerRef.nativeElement.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);

    for (const d of this.drawings) {
      const p1 = this.toPixel({ time: d.time1, price: d.price1 });
      const p2 = this.toPixel({ time: d.time2, price: d.price2 });
      if (p1 && p2) this.paintShape(ctx, d.kind, p1, p2, false, d.id === this.selectedDrawingId);
    }

    const tool = this.tool;
    if (this.pendingPoint && this.pendingPreview && tool !== 'cursor') {
      const p1 = this.toPixel(this.pendingPoint);
      const p2 = this.toPixel(this.pendingPreview);
      if (p1 && p2) this.paintShape(ctx, tool, p1, p2, true, false);
    }
  }

  private toPixel(p: DataPoint): { x: number; y: number } | null {
    const x = this.timeToX(p.time);
    const y = this.series!.priceToCoordinate(p.price);
    if (x === null || y === null) return null;
    return { x, y };
  }

  /**
   * A drawing's stored time won't necessarily match an exact bar after the
   * interval/range changes or demo data regenerates (timeToCoordinate
   * returns null unless it's an exact hit) - fall back to the nearest bar's
   * logical index so drawings stay visible (snapped to the closest
   * available bar) instead of silently disappearing while still stored.
   */
  private timeToX(time: number): number | null {
    const timeScale = this.chart!.timeScale();
    const exact = timeScale.timeToCoordinate(time as Time);
    if (exact !== null) return exact;
    const nearestIndex = timeScale.timeToIndex(time as Time, true);
    if (nearestIndex === null) return null;
    return timeScale.logicalToCoordinate(nearestIndex as unknown as Logical);
  }

  private xToTime(x: number): number | null {
    const t = this.chart?.timeScale().coordinateToTime(x);
    return t === null || t === undefined ? null : (t as unknown as number);
  }

  private paintShape(
    ctx: CanvasRenderingContext2D,
    kind: DrawingKind,
    p1: { x: number; y: number },
    p2: { x: number; y: number },
    preview: boolean,
    selected: boolean
  ): void {
    ctx.save();
    ctx.lineWidth = selected ? 2 : 1.5;
    ctx.strokeStyle = selected ? '#f59e0b' : preview ? 'rgba(96,165,250,0.7)' : '#60a5fa';
    if (kind === 'line') {
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    } else {
      const x = Math.min(p1.x, p2.x);
      const y = Math.min(p1.y, p2.y);
      const w = Math.abs(p2.x - p1.x);
      const h = Math.abs(p2.y - p1.y);
      ctx.fillStyle = selected ? 'rgba(245,158,11,0.15)' : preview ? 'rgba(96,165,250,0.08)' : 'rgba(96,165,250,0.15)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
    }
    if (selected) {
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(p1.x - 4, p1.y - 4, 8, 8);
      ctx.fillRect(p2.x - 4, p2.y - 4, 8, 8);
    }
    ctx.restore();
  }

  private storageKey(): string {
    return `chartDrawings:${this.selectedSymbol}`;
  }

  private saveDrawings(): void {
    if (!this.selectedSymbol) return;
    localStorage.setItem(this.storageKey(), JSON.stringify(this.drawings));
  }

  private loadDrawings(): void {
    const raw = this.selectedSymbol ? localStorage.getItem(this.storageKey()) : null;
    try {
      this.drawings = raw ? (JSON.parse(raw) as Drawing[]) : [];
    } catch {
      this.drawings = [];
    }
  }
}
