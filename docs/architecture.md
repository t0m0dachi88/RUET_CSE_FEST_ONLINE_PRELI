# Night Watch Core Backend — Architecture Notes (Sprint 1)

> **Status:** Sprint 1 Foundation only. Core financial processing, event sequencing, idempotency, analyst capacity, and Rule Engine integration are intentionally unimplemented pending subsequent sprint reviews.

## 1. Architectural Goals

1. **Decouple Core Backend from the Rule Engine:** Keep HTTP ingress, session isolation, ordering, idempotency, ledger mechanics, and analyst workflow cleanly separated from natural-language rule compilation and evaluation.
2. **Thin HTTP Layer:** Routes bind middleware and delegate to thin controllers; future domain services will own business logic, while repositories own MongoDB persistence.
3. **Explicit Lifecycle & Reliability:** Verify MongoDB Atlas connectivity before accepting HTTP traffic and drain connections cleanly on `SIGINT`/`SIGTERM`.
4. **Zero Speculative Schemas or Logic:** No MongoDB schemas, collection definitions, or indexes are created until the data-model review is approved.

## 2. Layering & Directory Structure

```text
src/
├── app.js                 # Express 5 application factory (testable without opening a port)
├── server.js              # Process entrypoint, startup DB verification, graceful shutdown
├── config/
│   └── env.js             # dotenv + AJV-validated environment config & URI credential redaction
├── db/
│   └── mongo.js           # Official MongoDB Node.js Driver lifecycle manager
├── routes/                # Express routers (/health, /decide)
├── controllers/           # Thin HTTP controllers
├── middleware/            # Structured Pino request logging, JSON object check, 404, error handler
├── modules/               # Core domain boundaries (Sprint 1 placeholders)
│   ├── sessions/          # Per-session lifecycle & isolation
│   ├── events/            # Event schema validation & routing
│   ├── ordering/          # Per-session seq ordering & gap timeout handling
│   ├── idempotency/       # Duplicate seq replay & payload mismatch detection
│   ├── ledger/            # Account balances, holds, freezes, money movements
│   ├── analysts/          # Hourly hold capacity & analyst verdict application
│   └── rules/             # PROVISIONAL Rule Engine integration boundary (placeholder only)
├── repositories/          # Database access layer boundary (no schemas/indexes yet)
└── utils/                 # Shared logger, Luxon time helpers, AJV factory, AppError
```

## 3. Request Lifecycle (Sprint 1)

1. `requestLogger` attaches a correlation `x-request-id` header and child Pino logger (`req.log`).
2. `express.json` parses JSON payloads up to `JSON_BODY_LIMIT` and tracks non-empty JSON bodies.
3. `GET /health` immediately returns HTTP `200` with exact body `{"status":"ok"}`.
4. `POST /decide` passes through `requireJsonObject` (rejecting non-JSON, empty bodies, arrays, and primitives with `400 {"error":"MALFORMED_JSON"}`) and reaches the Sprint 1 placeholder controller (`501 {"error":"NOT_IMPLEMENTED", ...}`).
5. `notFoundHandler` maps unmatched routes to `404 {"error":"NOT_FOUND"}`.
6. `errorHandler` normalizes JSON syntax errors to `400 {"error":"MALFORMED_JSON"}`, logs operational and unexpected errors with Pino, and never exposes internal stack traces or secrets.

## 4. Database Lifecycle (MongoDB Atlas)

- Built strictly on the official `mongodb` Node.js driver (no Mongoose, no Redis).
- Uses Stable API v1 (`ServerApiVersion.v1`) and environment-configured pool/timeout settings.
- `startServer()` calls `db.connect()`, which opens the pool and executes `{ ping: 1 }` before binding the HTTP port.
- `shutdown()` stops accepting new HTTP connections, drains active connections up to `SHUTDOWN_TIMEOUT_MS`, and closes the MongoDB client cleanly.
- Credentials in `MONGODB_URI` are redacted before any log entry is emitted.

## 5. Security & Access Model (No Traditional User Authentication)

Night Watch is an automated event-processing API consumed directly by the competition grader via `GET /health` and `POST /decide` — not a multi-user web application.

**Explicitly Excluded (Do Not Implement):**
- User registration or user login flows
- JWT authentication or API key gates on grader-facing endpoints (unless the official competition API contract explicitly changes)
- Session cookies
- Role-based access control (RBAC)
- Customer authentication middleware

**Required Controls Instead (across Sprint 1 and subsequent sprints):**
- Simulated banking session isolation and management keyed by `session_id`
- Account existence and session ownership validation (`UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`)
- Customer/account consistency validation
- Strict event schema and payload validation (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`)
- Idempotency and duplicate request protection (`PAYLOAD_MISMATCH`, `STALE_SEQ`)
- Secure MongoDB Atlas credential management via environment variables with log redaction (implemented in Sprint 1)
- Public HTTPS deployment for evaluation

## 6. Pending Architectural Approvals

The following items are intentionally deferred for team review before Sprint 2+:
- MongoDB collection names, document schemas, and indexing strategy (data-model review).
- Concurrency control strategy for per-session sequencing and atomic ledger mutations (in-memory coordination vs MongoDB transactions/locks).
- Final Rule Engine contract (compile/evaluate signatures, fact/feature ownership, and `COMPILATION_FAILED` error propagation).
