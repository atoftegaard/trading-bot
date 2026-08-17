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
import { PATTERN_STRATEGIES } from './strategy/patterns.js';
import { compareStrategies } from './strategy/strategyComparison.js';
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

app.get('/api/strategy-backtest/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const entry = store.listWatchlist().find((w) => w.symbol === symbol);
  if (!entry) {
    res.status(404).json({ error: `${symbol} is not on the watchlist.` });
    return;
  }
  const interval = String(req.query.interval ?? '15m') as ChartInterval;
  if (!CHART_INTERVALS.includes(interval)) {
    res.status(400).json({ error: `interval must be one of ${CHART_INTERVALS.join(', ')}.` });
    return;
  }
  try {
    // "The latest trading day" = range '1D' at the requested granularity -
    // same data the live chart would show with History shown = 1D.
    const { candles, demo } = await getCandles(entry, interval, candleCountForRange(interval, '1D'));
    res.json({
      symbol,
      interval,
      range: '1D',
      currency: currencyForExchange(entry.exchange),
      assetType: entry.assetType,
      demo,
      results: compareStrategies(candles, PATTERN_STRATEGIES)
    });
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
  res.json({
    active: store.getActiveStrategyId(),
    options: PATTERN_STRATEGIES.map(({ id, label, description }) => ({ id, label, description }))
  });
});

app.post('/api/strategy', (req, res) => {
  const id = String(req.body?.id ?? '') as PatternStrategyId;
  if (!PATTERN_STRATEGIES.some((s) => s.id === id)) {
    res.status(400).json({ error: `id must be one of ${PATTERN_STRATEGIES.map((s) => s.id).join(', ')}.` });
    return;
  }
  store.setActiveStrategyId(id);
  res.json({ active: id });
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
