# Night Watch — MongoDB Data Model (Sprint 2)

> **Scope:** Sprint 2 core persistence model using the official `mongodb` Node.js driver (MongoDB Atlas). Financial ledger fields (`frozen`, holds/reservations), compiled rule AST storage, and analyst hold counters are intentionally deferred to Sprint 3+.

## 1. Collections Overview

Sprint 2 introduces **four** collections, strictly scoped by `session_id`:

1. `sessions` — Per-session lifecycle state, configuration, ruleset metadata, and sequence tracking metadata.
2. `accounts` — Per-session account records initialized from `SESSION_START.config.accounts`.
3. `events` — Valid incoming events with original payload, canonical payload hash, and `PENDING` / `PROCESSED` lifecycle status.
4. `responses` — Exact stored HTTP status code and JSON response body keyed by `(session_id, seq)` for deterministic idempotent replay.

---

## 2. Collection Schemas & Indexes

### 2.1 `sessions`

| Field | Type | Description |
| --- | --- | --- |
| `session_id` | `string` | Unique session identifier (one simulated night). |
| `status` | `'ACTIVE' \| 'ENDED'` | Current session lifecycle status. |
| `config` | `object` | Persisted `night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`. |
| `ruleset_metadata` | `object` | Non-AST metadata: `version`, `default_decision`, `default_reason`, `rule_count`, `compiled`, `updated_at_seq`. |
| `sequence_state` | `object` | Per-session `last_processed_seq` and `next_expected_seq`. |
| `started_at` | `Date` | Parsed `SESSION_START.ts` UTC timestamp. |
| `ended_at` | `Date \| null` | Parsed `SESSION_END.ts` UTC timestamp (`null` while active). |
| `created_at` / `updated_at` | `Date` | Audit timestamps. |

**Indexes:**
- `uniq_sessions_session_id`: `{ session_id: 1 }` (`unique: true`)
- `idx_sessions_status`: `{ status: 1 }`

---

### 2.2 `accounts`

| Field | Type | Description |
| --- | --- | --- |
| `session_id` | `string` | Owning session identifier. |
| `account_id` | `string` | Account identifier (`A-...`) from `config.accounts`. |
| `customer_id` | `string` | Customer identifier (`C-...`). |
| `opening_balance` | `integer` | Opening balance in whole Taka from `SESSION_START`. |
| `balance` | `integer` | Current balance (initialized to `opening_balance`; Sprint 3 ledger will mutate). |
| `created_at` / `updated_at` | `Date` | Audit timestamps. |

**Indexes:**
- `uniq_accounts_session_account`: `{ session_id: 1, account_id: 1 }` (`unique: true`) — prevents duplicate account records within a session while allowing the same `account_id` across independent sessions.
- `idx_accounts_session_customer`: `{ session_id: 1, customer_id: 1 }`

---

### 2.3 `events`

| Field | Type | Description |
| --- | --- | --- |
| `session_id` | `string` | Owning session identifier. |
| `seq` | `integer` | Sequence number (`1..N`). |
| `type` | `string` | Official Night Watch event type. |
| `ts` | `string` | Original `YYYY-MM-DDTHH:MM:SS+06:00` event timestamp string. |
| `ts_date` | `Date` | Parsed UTC `Date` for range queries. |
| `received_at` | `string` | Original `received_at` timestamp string. |
| `status` | `'PENDING' \| 'PROCESSED'` | Distinguishes queued/in-flight events from finalized history. |
| `payload_hash` | `string` | SHA-256 hex digest of canonical JSON payload. |
| `payload` | `object` | Exact preserved original event JSON payload. |
| `account_id`, `customer_id`, `device_id`, `card_id`, `counterparty_account_id` | `string \| null` | Lightweight nullable lookup keys for future Feature Engine queries. |
| `created_at` / `processed_at` | `Date \| null` | Persistence and completion timestamps. |

**Indexes:**
- `uniq_events_session_seq`: `{ session_id: 1, seq: 1 }` (`unique: true`) — prevents duplicate sequence records and enforces atomic idempotency reservation.
- `idx_events_session_status_seq`: `{ session_id: 1, status: 1, seq: 1 }` — ordered processed history per session.
- `idx_events_session_status_ts_seq`: `{ session_id: 1, status: 1, ts_date: 1, seq: 1 }` — windowed history queries for future Feature Engine.
- `idx_events_session_status_account_ts`: `{ session_id: 1, status: 1, account_id: 1, ts_date: 1 }`
- `idx_events_session_status_customer_ts`: `{ session_id: 1, status: 1, customer_id: 1, ts_date: 1 }`

---

### 2.4 `responses`

| Field | Type | Description |
| --- | --- | --- |
| `session_id` | `string` | Owning session identifier. |
| `seq` | `integer` | Sequence number (`1..N`). |
| `payload_hash` | `string` | Canonical SHA-256 hash of the request payload that produced this response. |
| `status_code` | `integer` | Exact HTTP status code returned (e.g., `200`, `422`). |
| `body` | `object` | Exact HTTP JSON response body returned. |
| `created_at` | `Date` | Persistence timestamp. |

**Indexes:**
- `uniq_responses_session_seq`: `{ session_id: 1, seq: 1 }` (`unique: true`) — prevents duplicate response records within a session.

---

## 3. Transactions & Concurrency Decisions

- **Atomic Multi-Document Writes:** `createTransactionManager` wraps `client.startSession()` with snapshot read concern and majority write concern. `SESSION_START` writes `sessions`, `accounts`, `events`, and `responses` in one ACID transaction; any failure aborts and rolls back all four collections. `SESSION_END` and `IdempotencyService.completeSlot()` similarly commit state transitions + response persistence atomically.
- **MongoDB Uniqueness as Final Safeguard:** Even under concurrent bursts, unique indexes on `sessions(session_id)`, `accounts(session_id, account_id)`, `events(session_id, seq)`, and `responses(session_id, seq)` guarantee single-writer correctness (`E11000` caught cleanly and resolved via idempotency).

## 4. Known Limitations (Sprint 2)

- **Replica Set Requirement for Transactions:** MongoDB multi-document transactions require a replica set (standard on MongoDB Atlas); standalone single-node local `mongod` without replica set initialization will reject transactions.
- **Deferred Collections / Fields:** Holds, account freeze flags, confirmed-fraudster registries, hourly analyst capacity counters, and compiled ruleset storage are deferred to Sprint 3+.
- **Event Retention:** No TTL index is added yet because nights must remain queryable throughout evaluation.
