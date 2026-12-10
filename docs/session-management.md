# Night Watch — Session Management Design (Sprint 2)

## 1. Responsibilities

The Sessions module (`src/modules/sessions/`) manages isolated per-night lifecycles (`session_id`):

- **`SESSION_START`:** Persists session configuration (`night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`), stores non-AST ruleset metadata, initializes sequence tracking state, bulk-inserts all accounts from `config.accounts` with opening balances, stores the processed `SESSION_START` event, and stores the exact response inside a single MongoDB transaction.
- **`SESSION_END`:** Validates that `session_id` exists (`400 UNKNOWN_SESSION` otherwise), transitions session status from `ACTIVE` to `ENDED` with `ended_at`, and persists the `SESSION_END` event and `200 ACK` response atomically.
- **Session Lookup & Isolation:** Exposes `getSession`, `requireSession`, `getSessionStatus`, `getSessionAccounts`, and `getAccount`. Every repository query filters by `session_id`, allowing multiple concurrent sessions with overlapping `account_id`, `customer_id`, and `seq` values without interference.

## 2. Duplicate & Failure Semantics

- **Duplicate `SESSION_START` (same payload):** Returns the exact stored response (`200 ACK` or `422 COMPILATION_FAILED`) via the Idempotency module without recreating the session or accounts.
- **Duplicate `SESSION_START` (different payload):** Returns `409 {"error":"PAYLOAD_MISMATCH"}`.
- **Initialization Failure:** If any step inside the `SESSION_START` transaction throws (e.g., account insertion failure), `transactionManager.withTransaction()` aborts the transaction so no partial session or orphan account records remain committed.

## 3. Rule Engine Integration Boundary

- `createSessionService()` accepts an optional injectable `ruleEngineAdapter` (defaulting to `null`).
- The provisional boundary in `src/modules/rules/` and `docs/rule-engine-boundary.md` is **unchanged**.
- When no adapter is injected, `SESSION_START` persists raw ruleset metadata (`version`, `default`, `rule_count`) and returns `200 ACK` without compiling rules.
- When a test double or future approved adapter returns `{ ok: false }` during `SESSION_START`, the session and accounts are still initialized with `compiled: false` and `422 {"error":"COMPILATION_FAILED"}` is stored under `seq = 1` per Rule Language §1.8.

## 4. Known Limitations (Sprint 2)

- `RULES_UPDATE` activation and runtime event sequencing (`seq = 2..N-1`) are deferred to Sprint 3+.
- Events arriving after `SESSION_END` are not yet rejected by the ordering processor (ordering/stale-sequence logic belongs to Sprint 3).
- `SESSION_START` does not yet hydrate an in-memory session cache; reads go directly to MongoDB repositories.
