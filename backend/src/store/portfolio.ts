// A local, fully virtual cash + positions ledger used for paper trading.
// Deliberately independent of Saxo's own account state: it lets you test
// the whole decision pipeline (including realistic fills at real fetched
// prices) with zero external side effects, before ever routing real orders
// through a broker. Starting cash is arbitrary - change it to match
// whatever amount you're planning to actually trade with, for realistic
// position sizing.
import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AccountSnapshot, Position } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new Database(path.join(__dirname, '..', '..', 'trading-bot.db'));

const STARTING_CASH = 100_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS portfolio_positions (
    symbol TEXT PRIMARY KEY,
    quantity REAL NOT NULL,
    averageEntryPrice REAL NOT NULL,
    openedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS portfolio_cash (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    cash REAL NOT NULL,
    realizedPnlToday REAL NOT NULL DEFAULT 0,
    lastResetDate TEXT NOT NULL
  );
`);

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function ensureCashRow() {
  const row = db.prepare(`SELECT * FROM portfolio_cash WHERE id = 1`).get() as
    | { cash: number; realizedPnlToday: number; lastResetDate: string }
    | undefined;
  if (!row) {
    db.prepare(`INSERT INTO portfolio_cash (id, cash, realizedPnlToday, lastResetDate) VALUES (1, ?, 0, ?)`).run(
      STARTING_CASH,
      today()
    );
    return;
  }
  if (row.lastResetDate !== today()) {
    db.prepare(`UPDATE portfolio_cash SET realizedPnlToday = 0, lastResetDate = ? WHERE id = 1`).run(today());
  }
}

export function getSnapshot(currentPrices: Record<string, number>): AccountSnapshot {
  ensureCashRow();
  const cashRow = db.prepare(`SELECT cash, realizedPnlToday FROM portfolio_cash WHERE id = 1`).get() as {
    cash: number;
    realizedPnlToday: number;
  };
  const posRows = db.prepare(`SELECT * FROM portfolio_positions`).all() as Array<{
    symbol: string;
    quantity: number;
    averageEntryPrice: number;
    openedAt: string;
  }>;
  const positions: Position[] = posRows.map((p) => {
    const currentPrice = currentPrices[p.symbol] ?? p.averageEntryPrice;
    const marketValue = currentPrice * p.quantity;
    return {
      symbol: p.symbol,
      quantity: p.quantity,
      averageEntryPrice: p.averageEntryPrice,
      currentPrice,
      marketValue,
      unrealizedPnl: marketValue - p.averageEntryPrice * p.quantity,
      openedAt: p.openedAt
    };
  });
  const equity = cashRow.cash + positions.reduce((s, p) => s + p.marketValue, 0);
  return {
    equity,
    cash: cashRow.cash,
    realizedPnlToday: cashRow.realizedPnlToday,
    positions,
    asOf: new Date().toISOString()
  };
}

export function applyFill(symbol: string, side: 'buy' | 'sell', quantity: number, price: number) {
  ensureCashRow();
  const existing = db.prepare(`SELECT * FROM portfolio_positions WHERE symbol = ?`).get(symbol) as
    | { symbol: string; quantity: number; averageEntryPrice: number; openedAt: string }
    | undefined;

  if (side === 'buy') {
    const cost = quantity * price;
    db.prepare(`UPDATE portfolio_cash SET cash = cash - ? WHERE id = 1`).run(cost);
    if (existing) {
      const newQty = existing.quantity + quantity;
      const newAvg = (existing.averageEntryPrice * existing.quantity + cost) / newQty;
      db.prepare(`UPDATE portfolio_positions SET quantity = ?, averageEntryPrice = ? WHERE symbol = ?`).run(
        newQty,
        newAvg,
        symbol
      );
    } else {
      db.prepare(
        `INSERT INTO portfolio_positions (symbol, quantity, averageEntryPrice, openedAt) VALUES (?, ?, ?, ?)`
      ).run(symbol, quantity, price, new Date().toISOString());
    }
  } else {
    if (!existing) throw new Error(`Cannot sell ${symbol}: no position held (shorting is disabled).`);
    const proceeds = quantity * price;
    const realized = (price - existing.averageEntryPrice) * quantity;
    db.prepare(`UPDATE portfolio_cash SET cash = cash + ?, realizedPnlToday = realizedPnlToday + ? WHERE id = 1`).run(
      proceeds,
      realized
    );
    const remaining = existing.quantity - quantity;
    if (remaining <= 0) {
      db.prepare(`DELETE FROM portfolio_positions WHERE symbol = ?`).run(symbol);
    } else {
      db.prepare(`UPDATE portfolio_positions SET quantity = ? WHERE symbol = ?`).run(remaining, symbol);
    }
  }
}
