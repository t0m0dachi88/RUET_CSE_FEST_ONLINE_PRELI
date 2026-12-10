# Night Watch — Idempotency & Event Persistence Design (Sprint 2)

## 1. Core Guarantees

The Idempotency module (`src/modules/idempotency/`) and Event Persistence service (`src/modules/events/persistence.service.js`) establish the foundation for safe at-least-once delivery under concurrent requests:

1. **Identity Key:** Every event is uniquely identified by `(session_id, seq)`.
2. **Canonical Payload Hashing (`src/utils/hash.js`):** `canonicalizeJson()` recursively sorts object keys while preserving array order and primitive types; `hashPayload()` computes a SHA-256 hex digest. Reordered JSON keys for the same logical payload produce identical hashes, while any changed value produces a distinct hash.
3. **Exact Replay:** Once a response is persisted in `responses`, any duplicate `(session_id, seq)` with a matching `payload_hash` returns the exact stored `{ statusCode, body }`.
4. **Payload Mismatch Detection:** Any `(session_id, seq)` whose `payload_hash` differs from an existing `responses` or `events` record immediately fails with `409 {"error":"PAYLOAD_MISMATCH"}`, even while the original event is still `PENDING`.
5. **Concurrent Reservation Safety:** `reserveSlot(event)` inserts a `PENDING` record into `events`, guarded by MongoDB's unique index `uniq_events_session_seq` (`{ session_id: 1, seq: 1 }`). Under concurrent identical requests, exactly **one** caller receives `{ outcome: 'RESERVED' }`; all competing callers hit MongoDB `E11000` and resolve to `REPLAY`, `PENDING_DUPLICATE`, or `409 PAYLOAD_MISMATCH`. Financial effects can therefore never be applied twice.

## 2. Pending Event Coordination (`createInFlightCoordinator`)

When a duplicate request arrives while the original `(session_id, seq)` is still `PENDING` (for example, buffered by the future out-of-order scheduler):

- `reserveSlot()` returns `{ outcome: 'PENDING_DUPLICATE', event, payloadHash, waitForResponse }`.
- The module **never invents a placeholder or premature HTTP 200 response** for a pending duplicate.
- The future Sprint 3 ordering processor can await `waitForResponse({ timeoutMs })`, which resolves automatically with the exact `{ statusCode, body }` as soon as `completeSlot()` commits the response and marks the event `PROCESSED`.

## 3. Event History Isolation for Future Feature Engine

- `events` documents explicitly track `status: 'PENDING' | 'PROCESSED'` and store lightweight lookup fields (`account_id`, `customer_id`, `device_id`, `card_id`, `counterparty_account_id`, `ts_date`).
- `EventPersistenceService.getProcessedHistory(sessionId, filters)` always enforces `{ session_id, status: 'PROCESSED' }` sorted by `seq: 1`.
- Invalid events (`400`) are never stored, and unprocessed `PENDING` events are never returned by historical queries.

## 4. Known Limitations (Sprint 2)

- **Single-Process In-Flight Coordinator:** `createInFlightCoordinator()` coordinates waiters inside a single Node.js process (sufficient for single-instance hackathon deployment). Multi-instance horizontal scaling would require polling `responses` or MongoDB Change Streams for cross-process `PENDING_DUPLICATE` wakeups.
- **No Ordering Queue Yet:** Out-of-order buffering, `gap_timeout_ms` timers, and `409 STALE_SEQ` handling are deferred to Sprint 3 (`src/modules/ordering/`).
- **Crash Recovery of Stuck `PENDING` Events:** Recovery semantics for a process crash between `reserveSlot()` and `completeSlot()` will be integrated alongside the Sprint 3 ordering coordinator.


## Organizer clarification (10 Dec 2026)

Duplicate delivery identity is `(session_id, seq, payload)` with the root-level `received_at` field ignored. All other payload fields remain part of the canonical SHA-256 hash. A changed `received_at` alone replays the original response; any other payload difference returns `409 PAYLOAD_MISMATCH`.
