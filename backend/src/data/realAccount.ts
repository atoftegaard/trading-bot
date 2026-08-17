// Fetches your actual Saxo account balance and positions - not the local
// paper ledger in store/portfolio.ts. This is purely a read (GET requests
// only), so it's safe to show alongside paper trading: the "Account" and
// "Open positions" dashboard cards reflect what Saxo itself reports for
// this SIM account, while trade execution still always goes through the
// local paper ledger when TRADING_MODE=paper (see engine/tradingCycle.ts) -
// the two are deliberately independent, exactly like they were before this
// was added. Only used when hasSaxoCredentials() is true; falls back to
// the local ledger otherwise (see server.ts's /api/positions).
import * as saxo from '../broker/saxoClient.js';
import type { AccountSnapshot, Position } from '../types.js';

let cachedClientKey: string | null = null;

async function getClientKey(): Promise<string> {
  if (cachedClientKey) return cachedClientKey;
  const user = await saxo.getUser();
  cachedClientKey = user.ClientKey;
  return cachedClientKey;
}

/** Saxo's Symbol field includes an exchange suffix, e.g. "AAPL:xnas" - strip it to match this app's bare-symbol convention everywhere else. */
function bareSymbol(saxoSymbol: string): string {
  return saxoSymbol.split(':')[0];
}

export async function getRealAccountSnapshot(): Promise<AccountSnapshot & { currency: string }> {
  const clientKey = await getClientKey();
  const [balance, netPositions] = await Promise.all([saxo.getBalance(), saxo.getNetPositions(clientKey)]);

  const positions: Array<Position & { currency: string; assetType: string }> = netPositions.map((p) => ({
    symbol: bareSymbol(p.DisplayAndFormat.Symbol),
    quantity: p.NetPositionBase.Amount,
    averageEntryPrice: p.NetPositionView.AverageOpenPrice,
    currentPrice: p.NetPositionView.CurrentPrice,
    marketValue: p.NetPositionView.MarketValue,
    unrealizedPnl: p.NetPositionView.ProfitLossOnTrade,
    // Saxo's netpositions fieldgroups used here don't include when the
    // position was opened - would need a separate activity/history lookup.
    openedAt: '',
    currency: p.DisplayAndFormat.Currency,
    // Only Stock/FxSpot are meaningful to this app (see config/watchlist.ts) - anything else falls back to Stock's 2-decimal display.
    assetType: p.NetPositionBase.AssetType === 'FxSpot' ? 'FxSpot' : 'Stock'
  }));

  return {
    equity: balance.TotalValue,
    cash: balance.CashBalance,
    // Saxo's balance endpoint doesn't expose "today's realized P&L" as a
    // single field the way store/portfolio.ts does - that would need the
    // historical performance/activity endpoints, not implemented here.
    realizedPnlToday: 0,
    positions,
    asOf: new Date().toISOString(),
    currency: balance.Currency
  };
}
