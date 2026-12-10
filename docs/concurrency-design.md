# Night Watch — Concurrency & Locking Design (Sprint 3)

## 1. Per-Session Queue Architecture

`src/modules/ordering/session-queue.js` implements an independent FIFO async queue per `session_id` (`Map<sessionId, { tail, pendingCount }>`).

```mermaid
flowchart LR
    R1["Session S-1: seq 4"] --> Q1["SessionQueue('S-1') [Serial FIFO]"]
    R2["Session S-1: seq 3"] --> Q1
    R3["Session S-1: Gap Timer"] --> Q1
    R4["Session S-2: seq 2"] --> Q2["SessionQueue('S-2') [Serial FIFO]"]
    R5["Session S-2: seq 3"] --> Q2
    Q1 --> M1["Atomic MongoDB Tx (S-1)"]
    Q2 --> M2["Atomic MongoDB Tx (S-2)"]
```

### Core Guarantees
- **No Global Lock:** Independent sessions (`S-1`, `S-2`, ...) run concurrently without blocking each other.
- **Intra-Session Serialization:** All sequence admissions, buffered drains, and gap-timeout callbacks for the same `session_id` execute serially through `SessionQueue.enqueue(sessionId, fn)`.
- **Deadlock Prevention:** Waiting for a missing earlier event (`coordinator.waitForResponse`) ALWAYS occurs **outside** the `SessionQueue` lock. If a buffered request waited inside the queue lock, the missing earlier event could never enter the queue to unblock it.
- **Fault Isolation:** A thrown error inside one task rejects only that task's promise; the internal queue tail always settles cleanly so no session queue can become permanently wedged. Idle session entries are automatically deleted from the map, and `drainAll()` loops until all dynamically enqueued tasks finish cleanly on shutdown.

## 2. Lock Ownership & Lock Ordering

To guarantee zero deadlocks and zero sequence-pointer corruption across concurrent bursts (two simultaneous transfers, `RULES_UPDATE` near a money event, `ANALYST_VERDICT` near the held event, concurrent duplicates, or timer expiry vs. late arrival):

1. **Level 0 (Lock-Free Fast Path):** Read immutable `responses` by `(session_id, seq)`. If found, return exact replay or throw `409 PAYLOAD_MISMATCH`.
2. **Level 1 (Per-Session Queue Lock):** Acquire `SessionQueue(session_id)` for:
   - Lazy session state hydration from MongoDB.
   - Idempotency check & `STALE_SEQ` check.
   - Atomic `PENDING` reservation in `events` (unique index `{ session_id: 1, seq: 1 }`).
   - Buffer insertion, gap-timer scheduling/cancellation, and contiguous `drainReadyEvents()`.
3. **Level 2 (Single Outer MongoDB ACID Transaction — Zero Nested Transactions):** Acquired *inside* Level 1 only during `executeOrderedEvent()` for `seq = 2..N` (while `SessionService.startSession()` owns the transaction for `SESSION_START`, `seq = 1` per `docs/backend-phase-contracts.md` §4):
   - Runs `processOrderedEvent(event, { sessionId, seq, payloadHash, session, mongoSession, sessionsRepo, accountsRepo, eventsRepo, responsesRepo })`.
   - Downstream `LedgerService`, `AnalystService`, and `DecisionPipeline` propagate `{ session: mongoSession }` to every repository call and never open nested transactions.
   - Inserts `responses` document (`unique { session_id, seq }`) for `200` and `422 COMPILATION_FAILED` responses.
   - Marks `events` document `PROCESSED`.
   - Updates `sessions.sequence_state` (and `status: 'ENDED'` on `SESSION_END`).
   - Commits atomically or aborts cleanly on failure (including `501` development placeholders, which never consume a sequence slot).
4. **Outside All Locks (Synchronous Wait):** Buffered requests and `PENDING_DUPLICATE` callers await `coordinator.waitForResponse()` outside Level 1 and Level 2.

Because lock acquisition strictly follows `Level 1 -> Level 2` and never nests across different `session_id` values, circular wait (deadlock) is impossible.

## 3. Duplicate & Concurrent Race Safety

- **Concurrent Duplicate Requests:** Only one caller can insert `(session_id, seq)` into `events` (enforced by MongoDB unique index `uniq_events_session_seq`). Competing callers either hit the `responses` replay fast-path, join the existing `PENDING` operation via `coordinator.waitForResponse()`, or receive `409 PAYLOAD_MISMATCH` if payloads differ.
- **Gap Timer vs. Missing Event Arrival:** Both enqueue onto `SessionQueue(session_id)`. Whichever enters first wins cleanly; if the event arrives first, the timer callback sees `nextSeqToProcess !== expectedTargetSeq` and becomes a no-op; if the timer runs first, the late event sees `seq < nextSeqToProcess` and receives `409 STALE_SEQ`. An internal `gapTimeoutQueuedForSeq` guard ensures a concurrently arriving out-of-order event cannot overwrite or extend a gap timer whose expiry callback is already queued.
- **Transient Failure / Orphaned `PENDING` Retry Safety:** If an event fails transiently during execution (aborting its MongoDB transaction) while its `events` reservation remains `PENDING`, a subsequent identical retry detects that the sequence is not currently buffered in memory and safely re-admits and executes it rather than hanging as a `PENDING_DUPLICATE`.
- **Clean Shutdown:** `shutdown()` sets `shuttingDown = true` (causing subsequent `submitEvent()` calls to fail fast with `503`), cancels all active gap timers, rejects remaining in-memory waiters cleanly, and drains `SessionQueue.drainAll()`.

## 4. Deployment Assumption & Limitations

> **Single-Process Concurrency Model:**
> `SessionQueue` and `createInFlightCoordinator` operate strictly within a **single Node.js process**. They do **not** provide distributed locking or cross-process waiter wakeups across multiple horizontal application replicas. Deploying multiple concurrent replicas would require external distributed coordination (e.g., sticky session routing by `session_id` or distributed MongoDB/Redis leases + Change Streams), which is intentionally out of scope for Sprint 3.
