// Starter watchlist. Keep this small while testing - every symbol here costs
// one price lookup + one news lookup per cycle, and free-tier APIs have
// daily/per-minute caps. Saxo Uics (instrument ids) are resolved by symbol
// at runtime via broker/saxoClient.ts's instrument search endpoint, so you
// only need to maintain human-readable tickers here.
export interface WatchlistEntry {
  symbol: string; // e.g. "AAPL:xnas" style is resolved by the broker client
  exchange: string; // Saxo exchange code, e.g. "NASDAQ", "CSE" (Copenhagen)
  displayName: string;
}

export const watchlist: WatchlistEntry[] = [
  { symbol: 'AAPL', exchange: 'NASDAQ', displayName: 'Apple' },
  { symbol: 'MSFT', exchange: 'NASDAQ', displayName: 'Microsoft' },
  { symbol: 'NOVO-B', exchange: 'CSE', displayName: 'Novo Nordisk' }
];
