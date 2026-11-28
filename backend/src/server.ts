import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { runTradingCycle } from './engine/tradingCycle.js';
import { startLocalScheduler } from './scheduler/localScheduler.js';
import { runRecalibration } from './strategy/recalibration.js';
import { defaultWeights } from './strategy/signalEngine.js';
import { getCandles, candleCountForRange, getLiveQuote, hasSaxoCredentials } from './data/marketData.js';
import { getRealAccountSnapshot } from './data/realAccount.js';
import { listStrategies, DEFAULT_STRATEGY_ID } from './strategy/strategyRegistry.js';
import { compileExpression, computeIndicatorArray, ExpressionError } from './strategy/expressionLanguage.js';
import { compareStrategies, aggregateStrategyResults } from './strategy/strategyComparison.js';
import { currencyForExchange } from './config/watchlist.js';
import * as store from './store/store.js';
import * as portfolio from './store/portfolio.js';
import * as saxo from './broker/saxoClient.js';
import { aiAnalysisAvailable } from './ai/newsAnalyzer.js';
import { CHART_INTERVALS, CHART_RANGES, type ChartInterval, type ChartRange, type PatternStrategyId } from './types.js';

// The paper ledger (cash/equity/realized P&L) isn't multi-currency aware -
// it's one pot of cash, always treated as USD by convention (STARTING_CASH
// in store/portfolio.ts was never given an explicit currency). Individual
// stock prices below get their own real currency via currencyForExchange.
const LEDGER_CURRENCY = 'USD';

/** Best-effort currency for a symbol not otherwise in hand - falls back to USD if it's since left the watchlist. */
function currencyForSymbol(symbol: string): string {
  const entry = store.listWatchlist().find((w) => w.symbol === symbol);
  return entry ? currencyForExchange(entry.exchange) : 'USD';
}

/** Best-effort asset type for a symbol not otherwise in hand - falls back to 'Stock' if it's since left the watchlist. */
function assetTypeForSymbol(symbol: string): string {
  return store.listWatchlist().find((w) => w.symbol === symbol)?.assetType ?? 'Stock';
}

const app = express();
app.use(cors());
app.use(express.json());

let lastCycleResult: Awaited<ReturnType<typeof runTradingCycle>> | null = null;

app.get('/api/status', (_req, res) => {
  res.json({
    mode: env.TRADING_MODE,
    saxoEnvironment: env.SAXO_ENVIRONMENT,
    aiConfigured: aiAnalysisAvailable(),
    killSwitchEngaged: store.isKillSwitchEngaged(),
    lastCycle: lastCycleResult
  });
});

app.post('/api/run-cycle', async (_req, res) => {
  try {
    lastCycleResult = await runTradingCycle();
    res.json(lastCycleResult);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/trades', (_req, res) => {
  const trades = store
    .listTrades(200)
    .map((t) => ({ ...t, currency: currencyForSymbol(t.symbol), assetType: assetTypeForSymbol(t.symbol) }));
  res.json(trades);
});

app.get('/api/signals', (_req, res) => {
  res.json(store.listRecentSignals(100));
});

app.get('/api/positions', async (_req, res) => {
  // When Saxo credentials are configured, show YOUR actual Saxo account -
  // not a value derived by this backend. This is read-only and entirely
  // separate from paper trading: trades in TRADING_MODE=paper still fill
  // against the local ledger below, unaffected by what's shown here.
  if (hasSaxoCredentials()) {
    try {
      res.json(await getRealAccountSnapshot());
      return;
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
      return;
    }
  }
  const snapshot = portfolio.getSnapshot({});
  res.json({
    ...snapshot,
    currency: LEDGER_CURRENCY,
    positions: snapshot.positions.map((p) => ({
      ...p,
      currency: currencyForSymbol(p.symbol),
      assetType: assetTypeForSymbol(p.symbol)
    }))
  });
});

app.get('/api/watchlist', (_req, res) => {
  res.json(store.listWatchlist().map((w) => ({ ...w, currency: currencyForExchange(w.exchange) })));
});

app.post('/api/watchlist', (req, res) => {
  const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
  const exchange = String(req.body?.exchange ?? '').trim().toUpperCase();
  const displayName = String(req.body?.displayName ?? '').trim() || symbol;
  const assetType = req.body?.assetType === 'FxSpot' ? 'FxSpot' : 'Stock';
  if (!symbol || !exchange) {
    res.status(400).json({ error: 'symbol and exchange are both required.' });
    return;
  }
  store.addWatchlistEntry({ symbol, exchange, displayName, assetType });
  res.status(201).json(store.listWatchlist().map((w) => ({ ...w, currency: currencyForExchange(w.exchange) })));
});

app.delete('/api/watchlist/:symbol', (req, res) => {
  const removed = store.removeWatchlistSymbol(req.params.symbol.toUpperCase());
  if (!removed) {
    res.status(404).json({ error: `${req.params.symbol} is not on the watchlist.` });
    return;
  }
  res.json(store.listWatchlist().map((w) => ({ ...w, currency: currencyForExchange(w.exchange) })));
});

app.get('/api/candles/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const entry = store.listWatchlist().find((w) => w.symbol === symbol);
  if (!entry) {
    res.status(404).json({ error: `${symbol} is not on the watchlist.` });
    return;
  }
  const interval = String(req.query.interval ?? '1D') as ChartInterval;
  if (!CHART_INTERVALS.includes(interval)) {
    res.status(400).json({ error: `interval must be one of ${CHART_INTERVALS.join(', ')}.` });
    return;
  }
  const range = String(req.query.range ?? '3M') as ChartRange;
  if (!CHART_RANGES.includes(range)) {
    res.status(400).json({ error: `range must be one of ${CHART_RANGES.join(', ')}.` });
    return;
  }
  try {
    const result = await getCandles(entry, interval, candleCountForRange(interval, range));
    res.json({ ...result, currency: currencyForExchange(entry.exchange), assetType: entry.assetType });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/quote/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const entry = store.listWatchlist().find((w) => w.symbol === symbol);
  if (!entry) {
    res.status(404).json({ error: `${symbol} is not on the watchlist.` });
    return;
  }
  try {
    const quote = await getLiveQuote(entry);
    res.json({ ...quote, currency: currencyForExchange(entry.exchange), assetType: entry.assetType });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Timespans the comparison can be run over. A subset of CHART_RANGES -
// "latest trading day" through "last year" covers what's useful for
// comparing strategies; 1H/6H are too short to produce meaningful trade counts.
const COMPARISON_RANGES: ChartRange[] = ['1D', '1W', '1M', '6M', '12M'];

app.get('/api/strategy-backtest', async (req, res) => {
  const fullWatchlist = store.listWatchlist();
  if (!fullWatchlist.length) {
    res.status(400).json({ error: 'Watchlist is empty - add a symbol first.' });
    return;
  }
  // Optional - when omitted, every watchlist symbol is run and pooled per
  // strategy (the whole point of the comparison); when given, narrows the
  // same aggregation down to just that one symbol.
  const symbolFilter = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;
  const watchlist = symbolFilter ? fullWatchlist.filter((w) => w.symbol === symbolFilter) : fullWatchlist;
  if (symbolFilter && !watchlist.length) {
    res.status(404).json({ error: `${symbolFilter} is not on the watchlist.` });
    return;
  }
  const range = String(req.query.range ?? '1D') as ChartRange;
  if (!COMPARISON_RANGES.includes(range)) {
    res.status(400).json({ error: `range must be one of ${COMPARISON_RANGES.join(', ')}.` });
    return;
  }
  const interval = String(req.query.interval ?? '15m') as ChartInterval;
  if (!CHART_INTERVALS.includes(interval)) {
    res.status(400).json({ error: `interval must be one of ${CHART_INTERVALS.join(', ')}.` });
    return;
  }
  try {
    // Strategies are what's being compared here, not instruments - by
    // default every watchlist symbol is run and pooled per strategy, rather
    // than only ever comparing against one hand-picked symbol. Narrow to a
    // single symbol via ?symbol= when you want that instead.
    const strategies = listStrategies();
    // Fetch at least a week of lookback regardless of the requested range,
    // same reasoning as /api/strategy-indicators below: pdh()/pdl() (and
    // anything else calendar-day based) need a *complete* previous day
    // behind whatever's being reported on, and "Latest trading day" alone
    // is a rolling 24h window that usually only contains a partial one.
    // The extra leading bars are warmup only - reportFromIndex (see
    // compareStrategies) means detect() sees them for indicator context,
    // but no simulated trade can open/close before the range actually
    // requested starts.
    const nominalCount = candleCountForRange(interval, range);
    const lookbackCount = Math.max(nominalCount, candleCountForRange(interval, '1W'));
    const reportFromIndex = lookbackCount - nominalCount;
    const perSymbolCandles = await Promise.all(
      watchlist.map(async (entry) => ({
        symbol: entry.symbol,
        ...(await getCandles(entry, interval, lookbackCount))
      }))
    );
    res.json({
      interval,
      range,
      symbols: watchlist.map((w) => w.symbol),
      demo: perSymbolCandles.some((c) => c.demo),
      results: aggregateStrategyResults(
        perSymbolCandles.map(({ symbol, candles }) => ({
          symbol,
          results: compareStrategies(candles, strategies, reportFromIndex)
        }))
      )
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// For the chart's "show simulation" overlay: what a strategy's decisions
// are actually based on, not just the resulting buy/sell markers - every
// indicator function its entry/exit expressions reference, computed over
// the same candle series the chart is showing.
app.get('/api/strategy-indicators/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const entry = store.listWatchlist().find((w) => w.symbol === symbol);
  if (!entry) {
    res.status(404).json({ error: `${symbol} is not on the watchlist.` });
    return;
  }
  const strategyId = String(req.query.strategyId ?? '');
  const def = store.getStrategy(strategyId);
  if (!def) {
    res.status(404).json({ error: `No strategy with id ${strategyId}.` });
    return;
  }
  const range = String(req.query.range ?? '1D') as ChartRange;
  if (!COMPARISON_RANGES.includes(range)) {
    res.status(400).json({ error: `range must be one of ${COMPARISON_RANGES.join(', ')}.` });
    return;
  }
  const interval = String(req.query.interval ?? '15m') as ChartInterval;
  if (!CHART_INTERVALS.includes(interval)) {
    res.status(400).json({ error: `interval must be one of ${CHART_INTERVALS.join(', ')}.` });
    return;
  }
  try {
    // Fetch at least a week of lookback regardless of the requested display
    // range - pdh()/pdl() (and anything else calendar-day based) need at
    // least one *complete* previous day behind whatever's being shown to
    // mean anything. "Latest trading day" alone is a rolling 24h window
    // that almost never contains a full previous day (it's usually a
    // partial slice of it), which was producing a real, visibly-wrong
    // pdh()/pdl() reading - not a bug in the max/min calculation itself
    // (indicators.ts's previousDayExtreme is exactly "highest/lowest of
    // the day before," nothing more), but in not handing it enough days to
    // find a complete "day before" in the first place.
    const lookbackCount = Math.max(candleCountForRange(interval, range), candleCountForRange(interval, '1W'));
    const { candles } = await getCandles(entry, interval, lookbackCount);
    const { indicatorRefs } = compileExpression(def.entryExpr, def.exitExpr);
    const series = indicatorRefs.map((ref) => {
      const values = computeIndicatorArray(ref.name, ref.args, candles);
      const points = candles
        .map((c, i) => ({ time: Math.floor(new Date(c.time).getTime() / 1000), value: values[i] }))
        .filter((p) => Number.isFinite(p.value));
      return { name: `${ref.name}(${ref.args.join(', ')})`, kind: ref.kind, points };
    });
    res.json({ symbol, interval, range, series });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/kill-switch', (req, res) => {
  const on = Boolean(req.body?.on);
  store.setKillSwitch(on);
  res.json({ killSwitchEngaged: on });
});

app.get('/api/weights', (_req, res) => {
  res.json({
    current: store.getLatestWeights() ?? defaultWeights,
    history: store.listWeightsHistory(20)
  });
});

app.get('/api/recalibration-runs', (_req, res) => {
  res.json(store.listRecalibrationRuns(20));
});

app.post('/api/recalibrate', (_req, res) => {
  try {
    const outcome = runRecalibration();
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/strategies', (_req, res) => {
  const strategies = listStrategies();
  res.json({
    active: store.getActiveStrategyId(),
    options: strategies.map(({ id, label, description }) => ({ id, label, description }))
  });
});

app.post('/api/strategy', (req, res) => {
  const id = String(req.body?.id ?? '') as PatternStrategyId;
  const strategies = listStrategies();
  if (!strategies.some((s) => s.id === id)) {
    res.status(400).json({ error: `id must be one of ${strategies.map((s) => s.id).join(', ')}.` });
    return;
  }
  store.setActiveStrategyId(id);
  res.json({ active: id });
});

function slugify(label: string): string {
  return label
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'strategy';
}

/** Slugifies `label`, then dedupes against every existing strategy id by appending -2, -3, ... */
function uniqueStrategyId(label: string): string {
  const base = slugify(label);
  const taken = new Set(store.listStrategies().map((s) => s.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

interface StrategyDefinitionBody {
  label?: unknown;
  description?: unknown;
  entryExpr?: unknown;
  exitExpr?: unknown;
}

/** Validates + compiles a create/update request body; throws (caller catches and 400s) on any problem. Never returns without a strategy that's actually compilable. */
function parseStrategyDefinitionBody(body: StrategyDefinitionBody): { label: string; description: string; entryExpr: string; exitExpr: string; minHistory: number } {
  const label = String(body.label ?? '').trim();
  const description = String(body.description ?? '').trim();
  const entryExpr = String(body.entryExpr ?? '').trim();
  const exitExpr = String(body.exitExpr ?? '').trim();
  if (!label) throw new Error('label is required.');
  if (!entryExpr) throw new Error('entryExpr is required.');
  if (!exitExpr) throw new Error('exitExpr is required.');
  const { minHistory } = compileExpression(entryExpr, exitExpr);
  return { label, description, entryExpr, exitExpr, minHistory };
}

// A single, uniform list - the 7 that ship seeded (strategy/seedStrategies.ts)
// are ordinary rows here, no different from anything created below. Every
// strategy is always editable and deletable.
app.get('/api/strategy-definitions', (_req, res) => {
  const strategies = store.listStrategies().map((def) => {
    const { minHistory } = compileExpression(def.entryExpr, def.exitExpr);
    return { id: def.id, label: def.label, description: def.description, entryExpr: def.entryExpr, exitExpr: def.exitExpr, minHistory };
  });
  res.json({ strategies });
});

app.post('/api/strategy-definitions', (req, res) => {
  try {
    const parsed = parseStrategyDefinitionBody(req.body ?? {});
    const id = uniqueStrategyId(parsed.label);
    const now = new Date().toISOString();
    store.saveStrategy({ id, label: parsed.label, description: parsed.description, entryExpr: parsed.entryExpr, exitExpr: parsed.exitExpr, createdAt: now, updatedAt: now });
    res.status(201).json({ id, label: parsed.label, description: parsed.description, entryExpr: parsed.entryExpr, exitExpr: parsed.exitExpr, minHistory: parsed.minHistory });
  } catch (err) {
    const message = err instanceof ExpressionError ? `${err.message} (position ${err.position})` : (err as Error).message;
    res.status(400).json({ error: message });
  }
});

app.put('/api/strategy-definitions/:id', (req, res) => {
  const id = req.params.id;
  const existing = store.getStrategy(id);
  if (!existing) {
    res.status(404).json({ error: `No strategy with id ${id}.` });
    return;
  }
  try {
    const parsed = parseStrategyDefinitionBody(req.body ?? {});
    store.saveStrategy({ id, label: parsed.label, description: parsed.description, entryExpr: parsed.entryExpr, exitExpr: parsed.exitExpr, createdAt: existing.createdAt, updatedAt: new Date().toISOString() });
    res.json({ id, label: parsed.label, description: parsed.description, entryExpr: parsed.entryExpr, exitExpr: parsed.exitExpr, minHistory: parsed.minHistory });
  } catch (err) {
    const message = err instanceof ExpressionError ? `${err.message} (position ${err.position})` : (err as Error).message;
    res.status(400).json({ error: message });
  }
});

app.delete('/api/strategy-definitions/:id', (req, res) => {
  const id = req.params.id;
  // A live trading bot always needs exactly one active strategy - unlike
  // the watchlist, this list can never be emptied out entirely.
  if (store.listStrategies().length <= 1) {
    res.status(400).json({ error: 'At least one strategy must always exist - create another before deleting this one.' });
    return;
  }
  if (!store.deleteStrategy(id)) {
    res.status(404).json({ error: `No strategy with id ${id}.` });
    return;
  }
  // Don't leave the active-strategy pointer dangling on a now-deleted id.
  if (store.getActiveStrategyId() === id) store.setActiveStrategyId(DEFAULT_STRATEGY_ID);
  res.json({ deleted: id });
});

// --- One-time Saxo OAuth login flow (only needed once, to obtain a refresh token) ---
let pendingState = '';

app.get('/auth/saxo/login', (_req, res) => {
  pendingState = randomUUID();
  res.redirect(saxo.getAuthorizeUrl(pendingState));
});

app.get('/auth/saxo/callback', async (req, res) => {
  const { code, state } = req.query;
  if (state !== pendingState) {
    res.status(400).send('State mismatch - please restart the login flow at /auth/saxo/login');
    return;
  }
  try {
    const tokens = await saxo.exchangeCodeForTokens(String(code));
    res.send(
      `<h2>Saxo login successful</h2><p>Copy this value into your <code>.env</code> as <code>SAXO_REFRESH_TOKEN</code> and restart the server:</p><pre>${tokens.refresh_token}</pre>`
    );
  } catch (err) {
    res.status(500).send(`Login failed: ${(err as Error).message}`);
  }
});

app.listen(env.PORT, () => {
  console.log(`[server] Trading bot API listening on http://localhost:${env.PORT} (mode=${env.TRADING_MODE})`);
  if (!aiAnalysisAvailable()) {
    console.warn('[server] ANTHROPIC_API_KEY not set - news will be scored with a crude keyword fallback, not real AI. See .env.example.');
  }
  startLocalScheduler();
});
