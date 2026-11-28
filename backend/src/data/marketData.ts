// Market data abstraction. Uses Saxo when credentials are configured;
// otherwise falls back to synthetic (fake, clearly-labelled) candles so the
// rest of the app is runnable and demonstrable before you've set up any
// broker account. Swap the fallback out once real credentials are in place
// - it exists purely so `npm run cycle:once` works on a fresh checkout.
import { env } from '../config/env.js';
import type { Candle, ChartInterval, ChartRange } from '../types.js';
import * as saxo from '../broker/saxoClient.js';
import type { WatchlistEntry } from '../config/watchlist.js';

const uicCache = new Map<string, number>();

// Saxo's chart "Horizon" param, in minutes, per supported interval.
const HORIZON_MINUTES: Record<ChartInterval, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '1h': 60,
  '4h': 240,
  '1D': 1440,
  '1W': 10080
};

// Synthetic candle spacing, in seconds, per interval - used only when no
// Saxo credentials are configured (demo mode).
const STEP_SECONDS: Record<ChartInterval, number> = {
  '1m': 60,
  '5m': 5 * 60,
  '15m': 15 * 60,
  '1h': 60 * 60,
  '4h': 4 * 60 * 60,
  '1D': 24 * 60 * 60,
  '1W': 7 * 24 * 60 * 60
};

const RANGE_HOURS: Record<ChartRange, number> = {
  '1H': 1,
  '6H': 6,
  '1D': 24,
  '1W': 7 * 24,
  '1M': 30 * 24,
  '3M': 90 * 24,
  '6M': 180 * 24,
  '12M': 365 * 24
};

// Upper bound on candles per request regardless of interval/range - keeps
// payloads and chart render time sane even for e.g. "1m interval, 12M
// range" (which would otherwise ask for ~525,600 bars). When capped, you
// get the most recent MAX_CANDLES bars within the requested range rather
// than the full span - a real broker wouldn't hand back that much
// intraday history either.
const MAX_CANDLES = 1500;

/** How many candles to request so `range` of history is covered at `interval` granularity, capped at MAX_CANDLES. */
export function candleCountForRange(interval: ChartInterval, range: ChartRange): number {
  const rangeSeconds = RANGE_HOURS[range] * 60 * 60;
  return Math.min(MAX_CANDLES, Math.max(2, Math.ceil(rangeSeconds / STEP_SECONDS[interval])));
}

export function hasSaxoCredentials(): boolean {
  // Either the full OAuth app (client id/secret + refresh token) or a
  // standalone developer-portal access token (see saxoClient.ts's
  // getAccessToken) is enough to call the real API.
  return Boolean((env.SAXO_CLIENT_ID && env.SAXO_CLIENT_SECRET && env.SAXO_REFRESH_TOKEN) || env.SAXO_ACCESS_TOKEN);
}

// Demo-mode live tick state, one per symbol - see getLiveQuote below. Kept
// at module scope (not inside either function) since getCandles seeds/syncs
// it and getLiveQuote reads/advances it.
const liveDemoPrice = new Map<string, number>();

interface DemoSeriesEntry {
  candles: Candle[]; // oldest-first, kept at up to MAX_CANDLES long once warmed up
  seed: number; // LCG state right after generating candles[candles.length - 1]
  price: number; // == candles[candles.length - 1].close, kept alongside for clarity
}

// One entry per (symbol, interval) - see syntheticCandles for why this
// exists: it's not just a speed optimization, it's what makes demo data
// give consistent answers at all. Never trimmed across symbols (each entry
// is capped at MAX_CANDLES bars, trivial memory) and resets on restart,
// same as any other in-memory demo state in this file.
const demoSeriesCache = new Map<string, DemoSeriesEntry>();

function lcgNext(seed: number): number {
  return (seed * 9301 + 49297) % 233280;
}

/** Advances a { seed } ref in place and returns the next [0,1) draw - a tiny mutable wrapper so seed state can be threaded through generateBar without a class. */
function nextRand(seedRef: { seed: number }): number {
  seedRef.seed = lcgNext(seedRef.seed);
  return seedRef.seed / 233280;
}

function generateBar(seedRef: { seed: number }, priceRef: { price: number }, timeMs: number): Candle {
  const drift = (nextRand(seedRef) - 0.48) * 2; // slight upward bias
  priceRef.price = Math.max(1, priceRef.price + drift);
  const open = priceRef.price - drift * 0.5;
  const high = Math.max(open, priceRef.price) + nextRand(seedRef);
  const low = Math.min(open, priceRef.price) - nextRand(seedRef);
  return {
    time: new Date(timeMs).toISOString(),
    open,
    high,
    low,
    close: priceRef.price,
    volume: Math.floor(500_000 + nextRand(seedRef) * 2_000_000)
  };
}

/**
 * Deterministic-ish pseudo-random walk keyed by symbol+interval, cached and
 * only ever *extended* forward in time - never regenerated from scratch on
 * a warm cache. That's the important part, not just a speed-up: two
 * separate requests for the same (symbol, interval) used to each start a
 * fresh walk ending at "now," so a wider request (e.g. the live chart
 * showing "1W") and a narrower one made moments apart (e.g. a strategy
 * comparison run against "1D") would each treat a *different* bar as their
 * "oldest," giving completely different prices for what's nominally the
 * same calendar day - which is exactly what made pdh()/pdl() lines
 * computed from one request disagree with the candles a different request
 * put on screen. Extending a cached series forward instead means a given
 * historical bar's price is fixed the moment it's first generated and
 * never changes underneath a chart that's still displaying it, no matter
 * how much later or with what range it gets re-fetched.
 */
export function syntheticCandles(seedKey: string, count: number, stepSeconds: number): Candle[] {
  const stepMs = stepSeconds * 1000;
  // Align to a fixed step grid (not raw Date.now()) so repeated fetches -
  // e.g. the dashboard chart's 15s poll - produce identical timestamps for
  // bars that haven't rolled over yet. Real broker data is naturally
  // grid-aligned; without this, every poll would shift every bar's time by
  // a few milliseconds and silently invalidate anything anchored to a bar
  // time, like the chart's drawing tools (timeToCoordinate requires an
  // exact match to a current bar).
  const alignedNow = Math.floor(Date.now() / stepMs) * stepMs;
  const cacheKey = `${seedKey}:${stepSeconds}`;
  let entry = demoSeriesCache.get(cacheKey);

  if (!entry) {
    // Cold start - generate a full MAX_CANDLES history right away, however
    // small the actual request is, so a *later*, wider request never needs
    // to fabricate bars *older* than what's cached (the LCG only runs
    // forward; there's no cheap way to extend this walk backward).
    const seedRef = { seed: [...seedKey].reduce((a, c) => a + c.charCodeAt(0), 0) };
    const priceRef = { price: 50 + nextRand(seedRef) * 150 };
    const total = Math.max(count, MAX_CANDLES);
    const candles: Candle[] = [];
    for (let i = total - 1; i >= 0; i--) candles.push(generateBar(seedRef, priceRef, alignedNow - i * stepMs));
    entry = { candles, seed: seedRef.seed, price: priceRef.price };
    demoSeriesCache.set(cacheKey, entry);
  } else {
    // Warm cache - extend forward for however many bars have rolled over
    // since it was last touched (for a symbol nobody's requested in a
    // while, that could be many bars; each is cheap arithmetic, so no
    // special-casing a large gap). Everything already cached is untouched.
    const lastTimeMs = new Date(entry.candles[entry.candles.length - 1].time).getTime();
    const barsToAdd = Math.round((alignedNow - lastTimeMs) / stepMs);
    if (barsToAdd > 0) {
      const seedRef = { seed: entry.seed };
      const priceRef = { price: entry.price };
      for (let k = 1; k <= barsToAdd; k++) entry.candles.push(generateBar(seedRef, priceRef, lastTimeMs + k * stepMs));
      entry.seed = seedRef.seed;
      entry.price = priceRef.price;
      const maxKeep = Math.max(count, MAX_CANDLES);
      if (entry.candles.length > maxKeep) entry.candles = entry.candles.slice(entry.candles.length - maxKeep);
    }
    if (entry.candles.length < count) {
      // Only reachable if a caller ever asks for more than MAX_CANDLES
      // (shouldn't happen - candleCountForRange already caps at it). Can't
      // extend backward, so just reset and start over at the larger size.
      demoSeriesCache.delete(cacheKey);
      return syntheticCandles(seedKey, count, stepSeconds);
    }
  }

  return entry.candles.slice(entry.candles.length - count);
}

/**
 * Fetches candles for one watchlist entry. `interval` defaults to daily -
 * tradingCycle.ts relies on that default for pattern detection, which needs
 * 31+ daily candles (see strategy/patterns.ts). The /api/candles endpoint
 * (for the dashboard's live chart) passes interval/count explicitly.
 */
export async function getCandles(
  entry: WatchlistEntry,
  interval: ChartInterval = '1D',
  count = 60
): Promise<{ candles: Candle[]; demo: boolean }> {
  if (!hasSaxoCredentials()) {
    const candles = syntheticCandles(entry.symbol, count, STEP_SECONDS[interval]);
    // Keep the live ticker (getLiveQuote) continuing from wherever this
    // fetch's last candle actually landed, instead of an unrelated fresh
    // random walk - otherwise the "live" price (and the current forming
    // bar it drives on the chart) jumps to a disconnected value the moment
    // a tick arrives, since syntheticCandles' walk drifts a lot over many
    // bars and a from-scratch 2-bar walk starts near its base price.
    liveDemoPrice.set(entry.symbol, candles[candles.length - 1].close);
    return { candles, demo: true };
  }
  const cacheKey = `${entry.symbol}:${entry.exchange}`;
  let uic = uicCache.get(cacheKey);
  if (!uic) {
    uic = await saxo.findInstrumentUic(entry.symbol, entry.exchange, entry.assetType);
    uicCache.set(cacheKey, uic);
  }
  const data = await saxo.getCandles(uic, HORIZON_MINUTES[interval], count, entry.assetType);
  return {
    demo: false,
    candles: data.Data.map((d) => ({
      time: d.Time,
      // Two-sided instruments (FX) report bid/ask separately rather than a
      // single traded price - use the mid (average) for each OHLC point,
      // the standard convention for FX candle charts.
      open: d.Open ?? mid(d.OpenBid, d.OpenAsk),
      high: d.High ?? mid(d.HighBid, d.HighAsk),
      low: d.Low ?? mid(d.LowBid, d.LowAsk),
      close: d.Close ?? mid(d.CloseBid, d.CloseAsk),
      volume: d.Volume ?? 0
    }))
  };
}

function mid(bid?: number, ask?: number): number {
  if (bid == null || ask == null) return 0;
  return (bid + ask) / 2;
}

function tickSyntheticPrice(symbol: string): number {
  // If getCandles hasn't run yet for this symbol (getLiveQuote polled
  // first), seed from a fresh short walk - it'll be resynced to the real
  // chart history on the next candle fetch, which happens within seconds.
  let price = liveDemoPrice.get(symbol);
  if (price === undefined) {
    const seedCandles = syntheticCandles(symbol, 2, 60);
    price = seedCandles[seedCandles.length - 1].close;
  }
  const pctMove = (Math.random() - 0.5) * 0.004; // +/- 0.2% per tick
  price = Math.max(0.5, price * (1 + pctMove));
  liveDemoPrice.set(symbol, price);
  return price;
}

export interface Quote {
  price: number;
  time: string;
  demo: boolean;
}

/** A fast, single-price snapshot for the dashboard's live chart - see getCandles for the fuller history fetch. */
export async function getLiveQuote(entry: WatchlistEntry): Promise<Quote> {
  if (!hasSaxoCredentials()) {
    return { price: tickSyntheticPrice(entry.symbol), time: new Date().toISOString(), demo: true };
  }
  const cacheKey = `${entry.symbol}:${entry.exchange}`;
  let uic = uicCache.get(cacheKey);
  if (!uic) {
    uic = await saxo.findInstrumentUic(entry.symbol, entry.exchange, entry.assetType);
    uicCache.set(cacheKey, uic);
  }
  const info = await saxo.getInfoPrice(uic, entry.assetType);
  const price =
    info.Quote?.LastTraded ??
    info.Quote?.Mid ??
    (info.Quote?.Bid != null && info.Quote?.Ask != null ? (info.Quote.Bid + info.Quote.Ask) / 2 : undefined);
  if (price == null) throw new Error(`No quote price available for ${entry.symbol}`);
  return { price, time: info.LastUpdated ?? new Date().toISOString(), demo: false };
}
