// Local persistence via SQLite (a single file, trading-bot.db, created next
// to wherever you run the process from). This is deliberately a thin,
// swappable layer - engine/tradingCycle.ts and server/api.ts only talk to
// the functions exported here, so migrating to Firestore later (if you move
// the compute side to Firebase) means rewriting this one file, not the rest
// of the app.
import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CombinedSignal, PatternStrategyId, RecalibrationRun, StrategyDefinition, StrategyWeights, TradeLogEntry } from '../types.js';
import { defaultWatchlist, type WatchlistEntry } from '../config/watchlist.js';
import { DEFAULT_STRATEGY_ID, SEED_STRATEGIES } from '../strategy/seedStrategies.js';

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

  CREATE TABLE IF NOT EXISTS recalibration_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ranAt TEXT NOT NULL,
    roundTripsConsidered INTEGER NOT NULL,
    baselineVersion INTEGER NOT NULL,
    baselineScore REAL NOT NULL,
    candidateVersion INTEGER,
    candidateScore REAL,
    promoted INTEGER NOT NULL,
    notes TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS watchlist (
    symbol TEXT PRIMARY KEY,
    exchange TEXT NOT NULL,
    displayName TEXT NOT NULL,
    assetType TEXT NOT NULL DEFAULT 'Stock',
    addedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strategy_definitions (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    description TEXT NOT NULL,
    entryExpr TEXT NOT NULL,
    exitExpr TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
`);

// Migration: watchlist.assetType was added after the initial schema.
// Existing trading-bot.db files won't have it yet - add it if missing.
// Runs before the seed below so a pre-existing-but-empty watchlist table
// seeds correctly too.
const watchlistColumns = db.prepare(`PRAGMA table_info(watchlist)`).all() as Array<{ name: string }>;
if (!watchlistColumns.some((c) => c.name === 'assetType')) {
  db.exec(`ALTER TABLE watchlist ADD COLUMN assetType TEXT NOT NULL DEFAULT 'Stock'`);
}

// Seed the watchlist from defaultWatchlist exactly once, the first time the
// app runs against a fresh database - after that it's entirely
// dashboard/API managed (see /api/watchlist in server.ts).
const watchlistCount = (db.prepare(`SELECT COUNT(*) AS n FROM watchlist`).get() as { n: number }).n;
if (watchlistCount === 0) {
  const insertSeed = db.prepare(
    `INSERT INTO watchlist (symbol, exchange, displayName, assetType, addedAt) VALUES (@symbol, @exchange, @displayName, @assetType, @addedAt)`
  );
  const seedAll = db.transaction((entries: WatchlistEntry[]) => {
    for (const entry of entries) insertSeed.run({ ...entry, addedAt: new Date().toISOString() });
  });
  seedAll(defaultWatchlist);
}

// Seed the strategy list from SEED_STRATEGIES exactly once, the first time
// the app runs against a fresh database - after that these are ordinary
// rows, exactly as editable/deletable as anything a user creates via
// POST /api/strategy-definitions (see strategyMigration.test.ts for the
// proof these reproduce the behavior of the hardcoded strategies they
// replaced).
const strategyCount = (db.prepare(`SELECT COUNT(*) AS n FROM strategy_definitions`).get() as { n: number }).n;
if (strategyCount === 0) {
  const insertStrategySeed = db.prepare(
    `INSERT INTO strategy_definitions (id, label, description, entryExpr, exitExpr, createdAt, updatedAt)
     VALUES (@id, @label, @description, @entryExpr, @exitExpr, @createdAt, @updatedAt)`
  );
  const seedStrategies = db.transaction((defs: typeof SEED_STRATEGIES) => {
    const now = new Date().toISOString();
    for (const def of defs) insertStrategySeed.run({ ...def, createdAt: now, updatedAt: now });
  });
  seedStrategies(SEED_STRATEGIES);
}

// Migration: trades.signalId was added after the initial schema. Existing
// trading-bot.db files won't have it yet - add it if missing rather than
// requiring a fresh DB.
const tradeColumns = db.prepare(`PRAGMA table_info(trades)`).all() as Array<{ name: string }>;
if (!tradeColumns.some((c) => c.name === 'signalId')) {
  db.exec(`ALTER TABLE trades ADD COLUMN signalId INTEGER`);
}

export function logTrade(entry: TradeLogEntry) {
  db.prepare(
    `INSERT INTO trades (id, symbol, side, quantity, estimatedPrice, status, mode, reasoning, riskNotes, createdAt, brokerOrderId, signalId)
     VALUES (@id, @symbol, @side, @quantity, @estimatedPrice, @status, @mode, @reasoning, @riskNotes, @createdAt, @brokerOrderId, @signalId)`
  ).run({ ...entry, brokerOrderId: entry.brokerOrderId ?? null, signalId: entry.signalId ?? null });
}

export function listTrades(limit = 100): TradeLogEntry[] {
  return db.prepare(`SELECT * FROM trades ORDER BY createdAt DESC LIMIT ?`).all(limit) as TradeLogEntry[];
}

export function logSignal(signal: CombinedSignal): number {
  const result = db
    .prepare(`INSERT INTO signals (symbol, action, confidence, payload, generatedAt) VALUES (?, ?, ?, ?, ?)`)
    .run(signal.symbol, signal.action, signal.confidence, JSON.stringify(signal), signal.generatedAt);
  return Number(result.lastInsertRowid);
}

export function listRecentSignals(limit = 50) {
  return db.prepare(`SELECT * FROM signals ORDER BY generatedAt DESC LIMIT ?`).all(limit);
}

export function getSignalById(id: number): CombinedSignal | null {
  const row = db.prepare(`SELECT payload FROM signals WHERE id = ?`).get(id) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as CombinedSignal) : null;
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

export function listWeightsHistory(limit = 20): StrategyWeights[] {
  const rows = db.prepare(`SELECT payload FROM weights_history ORDER BY version DESC LIMIT ?`).all(limit) as Array<{
    payload: string;
  }>;
  return rows.map((r) => JSON.parse(r.payload) as StrategyWeights);
}

export function logRecalibrationRun(run: Omit<RecalibrationRun, 'id'>): RecalibrationRun {
  const result = db
    .prepare(
      `INSERT INTO recalibration_runs (ranAt, roundTripsConsidered, baselineVersion, baselineScore, candidateVersion, candidateScore, promoted, notes)
       VALUES (@ranAt, @roundTripsConsidered, @baselineVersion, @baselineScore, @candidateVersion, @candidateScore, @promoted, @notes)`
    )
    .run({
      ...run,
      candidateVersion: run.candidateVersion ?? null,
      candidateScore: run.candidateScore ?? null,
      promoted: run.promoted ? 1 : 0
    });
  return { id: Number(result.lastInsertRowid), ...run };
}

export function listRecalibrationRuns(limit = 20): RecalibrationRun[] {
  const rows = db.prepare(`SELECT * FROM recalibration_runs ORDER BY ranAt DESC LIMIT ?`).all(limit) as Array<
    Omit<RecalibrationRun, 'promoted'> & { promoted: number }
  >;
  return rows.map((r) => ({ ...r, promoted: Boolean(r.promoted) }));
}

export function listWatchlist(): WatchlistEntry[] {
  return db.prepare(`SELECT symbol, exchange, displayName, assetType FROM watchlist ORDER BY symbol`).all() as WatchlistEntry[];
}

export function addWatchlistEntry(entry: WatchlistEntry) {
  db.prepare(
    `INSERT OR REPLACE INTO watchlist (symbol, exchange, displayName, assetType, addedAt) VALUES (@symbol, @exchange, @displayName, @assetType, @addedAt)`
  ).run({ ...entry, addedAt: new Date().toISOString() });
}

export function removeWatchlistSymbol(symbol: string): boolean {
  const result = db.prepare(`DELETE FROM watchlist WHERE symbol = ?`).run(symbol);
  return result.changes > 0;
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

export function getActiveStrategyId(): PatternStrategyId {
  return (getAppState('active_pattern_strategy') as PatternStrategyId | null) ?? DEFAULT_STRATEGY_ID;
}

export function setActiveStrategyId(id: PatternStrategyId) {
  setAppState('active_pattern_strategy', id);
}

export function listStrategies(): StrategyDefinition[] {
  return db.prepare(`SELECT * FROM strategy_definitions ORDER BY createdAt`).all() as StrategyDefinition[];
}

export function getStrategy(id: string): StrategyDefinition | null {
  return (db.prepare(`SELECT * FROM strategy_definitions WHERE id = ?`).get(id) as StrategyDefinition | undefined) ?? null;
}

/** Insert-or-update by id. Caller (server.ts) is responsible for validating entryExpr/exitExpr compile before this is ever called. */
export function saveStrategy(def: StrategyDefinition) {
  db.prepare(
    `INSERT OR REPLACE INTO strategy_definitions (id, label, description, entryExpr, exitExpr, createdAt, updatedAt)
     VALUES (@id, @label, @description, @entryExpr, @exitExpr, @createdAt, @updatedAt)`
  ).run(def);
}

export function deleteStrategy(id: string): boolean {
  const result = db.prepare(`DELETE FROM strategy_definitions WHERE id = ?`).run(id);
  return result.changes > 0;
}
