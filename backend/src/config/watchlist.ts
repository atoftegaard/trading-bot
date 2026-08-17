// The actual watchlist is DB-backed and editable at runtime (see
// store/store.ts's watchlist table, and the /api/watchlist endpoints in
// server.ts) so you can add/remove tickers from the dashboard without a
// redeploy. defaultWatchlist below only seeds that table the first time the
// app runs against a fresh database. Keep the watchlist small while testing
// - every symbol costs one price lookup + one news lookup per cycle, and
// free-tier APIs have daily/per-minute caps. Saxo Uics (instrument ids) are
// resolved by symbol at runtime via broker/saxoClient.ts's instrument
// search endpoint, so you only need to maintain human-readable tickers.
// Saxo asset type for the instrument search / chart / price endpoints. Only
// these two are wired up - Saxo supports many more (options, futures,
// bonds...) but this app only trades/charts stocks, plus FX pairs as of
// 2026-08-16 specifically because Saxo's SIM environment only grants
// real-time quote entitlements for FX, not stocks (confirmed empirically -
// see CONTEXT.md). FX pairs exist here mainly to have something that
// actually streams live on SIM.
export type AssetType = 'Stock' | 'FxSpot';

export interface WatchlistEntry {
  symbol: string; // e.g. "AAPL:xnas" style is resolved by the broker client
  exchange: string; // Saxo exchange code, e.g. "NASDAQ", "CSE" (Copenhagen), "SBFX" (Saxo FX)
  displayName: string;
  assetType: AssetType;
}

export const defaultWatchlist: WatchlistEntry[] = [
  { symbol: 'AAPL', exchange: 'NASDAQ', displayName: 'Apple', assetType: 'Stock' },
  { symbol: 'MSFT', exchange: 'NASDAQ', displayName: 'Microsoft', assetType: 'Stock' },
  // "NOVO-B" (with hyphen) fails Saxo's /ref/v1/instruments keyword search
  // outright (confirmed against a real sim response, 2026-08-16) - their
  // own symbol for it is "NOVOb:xcse". "NOVOB" is what actually matches.
  { symbol: 'NOVOB', exchange: 'CSE', displayName: 'Novo Nordisk', assetType: 'Stock' },
  { symbol: 'EURUSD', exchange: 'SBFX', displayName: 'Euro / US Dollar', assetType: 'FxSpot' }
];

// Which currency each exchange's prices are quoted in - a static label
// lookup, not a live FX source. No currency conversion happens anywhere in
// this app (paper-ledger cash and P&L are tracked in raw numbers, treated
// as USD by convention); this only decides which symbol/code to display
// next to a given stock's price. Unrecognized exchanges default to USD.
const EXCHANGE_CURRENCY: Record<string, string> = {
  NASDAQ: 'USD',
  NYSE: 'USD',
  ARCA: 'USD',
  BATS: 'USD',
  CSE: 'DKK',
  OMX: 'DKK',
  LSE: 'GBP',
  XETRA: 'EUR',
  FSE: 'EUR',
  EURONEXT: 'EUR',
  TSX: 'CAD',
  ASX: 'AUD'
};

export function currencyForExchange(exchange: string): string {
  return EXCHANGE_CURRENCY[exchange.trim().toUpperCase()] ?? 'USD';
}
