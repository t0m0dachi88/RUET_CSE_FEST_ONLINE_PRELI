# Night Watch — Core Backend

Core backend service for the **Night Watch** real-time banking fraud detection API (RUET CSE Fest 2K27 AI Hackathon — Preliminary Round).

> **Project Status (Sprint 1 — Foundation Only)**
> This repository currently contains the Sprint 1 backend scaffold: Express 5 HTTP setup, `GET /health`, a clearly marked `POST /decide` placeholder (`501 NOT_IMPLEMENTED`), MongoDB Atlas driver lifecycle with startup verification and graceful shutdown, modular domain boundaries, and automated tests.
>
> It is **not** competition-ready yet. Rule parsing/evaluation, event sequencing, idempotency, ledger mechanics, and database schemas are intentionally excluded from Sprint 1.

## Technology Stack

- **Runtime:** Node.js LTS (`>=20.0.0`, ES Modules)
- **Web Framework:** Express 5
- **Database:** MongoDB Atlas via the official `mongodb` Node.js driver
- **Validation:** AJV
- **Date/Time:** Luxon (`Asia/Dhaka` / `UTC+06:00` helpers)
- **Logging:** Pino (structured JSON logs with credential redaction)
- **Configuration:** `dotenv`
- **Testing:** Vitest + Supertest

## Project Structure

```text
.
├── docs/
│   ├── architecture.md            # Core architecture & pending decisions
│   └── rule-engine-boundary.md    # Provisional Rule Engine integration boundary
├── src/
│   ├── app.js                     # Express application factory
│   ├── server.js                  # Server bootstrap & graceful shutdown
│   ├── config/env.js              # Environment loading & AJV validation
│   ├── db/mongo.js                # MongoDB Atlas connection lifecycle
│   ├── routes/                    # /health and /decide route definitions
│   ├── controllers/               # Thin route controllers
│   ├── middleware/                # Request logging, JSON validation, 404 & error handlers
│   ├── modules/                   # Core domain module boundaries (Sprint 1 placeholders)
│   │   ├── sessions/
│   │   ├── events/
│   │   ├── ordering/
│   │   ├── idempotency/
│   │   ├── ledger/
│   │   ├── analysts/
│   │   └── rules/                 # Placeholder only (Rule Engine boundary)
│   ├── repositories/              # Database repository boundary (no schemas/indexes yet)
│   └── utils/                     # Logger, errors, Luxon time helper, AJV factory
├── tests/
│   ├── unit/                      # Offline unit tests
│   ├── integration/               # Offline Express + Supertest HTTP tests
│   ├── atlas/                     # Live MongoDB Atlas tests (separated from offline suite)
│   └── mocks/                     # Provisional test-only mocks
├── .env.example
├── .gitignore
└── package.json
```

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env` and fill in your MongoDB Atlas connection string:

```bash
cp .env.example .env
```

Never commit `.env` or hardcode credentials in source code.

### Required & Optional Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MONGODB_URI` | Yes (runtime & Atlas tests) | — | MongoDB Atlas connection string (`mongodb+srv://...` or `mongodb://...`) |
| `MONGODB_DB_NAME` | No | `night_watch` | Target MongoDB database name |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `HOST` | No | `0.0.0.0` | Bind host for HTTP server |
| `PORT` | No | `3000` | HTTP listening port (`0` allowed for ephemeral test ports) |
| `LOG_LEVEL` | No | `info` | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `JSON_BODY_LIMIT` | No | `1mb` | Max JSON request payload size |
| `SHUTDOWN_TIMEOUT_MS` | No | `10000` | Max ms to drain active HTTP connections during graceful shutdown |
| `MONGODB_CONNECT_TIMEOUT_MS` | No | `10000` | MongoDB socket connection timeout (ms) |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | No | `5000` | MongoDB server selection timeout (ms) |
| `MONGODB_MAX_POOL_SIZE` | No | `20` | MongoDB connection pool maximum size |
| `MONGODB_MIN_POOL_SIZE` | No | `0` | MongoDB connection pool minimum size |
| `RUN_ATLAS_TESTS` | No | `false` | Must be `true` to execute live Atlas tests in `tests/atlas/` |

## Running the Service

```bash
# Production start (connects & pings MongoDB Atlas before listening)
npm start

# Development mode with Node's native file watcher
npm run dev
```

## Endpoints (Sprint 1)

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/health` | Returns HTTP `200` with exact JSON `{"status":"ok"}` |
| `POST` | `/decide` | Validates JSON object body (`400 {"error":"MALFORMED_JSON"}` on invalid/non-object JSON), otherwise returns `501 {"error":"NOT_IMPLEMENTED","placeholder":true,...}` |

> **API Access Policy:** Grader-facing endpoints (`GET /health`, `POST /decide`) intentionally do **not** require JWTs, API keys, cookies, or user authentication middleware, keeping strict compatibility with the official competition contract. Security is enforced via `session_id` isolation, domain/event validation, idempotency, environment-managed Atlas credentials, and HTTPS deployment.

## Running Tests

Offline tests and live MongoDB Atlas tests are strictly separated:

```bash
# Run all offline unit + HTTP integration tests (no live Atlas required)
npm test
# or explicitly:
npm run test:offline

# Watch mode for offline tests
npm run test:watch

# Run live MongoDB Atlas connectivity tests (requires RUN_ATLAS_TESTS=true and valid MONGODB_URI in .env)
npm run test:atlas
```

## Architecture & Integration Docs

- [Core Architecture Notes](docs/architecture.md)
- [Provisional Rule Engine Integration Boundary](docs/rule-engine-boundary.md)
