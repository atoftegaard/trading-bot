// Market data abstraction. Uses Saxo when credentials are configured;
// otherwise falls back to synthetic (fake, clearly-labelled) candles so the
// rest of the app is runnable and demonstrable before you've set up any
// broker account. Swap the fallback out once real credentials are in place
// - it exists purely so `npm run cycle:once` works on a fresh checkout.
import { env } from '../config/env.js';
import type { Candle } from '../types.js';
import * as saxo from '../broker/saxoClient.js';
import type { WatchlistEntry } from '../config/watchlist.js';

const uicCache = new Map<string, number>();

function hasSaxoCredentials(): boolean {
  return Boolean(env.SAXO_CLIENT_ID && env.SAXO_CLIENT_SECRET && env.SAXO_REFRESH_TOKEN);
}

function syntheticCandles(seedKey: string, count = 60): Candle[] {
  // Deterministic-ish pseudo-random walk keyed by symbol, so repeated runs
  // in demo mode behave consistently within a process.
  let seed = [...seedKey].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  let price = 50 + rand() * 150;
  const candles: Candle[] = [];
  const now = Date.now();
  for (let i = count - 1; i >= 0; i--) {
    const drift = (rand() - 0.48) * 2; // slight upward bias
    price = Math.max(1, price + drift);
    const open = price - drift * 0.5;
    const high = Math.max(open, price) + rand();
    const low = Math.min(open, price) - rand();
    candles.push({
      time: new Date(now - i * 24 * 60 * 60 * 1000).toISOString(),
      open,
      high,
      low,
      close: price,
      volume: Math.floor(500_000 + rand() * 2_000_000)
    });
  }
  return candles;
}

export async function getCandles(entry: WatchlistEntry): Promise<{ candles: Candle[]; demo: boolean }> {
  if (!hasSaxoCredentials()) {
    return { candles: syntheticCandles(entry.symbol), demo: true };
  }
  const cacheKey = `${entry.symbol}:${entry.exchange}`;
  let uic = uicCache.get(cacheKey);
  if (!uic) {
    uic = await saxo.findInstrumentUic(entry.symbol, entry.exchange);
    uicCache.set(cacheKey, uic);
  }
  const data = await saxo.getDailyCandles(uic);
  return {
    demo: false,
    candles: data.Data.map((d) => ({
      time: d.Time,
      open: d.Open,
      high: d.High,
      low: d.Low,
      close: d.Close,
      volume: d.Volume
    }))
  };
}
