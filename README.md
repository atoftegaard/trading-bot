# Trading bot (starter build)

A long-only, no-leverage, no-shorting stock trading bot: pattern-detection
(technical indicators) + AI-read news sentiment, with a Node/Express backend
and an Angular dashboard. Ships in **paper mode by default** - it does not
place real trades until you deliberately change that (see "Going live"
below, and please read it before you do).

## What's actually here right now

This is a working skeleton, not a finished, battle-tested trading system.
Everything runs end-to-end today with **zero configuration**, using
synthetic demo price/news data, so you can see the whole pipeline (fetch ->
detect pattern -> read news -> AI judges it -> combine into a signal ->
risk-check -> paper-fill -> log) work before wiring up any real accounts or
API keys. As you add real credentials (see below), it automatically
switches from demo data to the real thing, symbol by symbol.

What's real and tested:
- The risk manager (position sizing, no-shorting guard, daily loss limit,
  max open positions) - verified against direct buy/sell/short-attempt
  scenarios.
- The paper-trading ledger (local SQLite: cash, positions, realized P&L) -
  verified for buy, sell, and P&L accounting.
- The Angular dashboard talks to the backend API and builds cleanly.

What's a placeholder you should expect to improve, not blindly trust:
- The technical pattern detector (`backend/src/strategy/patterns.ts`) is
  intentionally simple (SMA10/30 crossover + RSI) - a legible starting
  point, not a strategy known to be profitable.
- The AI news analysis (`backend/src/ai/newsAnalyzer.ts`) is real (calls
  Claude), but its prompt and scoring are a first pass - watch its
  `reasoning` output in the trade log and tune it.
- The "continuous learning" piece described in our conversation (periodic
  recalibration of strategy weights from logged outcomes) is **not yet
  built** - `strategy_weights` are currently static (see
  `strategy/signalEngine.ts`'s `defaultWeights`). This is the natural next
  thing to add once you have some paper-trading history logged.

## Architecture

```
backend/   Node + TypeScript + Express
  src/broker/saxoClient.ts     Saxo Bank OpenAPI (prices, orders, OAuth)
  src/data/marketData.ts       price fetch (falls back to synthetic demo data)
  src/data/newsClient.ts       news fetch + keyword-fallback sentiment
  src/ai/newsAnalyzer.ts       Claude reads the news and judges it (the "AI")
  src/strategy/patterns.ts     technical pattern detection
  src/strategy/signalEngine.ts combines pattern + news into buy/sell/hold
  src/risk/riskManager.ts      position sizing, no-shorting, loss limits
  src/engine/tradingCycle.ts   orchestrates one full cycle
  src/store/                   SQLite: trade log, signal log, paper ledger
  src/scheduler/                node-cron loop (for running on your machine)
  src/server.ts                Express API the dashboard talks to

frontend/  Angular dashboard (status, positions, trade log, kill switch)
```

Everything, including the paper-trading ledger, lives in one SQLite file
(`backend/trading-bot.db`) created automatically next to the backend code.

## Running it locally (Mac or Windows/PC - both are supported)

Requires Node.js 18+ (you have Node 22, which is fine) on whichever machine
you run it on.

```bash
cd backend
npm install
cp .env.example .env      # leave everything blank at first - demo mode works with no keys
npm run cycle:once        # sanity check: runs one cycle, prints the result, no server needed
npm run dev                # starts the API + cron scheduler on http://localhost:4000
```

In a second terminal:

```bash
cd frontend
npm install
npm start                  # Angular dev server, http://localhost:4200
```

Open `http://localhost:4200`. You should see paper mode, AI OFF (until you
add an Anthropic key), and a "Run trading cycle now" button. This works
identically on macOS and Windows - nothing here is platform-specific.

## Adding real data, in order of easiest-to-hardest

1. **AI news analysis** (recommended first step - biggest quality jump for
   least setup): get a key from https://console.anthropic.com, put it in
   `.env` as `ANTHROPIC_API_KEY`. Restart the backend. The dashboard's "AI
   news analysis" pill flips to ON, and trade log entries start including
   Claude's actual reasoning about each stock's news.
2. **Real news**: get a free key from https://finnhub.io, put it in
   `.env` as `NEWS_API_KEY`. Now Claude is reading real headlines instead
   of synthetic demo ones.
3. **Real prices + order execution (Saxo Bank)**:
   - Register a developer app at https://www.developer.saxo (start in the
     "Simulation" environment - no funded account needed).
   - Put `SAXO_CLIENT_ID` / `SAXO_CLIENT_SECRET` in `.env`.
   - With the backend running, visit `http://localhost:4000/auth/saxo/login`
     in a browser once, log in, and copy the refresh token it shows you
     into `.env` as `SAXO_REFRESH_TOKEN`. Restart the backend.
   - Note: even with Saxo wired up, `TRADING_MODE=paper` (the default)
     keeps using the local SQLite paper ledger for fills - it does **not**
     place real Saxo orders. This is deliberate; see "Going live" below.

## Adjusting the watchlist and risk limits

- Watchlist: `backend/src/config/watchlist.ts`. Keep it short while
  testing - every symbol costs one price call, one news call, and one AI
  call per cycle.
- Risk limits: `.env` (`MAX_POSITION_PCT_OF_EQUITY`, `MAX_DAILY_LOSS_PCT`,
  `MAX_OPEN_POSITIONS`) - enforced in `src/risk/riskManager.ts`.
- Cycle frequency: `.env`'s `CRON_SCHEDULE` (cron syntax), read by
  `src/scheduler/localScheduler.ts`. Default is every 15 minutes, weekdays,
  08:00-22:00 UTC - narrow this to your target exchange's real hours once
  you've picked one.

## Kill switch

`POST /api/kill-switch { "on": true }` (or the dashboard button) blocks all
new trades immediately, regardless of what any signal says. Existing
positions are untouched - it only stops new buys/sells. Good habit: engage
it before making any code changes, disengage after confirming things look
right.

## Going live (read this before you ever do it)

This scaffold defaults to paper trading everywhere on purpose. Going live
requires deliberately changing **both** `TRADING_MODE=live` and
`SAXO_ENVIRONMENT=live` in `.env` - the code checks both independently
(`src/config/env.ts`'s `isLiveTrading`, re-checked again in
`src/broker/saxoClient.ts`'s `placeMarketOrder`) specifically so that a
single typo can't accidentally send a real order.

Before doing that:
- Run in paper mode for long enough to actually trust the strategy - weeks,
  not hours.
- Read every line of `riskManager.ts` yourself and make sure the limits
  match how much you're actually willing to lose.
- Understand that nothing here - or anywhere - guarantees profitability;
  pattern-matching and news-driven strategies are genuinely hard to keep
  profitable after costs, and an autonomous bot can lose money quickly if
  the risk limits are wrong.
- You (not this code) are responsible for whatever tax/reporting
  obligations trading through your Saxo account creates.

## Suggested next steps

1. Watch it run in paper mode for a while and read the trade log's
   `reasoning` column - that's Claude's and the pattern detector's actual
   rationale for every decision, in plain English.
2. Add the weekly-retraining piece: a scheduled job that looks at
   `store.listTrades()` outcomes and adjusts `signalEngine.ts`'s
   `defaultWeights`, always evaluated against backtested history before
   being promoted - ask your AI pairing partner to build this once you
   have a few weeks of paper trades logged.
3. Once you're happy with local testing, we can talk about deploying the
   backend as a scheduled Firebase Cloud Function (same trading-cycle code,
   different trigger) and the Angular app to Firebase Hosting, so it runs
   without your machine needing to stay on.
