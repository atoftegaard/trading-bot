// Local persistence via SQLite (a single file, trading-bot.db, created next
// to wherever you run the process from). This is deliberately a thin,
// swappable layer - engine/tradingCycle.ts and server/api.ts only talk to
// the functions exported here, so migrating to Firestore later (if you move
// the compute side to Firebase) means rewriting this one file, not the rest
// of the app.
import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CombinedSignal, StrategyWeights, TradeLogEntry } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.join(__dirname, '..', '..', 'trading-bot.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS trades (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    quantity REAL NOT NULL,
    estimatedPrice REAL NOT NULL,
    status TEXT NOT NULL,
    mode TEXT NOT NULL,
    reasoning TEXT,
    riskNotes TEXT,
    createdAt TEXT NOT NULL,
    brokerOrderId TEXT
  );

  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    action TEXT NOT NULL,
    confidence REAL NOT NULL,
    payload TEXT NOT NULL,
    generatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS weights_history (
    version INTEGER PRIMARY KEY,
    payload TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export function logTrade(entry: TradeLogEntry) {
  db.prepare(
    `INSERT INTO trades (id, symbol, side, quantity, estimatedPrice, status, mode, reasoning, riskNotes, createdAt, brokerOrderId)
     VALUES (@id, @symbol, @side, @quantity, @estimatedPrice, @status, @mode, @reasoning, @riskNotes, @createdAt, @brokerOrderId)`
  ).run({ ...entry, brokerOrderId: entry.brokerOrderId ?? null });
}

export function listTrades(limit = 100): TradeLogEntry[] {
  return db.prepare(`SELECT * FROM trades ORDER BY createdAt DESC LIMIT ?`).all(limit) as TradeLogEntry[];
}

export function logSignal(signal: CombinedSignal) {
  db.prepare(
    `INSERT INTO signals (symbol, action, confidence, payload, generatedAt) VALUES (?, ?, ?, ?, ?)`
  ).run(signal.symbol, signal.action, signal.confidence, JSON.stringify(signal), signal.generatedAt);
}

export function listRecentSignals(limit = 50) {
  return db.prepare(`SELECT * FROM signals ORDER BY generatedAt DESC LIMIT ?`).all(limit);
}

export function saveWeights(weights: StrategyWeights) {
  db.prepare(
    `INSERT OR REPLACE INTO weights_history (version, payload, updatedAt) VALUES (?, ?, ?)`
  ).run(weights.version, JSON.stringify(weights), weights.updatedAt);
}

export function getLatestWeights(): StrategyWeights | null {
  const row = db.prepare(`SELECT payload FROM weights_history ORDER BY version DESC LIMIT 1`).get() as
    | { payload: string }
    | undefined;
  return row ? (JSON.parse(row.payload) as StrategyWeights) : null;
}

export function setAppState(key: string, value: string) {
  db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`).run(key, value);
}

export function getAppState(key: string): string | null {
  const row = db.prepare(`SELECT value FROM app_state WHERE key = ?`).get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function isKillSwitchEngaged(): boolean {
  return getAppState('kill_switch') === 'on';
}

export function setKillSwitch(on: boolean) {
  setAppState('kill_switch', on ? 'on' : 'off');
}
