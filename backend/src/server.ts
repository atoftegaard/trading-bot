import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { runTradingCycle } from './engine/tradingCycle.js';
import { startLocalScheduler } from './scheduler/localScheduler.js';
import * as store from './store/store.js';
import * as portfolio from './store/portfolio.js';
import * as saxo from './broker/saxoClient.js';
import { aiAnalysisAvailable } from './ai/newsAnalyzer.js';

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
  res.json(store.listTrades(200));
});

app.get('/api/signals', (_req, res) => {
  res.json(store.listRecentSignals(100));
});

app.get('/api/positions', (_req, res) => {
  res.json(portfolio.getSnapshot({}));
});

app.post('/api/kill-switch', (req, res) => {
  const on = Boolean(req.body?.on);
  store.setKillSwitch(on);
  res.json({ killSwitchEngaged: on });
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
