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

## "Continuously learns and improves" — design intent, NOT YET BUILT

This was explicitly discussed and deferred, not forgotten. The design we
agreed on, to avoid the known failure mode of a bot that quietly drifts
into bad behavior by updating itself on every trade:

- Log every signal and every trade outcome (already done —
  `store/store.ts`'s `signals` and `trades` tables).
- On a **fixed cadence** (e.g. weekly), a separate job reviews logged
  outcomes and proposes adjustments to `strategy/signalEngine.ts`'s
  `defaultWeights` (currently static: `patternWeight`, `newsWeight`,
  `buyConfidenceThreshold`, `sellConfidenceThreshold`).
- Any recalibrated weights get **backtested against logged history first**
  and are only promoted to live use if they clear a performance bar —
  never applied live untested.
- This keeps the learning loop auditable (you can always see *why* the
  weights changed) instead of a black box silently rewriting its own risk
  appetite.

**This is the natural next thing to build.** It needs some real paper-trading
history logged first to be meaningful (the `weights_history` table in
`store/store.ts` already exists and is ready for this).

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
- Weekly weight-recalibration job (see above).
- Real credentials have never been tested (no Saxo/Finnhub/Anthropic keys
  were available in the Cowork sandbox) — the OAuth flow, real order
  placement, and real news fetch are written against documented API shapes
  but unexercised against live endpoints. Treat first real-credential runs
  as integration testing, not "it'll just work."
- Pattern detection (`strategy/patterns.ts`) is intentionally minimal
  (SMA10/30 crossover + RSI) — a legible starting point the user should
  expect to iterate on, not a validated strategy.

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
