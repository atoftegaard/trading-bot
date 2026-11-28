import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { getCandles } from '../data/marketData.js';
import { getRecentNewsSafe } from '../data/newsClient.js';
import { getNewsScore } from '../ai/newsAnalyzer.js';
import { getStrategyById } from '../strategy/strategyRegistry.js';
import { combineSignal, defaultWeights } from '../strategy/signalEngine.js';
import { evaluateTrade } from '../risk/riskManager.js';
import * as saxo from '../broker/saxoClient.js';
import * as portfolio from '../store/portfolio.js';
import * as store from '../store/store.js';
import type { TradeLogEntry } from '../types.js';

export interface CycleResult {
  ranAt: string;
  symbolsProcessed: number;
  tradesProposed: number;
  tradesPlaced: number;
  notes: string[];
}

/**
 * Runs one full decision cycle over the watchlist: fetch data -> detect
 * pattern -> read + judge news with AI -> combine into a signal -> check
 * risk limits -> (maybe) place a trade -> log everything. This is the one
 * function the scheduler (for unattended runs) and the API's "run once"
 * endpoint (for manual testing) both call, so behavior is identical either
 * way.
 */
export async function runTradingCycle(): Promise<CycleResult> {
  const notes: string[] = [];
  let tradesProposed = 0;
  let tradesPlaced = 0;

  const weights = store.getLatestWeights() ?? defaultWeights;
  const strategy = getStrategyById(store.getActiveStrategyId());
  const killSwitch = store.isKillSwitchEngaged();
  if (killSwitch) notes.push('Kill switch engaged - all trades will be blocked this cycle.');

  const watchlist = store.listWatchlist();
  if (watchlist.length === 0) notes.push('Watchlist is empty - add symbols via the dashboard or POST /api/watchlist.');

  const latestPrices: Record<string, number> = {};

  for (const entry of watchlist) {
    try {
      const { candles, demo: demoData } = await getCandles(entry);
      if (demoData) notes.push(`${entry.symbol}: no Saxo credentials configured, using synthetic demo price data.`);
      const currentPrice = candles[candles.length - 1]?.close;
      if (currentPrice) latestPrices[entry.symbol] = currentPrice;

      const pattern = strategy.detect(candles);

      const { items: newsItems, demo: demoNews } = await getRecentNewsSafe(entry.symbol);
      if (demoNews) notes.push(`${entry.symbol}: no NEWS_API_KEY configured, using synthetic demo news.`);
      const newsScore = await getNewsScore(entry.symbol, newsItems);
      if (newsScore.source === 'keyword_fallback') {
        notes.push(`${entry.symbol}: ANTHROPIC_API_KEY not set (or AI call failed) - used keyword fallback for news, not real AI judgment.`);
      }

      const signal = combineSignal(entry.symbol, pattern, newsScore, weights);
      const signalId = store.logSignal(signal);

      if (signal.action === 'hold' || !currentPrice) continue;

      const account = portfolio.getSnapshot(latestPrices);
      const risk = evaluateTrade(signal, account, currentPrice, killSwitch);

      if (!risk.approved) {
        notes.push(`${entry.symbol}: ${signal.action} signal blocked by risk manager - ${risk.reason}`);
        continue;
      }

      tradesProposed++;
      const orderResult = await saxo.placeMarketOrder({
        uic: 0, // TODO: wire real Uic once findInstrumentUic is used in a live run; demo mode never reaches the live branch anyway.
        side: signal.action === 'buy' ? 'Buy' : 'Sell',
        quantity: risk.quantity
      });

      // In paper mode (the default, and the only mode this scaffold has been
      // exercised in), fills are simulated locally at the fetched price -
      // see store/portfolio.ts. This does not touch Saxo's own account state.
      if (env.TRADING_MODE === 'paper') {
        portfolio.applyFill(entry.symbol, signal.action, risk.quantity, currentPrice);
      }

      const logEntry: TradeLogEntry = {
        id: randomUUID(),
        symbol: entry.symbol,
        side: signal.action,
        quantity: risk.quantity,
        estimatedPrice: currentPrice,
        status: orderResult.simulated ? 'filled' : 'placed',
        mode: env.TRADING_MODE,
        reasoning: signal.reasoning + (newsScore.aiReasoning ? ` | AI on news: ${newsScore.aiReasoning}` : ''),
        riskNotes: risk.reason,
        createdAt: new Date().toISOString(),
        brokerOrderId: orderResult.orderId,
        signalId
      };
      store.logTrade(logEntry);
      tradesPlaced++;
      notes.push(`${entry.symbol}: ${signal.action} ${risk.quantity} @ ~${currentPrice.toFixed(2)} - ${risk.reason}`);
    } catch (err) {
      notes.push(`${entry.symbol}: cycle error - ${(err as Error).message}`);
    }
  }

  return {
    ranAt: new Date().toISOString(),
    symbolsProcessed: watchlist.length,
    tradesProposed,
    tradesPlaced,
    notes
  };
}
