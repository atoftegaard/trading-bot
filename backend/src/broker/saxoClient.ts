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
  Uic: number;
  Symbol: string;
  Description: string;
  AssetType: string;
}

export async function findInstrumentUic(symbol: string, exchange: string): Promise<number> {
  const data = await saxoFetch<{ Data: InstrumentSearchResult[] }>(
    `/ref/v1/instruments?Keywords=${encodeURIComponent(symbol)}&AssetTypes=Stock&ExchangeId=${encodeURIComponent(exchange)}`
  );
  if (!data.Data.length) throw new Error(`No instrument found for ${symbol} on ${exchange}`);
  return data.Data[0].Uic;
}

export async function getDailyCandles(uic: number, count = 60) {
  return saxoFetch<{ Data: Array<{ Time: string; Open: number; High: number; Low: number; Close: number; Volume: number }> }>(
    `/chart/v1/charts?AssetType=Stock&Uic=${uic}&Horizon=1440&Count=${count}`
  );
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

export async function getAccountBalance() {
  return saxoFetch<{ CashBalance: number; TotalValue: number }>(
    `/port/v1/balances/me`
  );
}
