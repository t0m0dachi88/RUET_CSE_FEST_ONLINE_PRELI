# Night Watch — Event Ordering & Gap Timeout Design (Sprint 3)

## 1. Overview

The Ordering module (`src/modules/ordering/`) guarantees that every night (`session_id`) processes events strictly in ascending `seq` order (`1..N`) regardless of network arrival order, `received_at`, or `ts`.

- `SESSION_START` (`seq = 1`) is delivered alone and initializes `sequence_state.next_seq_to_process = 2`.
- All subsequent events (including `SESSION_END`) enter `createEventSequencer().submitEvent(event)`.
- Actual domain execution is delegated to an injectable `processOrderedEvent(event, context)` handler (per `docs/backend-phase-contracts.md` §3.1) so the sequencer contains zero fraud rules, feature calculations, or financial ledger logic.

## 2. Event Sequencing Flow

```mermaid
flowchart TD
    A["POST /decide (validated event)"] --> B{"Immutable response in responses?"}
    B -- "Yes, same hash" --> C["Return exact stored response (REPLAY)"]
    B -- "Yes, diff hash" --> D["409 PAYLOAD_MISMATCH"]
    B -- "No" --> E["Enqueue on SessionQueue(session_id)"]
    E --> F{"Existing PENDING event?"}
    F -- "Same hash" --> G["Exit queue & await coordinator.waitForResponse"]
    F -- "Diff hash" --> D
    F -- "None" --> H{"seq < next_seq_to_process or in skipped_seqs?"}
    H -- "Yes" --> I["409 STALE_SEQ (not stored)"]
    H -- "No" --> J["Reserve PENDING slot in events (unique index)"]
    J --> K{"seq == next_seq_to_process?"}
    K -- "Yes" --> L["Cancel gap timer & drain contiguous buffered events atomically"]
    L --> M["Return exact final HTTP response"]
    K -- "No (seq > next)" --> N["Buffer event, start/keep gap timer, persist gap_deadline_at"]
    N --> O["Exit queue & wait synchronously for coordinator response"]
```

## 3. Gap Timeout Semantics

Per the official Night Watch specification (Problem Statement §6.2: out-of-order wave stagger ≤ 100 ms, `config.gap_timeout_ms = 1500 ms`, late dropped copy arrives ≥ 4 s after slot given up):

1. **Gap Detection:** When an event arrives with `seq > next_seq_to_process`, it is persisted as `PENDING` in `events`, placed in the session's in-memory buffer, and (if no timer is active for the current gap) a gap timer is scheduled for `config.gap_timeout_ms` while `sequence_state.gap_deadline_at` is persisted on `sessions`.
2. **In-Time Arrival:** If the missing `next_seq_to_process` event arrives before the timer fires, the gap timer is immediately cancelled, the missing event executes first, and all contiguous buffered events drain in ascending `seq` order.
3. **Timeout Expiry:** When the gap timer fires (routed through the same `SessionQueue(session_id)` to eliminate arrival-vs-timeout races):
   - Every missing sequence slot in `[next_seq_to_process .. lowestBufferedSeq - 1]` is recorded in `skipped_seqs`.
   - `sessions.sequence_state` is persisted with `next_seq_to_process = lowestBufferedSeq`, updated `skipped_seqs`, and `gap_deadline_at = null`.
   - Buffered events starting at `lowestBufferedSeq` drain immediately.
   - If another gap remains after draining (e.g., `3` and `5` were both missing while `4` and `6` arrived), a fresh gap timer is started for the new gap.
4. **Late Arrivals:** Any subsequent delivery for a skipped slot (`seq < next_seq_to_process` with no record in `events`/`responses`) returns `409 {"error":"STALE_SEQ"}` and is never stored.
5. **Chained Gaps:** When multiple non-contiguous gaps exist (e.g., `4` and `6` arrive while `3` and `5` are missing), `6` joins the buffer without resetting the active gap timer for `3`. Once `3` arrives (or times out), `3` and `4` drain contiguously, and `drainReadyEvents()` immediately starts a fresh `config.gap_timeout_ms` (1500 ms) timer for `5` before skipping `5` and draining `6`.
6. **`SESSION_END` Ordering:** `SESSION_END` never bypasses ordering; it waits until all prior sequences either arrive in time or expire via gap timeout before atomically marking the session `ENDED` and returning `200 ACK`.

## 4. Event Processor Contract & Transaction Ownership

Per `docs/backend-phase-contracts.md` §3.1 and §4, `EventSequencer.executeOrderedEvent()` owns the single outer MongoDB transaction for every ordered event (`seq = 2..N`) and invokes `processOrderedEvent(event, context)` with:

| Context Field | Type | Description |
| --- | --- | --- |
| `sessionId` | `string` | Active `session_id`. |
| `seq` | `number` | Current ready event sequence (`seq === next_seq_to_process`). |
| `payloadHash` | `string` | Canonical SHA-256 payload hash. |
| `session` | `object` | Authoritative session snapshot (`config`, `status`, `ruleset_metadata`, `sequence_state`) kept synchronized in memory without redundant DB lookups per event. |
| `mongoSession` | `ClientSession \| undefined` | Active MongoDB transaction session propagated to downstream Ledger/Analyst repositories (zero nested transactions). |
| `sessionsRepo`, `accountsRepo`, `eventsRepo`, `responsesRepo` | `object` | Core repository handles. |

- Returning `200` or `422` (`COMPILATION_FAILED`) commits atomically with `responses.insert`, `events.markProcessed`, `sessions.updateSequenceState` (and `sessions.markEnded` on `SESSION_END`).
- Returning `{ statusCode: 501, body: { placeholder: true, ... } }` aborts the transaction without persisting a response or advancing `next_seq_to_process`.

## 5. Persisted MongoDB Sequence State

Stored on the existing `sessions` document (`sequence_state` subdocument) without duplicating collections:

| Field | Type | Responsibility |
| --- | --- | --- |
| `sequence_state.last_processed_seq` | `integer` | Highest `seq` committed to `responses` / `events(PROCESSED)`. |
| `sequence_state.next_seq_to_process` | `integer` | Authoritative next sequence expected (initialized to `2` after `SESSION_START`). |
| `sequence_state.next_expected_seq` | `integer` | Kept synchronized with `next_seq_to_process` for Sprint 2 compatibility. |
| `sequence_state.gap_deadline_at` | `Date \| null` | Wall-clock deadline for an active gap wait; enables exact deadline recovery on restart. |
| `sequence_state.skipped_seqs` | `integer[]` | Explicit record of skipped sequence slots for fast `409 STALE_SEQ` checks and diagnostics. |

Pending events themselves are stored once in the existing `events` collection (`status: 'PENDING'`, unique index `{ session_id: 1, seq: 1 }`), avoiding schema duplication.

## 6. Synchronous HTTP Coordination & Limitations

- Buffered requests wait **outside** the per-session queue lock on `createInFlightCoordinator().waitForResponse(sessionId, seq, { timeoutMs })` (default `7500 ms` inside the grader's `8000 ms` HTTP timeout).
- The server never returns HTTP `202` or a fabricated `200` decision while an event is buffered.
- `501 NOT_IMPLEMENTED` development placeholders are never persisted to `responses` and never advance `next_seq_to_process`.
- **Limitation:** If a chain of consecutive gaps exceeds the remaining 8-second HTTP request budget, `waitForResponse` rejects with HTTP `503` rather than fabricating a competition response.
