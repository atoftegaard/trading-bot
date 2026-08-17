// Thin wrapper around the Saxo Bank OpenAPI (REST). Written against the
// "sim" (simulation) environment by default - see .env.example. Endpoint
// shapes follow Saxo's published OpenAPI conventions; double-check against
// https://www.developer.saxo/openapi/learn when you wire up real
// credentials, API surfaces do shift over time.
import fetch from 'node-fetch';
import { env, isLiveTrading } from '../config/env.js';

const BASE_URLS = {
  sim: {
    gateway: 'https://gateway.saxobank.com/sim/openapi',
    auth: 'https://sim.logonvalidation.net'
  },
  live: {
    gateway: 'https://gateway.saxobank.com/openapi',
    auth: 'https://live.logonvalidation.net'
  }
} as const;

function urls() {
  return BASE_URLS[env.SAXO_ENVIRONMENT];
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

/** Step 1 of the one-time login flow: send the user here in a browser. */
export function getAuthorizeUrl(state: string): string {
  const u = new URL(`${urls().auth}/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env.SAXO_CLIENT_ID);
  u.searchParams.set('redirect_uri', env.SAXO_REDIRECT_URI);
  u.searchParams.set('state', state);
  return u.toString();
}

/** Step 2: exchange the ?code= the redirect gave you for tokens. */
export async function exchangeCodeForTokens(code: string): Promise<TokenResponse> {
  const res = await fetch(`${urls().auth}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: env.SAXO_CLIENT_ID,
      client_secret: env.SAXO_CLIENT_SECRET,
      redirect_uri: env.SAXO_REDIRECT_URI
    })
  });
  if (!res.ok) throw new Error(`Saxo token exchange failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as TokenResponse;
}

async function refreshAccessToken(): Promise<string> {
  if (!env.SAXO_REFRESH_TOKEN) {
    throw new Error(
      'No SAXO_REFRESH_TOKEN set. Run the one-time login flow first (see README "Connecting Saxo").'
    );
  }
  const res = await fetch(`${urls().auth}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: env.SAXO_REFRESH_TOKEN,
      client_id: env.SAXO_CLIENT_ID,
      client_secret: env.SAXO_CLIENT_SECRET
    })
  });
  if (!res.ok) throw new Error(`Saxo token refresh failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as TokenResponse;
  // NOTE: Saxo refresh tokens rotate on use. In a real deployment, persist
  // the new refresh_token (e.g. back into your .env or a secrets store) -
  // this in-memory version will break on process restart. Left as a TODO
  // since it depends on where you end up hosting this.
  cachedToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 - 30_000 };
  return data.access_token;
}

async function getAccessToken(): Promise<string> {
  // Saxo's developer portal also issues short-lived (~24h) standalone
  // access tokens for quick testing against "sim" - no client_id/secret or
  // refresh dance needed, just use it directly as the bearer token until it
  // expires. Distinct from, and takes priority over, the SAXO_REFRESH_TOKEN
  // flow above (which is for a real registered app's OAuth login).
  if (env.SAXO_ACCESS_TOKEN) return env.SAXO_ACCESS_TOKEN;
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  return refreshAccessToken();
}

async function saxoFetch<T>(path: string, init: Parameters<typeof fetch>[1] = {}): Promise<T> {
  const token = await getAccessToken();
  const res = await fetch(`${urls().gateway}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
  if (!res.ok) throw new Error(`Saxo API ${path} failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

export interface InstrumentSearchResult {
  // The /ref/v1/instruments search endpoint calls this "Identifier", not
  // "Uic" - confirmed against a real sim response (2026-08-16). Every other
  // endpoint (charts, prices, orders) calls the same numeric id "Uic", so
  // findInstrumentUic below maps one to the other.
  Identifier: number;
  Symbol: string;
  Description: string;
  AssetType: string;
  CurrencyCode?: string;
}

export async function findInstrumentUic(symbol: string, exchange: string, assetType: string = 'Stock'): Promise<number> {
  const data = await saxoFetch<{ Data: InstrumentSearchResult[] }>(
    `/ref/v1/instruments?Keywords=${encodeURIComponent(symbol)}&AssetTypes=${assetType}&ExchangeId=${encodeURIComponent(exchange)}`
  );
  if (!data.Data.length) throw new Error(`No instrument found for ${symbol} on ${exchange}`);
  return data.Data[0].Identifier;
}

export interface SaxoChartBar {
  Time: string;
  // Single-sided instruments (stocks) use these:
  Open?: number;
  High?: number;
  Low?: number;
  Close?: number;
  Volume?: number;
  // Two-sided instruments (FX) quote bid/ask separately instead - confirmed
  // against a real sim response, 2026-08-16 (EURUSD chart bars have no
  // plain Open/Close at all, only *Bid/*Ask pairs).
  OpenBid?: number;
  OpenAsk?: number;
  HighBid?: number;
  HighAsk?: number;
  LowBid?: number;
  LowAsk?: number;
  CloseBid?: number;
  CloseAsk?: number;
}

/** horizonMinutes is Saxo's chart "Horizon" param: 1/5/10/15/30/60/120/240/360/480/1440/10080/43200. */
export async function getCandles(uic: number, horizonMinutes: number, count = 180, assetType: string = 'Stock') {
  // v1 has been retired - confirmed against a real sim response
  // (2026-08-16) that only v3 responds; v1 404s with an empty body.
  return saxoFetch<{ Data: SaxoChartBar[] }>(
    `/chart/v3/charts?AssetType=${assetType}&Uic=${uic}&Horizon=${horizonMinutes}&Count=${count}`
  );
}

export interface InfoPriceResult {
  Quote?: { Bid?: number; Ask?: number; Mid?: number; LastTraded?: number };
  LastUpdated?: string;
}

/**
 * A single on-demand quote snapshot via plain REST - the fallback used when
 * there's no live streaming subscription for this symbol (see
 * broker/saxoStreaming.ts for the real-time path). Confirmed against a real
 * sim response, 2026-08-16: SIM only grants real-time quote entitlements
 * for FX (AssetType=FxSpot) - stocks come back with
 * Quote.PriceType{Bid,Ask}="NoAccess" and no price at all, regardless of
 * whether you poll this REST endpoint or stream the same subscription over
 * the WebSocket feed. That's a data-licensing restriction on Saxo's side,
 * not a bug here - see CONTEXT.md.
 */
export async function getInfoPrice(uic: number, assetType: string = 'Stock'): Promise<InfoPriceResult> {
  return saxoFetch<InfoPriceResult>(`/trade/v1/infoprices?Uic=${uic}&AssetType=${assetType}`);
}

/**
 * Places an order. HARD SAFETY GATE: this function refuses to send a real
 * order unless isLiveTrading is true, regardless of what the caller
 * intended - that check is deliberately duplicated here (not just in
 * engine/tradingCycle.ts) so that a bug anywhere else in the app can never
 * by itself cause a live order to be sent.
 */
export async function placeMarketOrder(params: {
  uic: number;
  side: 'Buy' | 'Sell';
  quantity: number;
}): Promise<{ orderId: string; simulated: boolean }> {
  if (!isLiveTrading) {
    // Paper mode: never call the real order endpoint, even against the sim
    // gateway. Fabricate a fake order id so callers get a realistic shape
    // back for logging/testing.
    return { orderId: `paper-${Date.now()}`, simulated: true };
  }
  const data = await saxoFetch<{ OrderId: string }>('/trade/v2/orders', {
    method: 'POST',
    body: JSON.stringify({
      AccountKey: process.env.SAXO_ACCOUNT_KEY,
      Uic: params.uic,
      AssetType: 'Stock',
      Amount: params.quantity,
      BuySell: params.side,
      OrderType: 'Market',
      OrderDuration: { DurationType: 'DayOrder' },
      ManualOrder: false
    })
  });
  return { orderId: data.OrderId, simulated: false };
}

export interface SaxoUser {
  ClientKey: string;
  UserKey: string;
}

/** Confirmed against a real sim response, 2026-08-16. */
export async function getUser(): Promise<SaxoUser> {
  return saxoFetch<SaxoUser>('/port/v1/users/me');
}

export interface SaxoBalance {
  CashBalance: number;
  TotalValue: number;
  Currency: string;
  UnrealizedPositionsValue: number;
}

/** Confirmed against a real sim response, 2026-08-16. */
export async function getBalance(): Promise<SaxoBalance> {
  return saxoFetch<SaxoBalance>('/port/v1/balances/me');
}

export interface SaxoNetPosition {
  NetPositionId: string;
  NetPositionBase: {
    Amount: number;
    AssetType: string;
    Uic: number;
  };
  NetPositionView: {
    AverageOpenPrice: number;
    CurrentPrice: number;
    MarketValue: number;
    ProfitLossOnTrade: number;
  };
  DisplayAndFormat: {
    Symbol: string;
    Description: string;
    Currency: string;
  };
}

/**
 * Aggregated (net) positions per instrument - matches the "Open positions"
 * table's one-row-per-symbol shape better than the raw per-leg /positions
 * endpoint. Field names are written against Saxo's own sample repo
 * (SaxoBank/openapi-samples-js, portfolio/positions-orders) and the
 * websocket streaming README's example payload, NOT independently verified
 * against a real non-empty response - this account had zero open positions
 * as of 2026-08-16. Treat the first real position as the actual test.
 */
export async function getNetPositions(clientKey: string): Promise<SaxoNetPosition[]> {
  const data = await saxoFetch<{ Data: SaxoNetPosition[] }>(
    `/port/v1/netpositions?FieldGroups=NetPositionBase,NetPositionView,DisplayAndFormat&ClientKey=${encodeURIComponent(clientKey)}`
  );
  return data.Data;
}
