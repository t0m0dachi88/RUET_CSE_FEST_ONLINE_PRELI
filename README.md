# Night Watch — Core Backend

Backend service for the **Night Watch** real-time banking fraud-detection API (RUET CSE Fest 2K27 AI Hackathon).

## Current implementation status

The repository contains the core backend foundation and banking infrastructure:

- Express 5 API (`GET /health`, `POST /decide`).
- MongoDB Atlas integration using the official Node.js driver.
- Session lifecycle and per-session account initialization.
- AJV validation for all 15 official event types.
- Persistent event history and exact response replay.
- Idempotency and per-session event ordering.
- Out-of-order buffering, 1500 ms gap handling, stale-sequence detection and restart recovery.
- Ledger operations, reservations, internal transfers, account freezing and analyst verdict processing.
- A Rule Engine adapter boundary with support for pre-transaction ruleset compilation.

**The final natural-language Rule Engine is not yet integrated.** Until it is installed, valid security events, incoming credits and analyst verdicts are handled by the core backend. Money-out events that reach Rule Engine Step 4 and `RULES_UPDATE` return an explicit development `501 NOT_IMPLEMENTED` placeholder; they do not consume the sequence or change financial state. Do not submit this state as a completed competition service.

## Technology stack

- Node.js LTS (ES Modules)
- Express 5
- MongoDB Atlas (official `mongodb` driver)
- AJV
- Luxon (`Asia/Dhaka`)
- Pino
- Vitest + Supertest

## Project structure

```text
src/
  app.js
  server.js
  config/                  # Environment configuration
  db/                      # MongoDB lifecycle
  routes/ controllers/ middleware/
  modules/
    events/                # Validation, persistence, history reader
    sessions/              # Night/session lifecycle
    idempotency/            # Duplicate reservation and response replay
    ordering/               # Per-session sequencing, gap timers, recovery
    ledger/                 # Banking decision pipeline and money effects
    analysts/               # Hold capacity, verdicts, confirmed fraud payees
    rules/                  # Provisional Rule Engine boundary
  repositories/             # MongoDB collections and persistence
  services/                 # Core service composition and HTTP orchestration
tests/
  unit/ integration/ ordering/ ledger/ analysts/ atlas/ fixtures/ helpers/
docs/
```

## Setup

```bash
npm ci
cp .env.example .env
```

Set `MONGODB_URI` and, if needed, `MONGODB_DB_NAME` in `.env`. Never commit `.env` or share database credentials.

## Run

```bash
npm start
npm run dev
```

The production bootstrap connects to MongoDB, verifies indexes, recovers active sessions, and then starts listening.

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Returns HTTP 200 and `{"status":"ok"}` |
| POST | `/decide` | Receives every official Night Watch event type |

The grader-facing endpoints intentionally do not require JWT, API keys or user login. Session isolation and event/account validation are domain-level controls required by the competition contract.

## Tests

```bash
npm test
npm run test:offline
npm run test:atlas
```

Atlas tests require a replica-set-capable MongoDB Atlas URI and `RUN_ATLAS_TESTS=true`. A skipped Atlas suite is not evidence of live database verification.

## Engineering documents

- `docs/architecture.md`
- `docs/data-model.md`
- `docs/ordering-design.md`
- `docs/concurrency-design.md`
- `docs/recovery-design.md`
- `docs/ledger-design.md`
- `docs/analyst-processing.md`
- `docs/financial-state-transitions.md`
- `docs/rule-engine-boundary.md`


## Rule compiler configuration

For natural-language rule compilation, configure `GROQ_API_KEY` as the primary provider and `OPENROUTER_API_KEY` as the backup provider. The compiler validates all provider output locally before activating a ruleset. Without provider credentials, the included local fallback supports only a limited set of rule phrasings and is not sufficient for broad hidden-rule coverage. `OPENROUTER_SITE_URL` is optional; set it to the public URL of this deployed application for OpenRouter attribution. Never commit `.env`. Use `.env.example` as the template.


## Running tests

Run the offline application test suite (the Vitest config explicitly excludes dependency tests under `node_modules`):

```bash
npm test
```

Run organizer clarification/provider tests separately:

```bash
npm run test:organizer
```

Run live MongoDB Atlas integration tests (requires `RUN_ATLAS_TESTS=true` and `MONGODB_URI` in `.env`):

```bash
npm run test:atlas
```

Atlas tests use `vitest.atlas.config.js`, which is separate from the offline test configuration.
