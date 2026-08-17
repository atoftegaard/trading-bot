# Context from the Cowork session that built this

This project was scaffolded in a Claude (Cowork) conversation, not in Claude
Code itself. This file is a distilled record of that conversation — the
requirements, decisions, rejected alternatives, and open threads — so a
fresh Claude Code session in this repo has the same context the Cowork
session did, without you having to re-explain it. **Read this before making
changes.**

## The original ask

An autonomous, 24/7 stock day-trading bot that:
- Buys and sells based on **pattern matching** (technical analysis) and
  **monitoring company news sources**.
- **Continuously learns and improves** its trading decisions over time.
- Never uses **shorts, futures, or any leverage/gearing** — long-only,
  cash-funded only. This constraint is non-negotiable and is enforced in
  multiple independent places in the code (see "Safety architecture"
  below), deliberately redundant on purpose.

The user (Andreas) is based in Denmark (Europe/Copenhagen), not the US, so
US-specific advice (Alpaca, PDT rule, etc.) mostly doesn't apply.

## Path we took, and what we rejected along the way

1. **First proposal: QuantConnect + Interactive Brokers.** Researched and
   recommended, because QuantConnect hosts algorithms in the cloud
   (genuinely 24/7 without self-hosting) and IBKR is well-established for
   algo trading. **Rejected by the user**: too expensive for testing
   purposes. This is why the project is a custom app instead of a
   platform.

2. **User's actual request: a custom Angular + Node app**, hosted either on
   Firebase or on their own machine ("has to work both places" — a Mac now,
   a PC/Windows machine later — so nothing platform-specific is allowed
   anywhere in the codebase).

3. **Broker research for the custom-app path:**
   - **Saxo Bank OpenAPI** — chosen. Pure REST (no local gateway process to
     babysit), Danish-headquartered, free simulation/demo environment that
     needs no funded account, supports certificate-based server-to-server
     auth which is a much better fit for an unattended bot than IBKR's
     Client Portal Web API (which needs a browser-authenticated local
     gateway process with periodic re-login — real friction for headless
     operation).
   - **Interactive Brokers** — considered, not chosen, for the reason above.
     Still a reasonable fallback if Saxo's OpenAPI turns out to have
     dealbreakers in practice.
   - **Alpaca** — checked; has a European entity in beta
     (docs.alpaca.markets/eu) but country-by-country availability isn't
     published, so it was a "maybe" not a "yes" and wasn't pursued further.

4. **Hosting research:**
   - **Firebase**: Cloud Functions (2nd gen) + Cloud Scheduler can run the
     trading cycle on a schedule without a self-hosted server, and Firebase
     Hosting/Firestore are effectively free at this scale. Caveat found
     during research: scheduled functions **require the Blaze (pay-as-you-go)
     plan**, not the free Spark plan — but actual cost is negligible
     (~$0.10/month per scheduler job beyond 3 free, function invocations
     well within free-tier volume for a bot polling every 15 min).
   - **Local (Mac/PC)**: free, simplest to iterate on, chosen as the
     starting point. The user explicitly said this needs to work on both
     their Mac (now) and a PC (later) — hence a plain cross-platform Node
     process (`node-cron`), no OS-specific code anywhere.
   - Decision: **start local, keep the door open to migrating to Firebase
     later** without a rewrite. This is why `engine/tradingCycle.ts` has no
     hosting-specific code in it — it's called identically by the local
     cron scheduler today and could be called by a Firebase Function later.

5. **Important correction mid-build**: the user caught that the first pass
   of the backend didn't actually have any real AI in it — the "news
   monitoring" was a crude keyword-counting sentiment scorer
   (`POSITIVE_WORDS` / `NEGATIVE_WORDS` lists), which isn't AI and isn't
   good enough to judge relevance or nuance in real news. **This was a
   legitimate gap, not a misunderstanding** — it's now fixed:
   `backend/src/ai/newsAnalyzer.ts` sends each symbol's batched headlines to
   Claude (Anthropic API) and asks it to judge sentiment, materiality, and
   relevance, with the reasoning captured in plain English and surfaced in
   the trade log. The keyword scorer still exists only as a fallback for
   when no `ANTHROPIC_API_KEY` is configured, and it's clearly flagged as a
   fallback everywhere it's used (dashboard pill, trade log notes) rather
   than silently substituting for the real thing.

## Safety architecture (why it's built this way — do not casually relax this)

The "no leverage, no shorts, no futures" constraint is enforced
redundantly, not in just one place, because this is a system that will
eventually be given the ability to place real orders unattended:

- **Account structure**: recommended setup is a Saxo **cash account**
  (structurally blocks margin borrowing and short selling at the broker
  level — a code bug can't override this).
- **`risk/riskManager.ts`**: sells are only approved against an existing
  long position (`evaluateTrade` explicitly rejects a sell signal with no
  matching position — this is the no-shorting guard, and it's covered by a
  regression check during development). Buys are capped by
  `MAX_POSITION_PCT_OF_EQUITY` of equity and by available cash — never more
  than you have (no margin).
- **`config/env.ts`**: `isLiveTrading` requires **both**
  `TRADING_MODE=live` **and** `SAXO_ENVIRONMENT=live` to be true
  simultaneously — a single typo in one env var can't accidentally enable
  real trading.
- **`broker/saxoClient.ts`**: `placeMarketOrder` re-checks `isLiveTrading`
  itself, independent of any caller — so a bug anywhere else in the app
  can't cause a real order to be sent.
- **Kill switch**: `POST /api/kill-switch` / dashboard button blocks all new
  trades immediately regardless of signals, without touching open
  positions.

If you (or Claude Code) ever touch these files, preserve the redundancy —
it's intentional defense in depth, not accidental duplication.

## "Continuously learns and improves" — weekly recalibration job (built)

This was explicitly discussed and deferred in the original Cowork session,
then built in a later Claude Code session. The design we agreed on, to
avoid the known failure mode of a bot that quietly drifts into bad
behavior by updating itself on every trade:

- Log every signal and every trade outcome (`store/store.ts`'s `signals`
  and `trades` tables). Each filled trade now also stores the `signalId`
  of the signal that triggered it, so an entry decision can be replayed
  later against its exact original pattern/news inputs.
- On a **fixed cadence** (weekly, `RECALIBRATION_CRON_SCHEDULE` in
  `scheduler/localScheduler.ts`, default Sundays 23:00 server time), a
  separate job (`strategy/recalibration.ts`) reviews closed round trips and
  proposes adjustments to `strategy/signalEngine.ts`'s `defaultWeights`
  (`patternWeight`, `newsWeight`, `buyConfidenceThreshold`,
  `sellConfidenceThreshold`).
- Candidate weights are generated as a small local grid around the current
  weights (`strategy/backtester.ts`'s `generateCandidates`) — deliberately
  a bounded search, not a general optimizer, so results stay explainable in
  terms of the current weights.
- Every candidate is **backtested against logged history first**
  (`buildRoundTrips` + `scoreWeights` in `strategy/backtester.ts`, unit
  tested in `backtester.test.ts`): each historical round trip's original
  pattern/news signal is replayed through `combineSignal()` under the
  candidate weights, and if the candidate would still say "buy," that round
  trip's actual realized P&L counts toward the candidate's score. Trades a
  candidate would have skipped count as neither reward nor penalty. Only
  the entry decision is replayed this way — exits still use the real
  historical sell price, since we don't know what price a different sell
  threshold would have exited at.
- A candidate is only **promoted** (a new `weights_history` row, version
  incremented) if it beats the baseline score by
  `RECALIBRATION_IMPROVEMENT_MARGIN` (default 10%) *and* there are at least
  `MIN_ROUND_TRIPS_FOR_RECALIBRATION` (default 5) closed round trips to
  backtest against — never applied live untested, and never recalibrated
  off noise.
- Every run — promoted or not — is logged to a new `recalibration_runs`
  table (`store.logRecalibrationRun` / `listRecalibrationRuns`) with the
  baseline/candidate scores and a plain-English reason, so *why* the
  weights did or didn't change is always inspectable later. Surfaced on the
  dashboard's "Recalibration runs" card, and via `POST /api/recalibrate`
  for a manual trigger without waiting a week.
- This keeps the learning loop auditable instead of a black box silently
  rewriting its own risk appetite.

Known simplification worth revisiting once there's more real trading
history: round trips only exist for **paper trades** right now (the job
filters `mode === 'paper'`) — going live doesn't change the job itself, but
real Saxo fills would need the same `signalId` linkage before they'd feed
into it.

## Selectable pattern-matching strategies (built)

Originally a single hardcoded function (SMA10/30 crossover, falling back to
RSI). Now `strategy/patterns.ts` is a registry of six independent
strategies, picked at runtime via the dashboard's "Pattern strategy" card
(or `GET`/`POST /api/strategy`), persisted in `app_state` (same mechanism
as the kill switch):

- `sma_rsi_combined` (default) — the original combined logic, kept for
  continuity.
- `sma_crossover`, `rsi_reversal` — the same two ideas split apart so they
  can be evaluated independently.
- `macd_crossover` — MACD(12,26) line crossing its 9-period signal line.
- `bollinger_bands` — price closing outside a 20-period, 2-stddev band
  (mean reversion).
- `donchian_breakout` — close breaking the prior 20-bar high/low (trend
  following).

Each strategy is a pure `(candles) => PatternResult` function returning an
explicit `direction: -1 | 0 | 1` — `signalEngine.combineSignal()` just
reads that field now, instead of switch-matching on a hardcoded set of
`pattern.type` strings. That's *why* swapping strategies doesn't touch the
recalibration loop above: recalibration backtests candidate weight sets
against the `direction`/`strength` that was actually logged with each
round trip, never re-deriving it from raw candles or caring which strategy
produced it. Switching strategies takes effect on the next cycle; history
logged under a previous strategy stays in the round-trip pool recalibration
draws from (mixed-strategy history, which is fine for weight-tuning but
worth knowing about if you're trying to reason about *why* a particular
past trade fired).

**Explicitly not built**: recalibration does not (yet) try different
*strategies* against history and pick the best one — only weight-tuning
within whichever strategy is currently active. Auto-strategy-selection
would need raw candle history persisted (only the derived signal output is
logged today, not the OHLC that produced it), which is a bigger schema
change than this pass made.

## Current build status (as of hand-off)

Verified working (actually run, not just written):
- Full cycle runs end-to-end with zero config (synthetic demo data
  fallback), no crashes.
- Risk manager: buy sizing, sell-to-close, and short-sell rejection all
  verified against direct test scenarios.
- Paper-trading ledger: buy/sell/realized-P&L accounting verified correct.
- Backend API boots and all endpoints respond.
- Angular frontend builds cleanly and calls the backend API.

Explicitly NOT yet done:
- Real credentials have never been tested (no Saxo/Finnhub/Anthropic keys
  were available in the Cowork sandbox) — the OAuth flow, real order
  placement, and real news fetch are written against documented API shapes
  but unexercised against live endpoints. Treat first real-credential runs
  as integration testing, not "it'll just work."
- None of the six pattern-matching strategies (see "Selectable
  pattern-matching strategies" above) are validated as profitable — they're
  legible, correctly-implemented textbook technical indicators, not proven
  strategies.
- Auto-strategy-selection (recalibration trying different strategies
  against history, not just weights) — see the note above on why.

## Open threads / things to ask the user about if relevant

- Whether to proceed with Saxo Bank specifically once they've tried
  registering a developer account (URLs and general auth flow were
  researched, not hands-on verified against a live account).
- Whether/when to migrate hosting to Firebase (Blaze plan needs a card on
  file — user hasn't confirmed they're ready for that step).
- What "good enough to trust" looks like before ever flipping
  `TRADING_MODE=live` — no bar was agreed on in the Cowork conversation
  beyond "run in paper for weeks, not hours."

See `README.md` for setup/run instructions — this file is the "why," that
one is the "how."
