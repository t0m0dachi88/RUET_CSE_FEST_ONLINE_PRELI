# Night Watch — Restart Recovery Design (Sprint 3)

## 1. Purpose

In-memory promises, session queues, buffers, and Node.js timers do **not** survive a process restart or crash. `src/modules/ordering/recovery.js` (`createRecoveryService`) reconstructs all active session ordering state directly from MongoDB on startup (`startServer()`).

## 2. Startup Recovery Flow

```mermaid
flowchart TD
    S["Server Startup (after DB connect & ensureAllIndexes)"] --> A["Find all ACTIVE sessions"]
    A --> B["For each ACTIVE session (via SessionQueue)"]
    B --> C["Load sequence_state (next_seq_to_process, skipped_seqs, gap_deadline_at)"]
    C --> D["Load all PENDING events for session_id sorted by seq"]
    D --> E{"Does responses already contain (session_id, seq)?"}
    E -- "Yes" --> F["Mark event PROCESSED, end session if SESSION_END, & advance next_seq_to_process"]
    E -- "No" --> G{"seq < next_seq_to_process or skipped?"}
    G -- "Yes" --> H["Ignore stale pending residue"]
    G -- "No" --> I["Add to session buffer & track in coordinator"]
    I --> J{"Buffer has next_seq_to_process?"}
    J -- "Yes" --> K["Drain contiguous ready events immediately"]
    J -- "No" --> L{"Buffer non-empty?"}
    K --> L
    L -- "No" --> M["Clear stale gap_deadline_at if set"]
    L -- "Yes" --> N{"Persisted gap_deadline_at <= now?"}
    N -- "Yes" --> O["Immediately skip expired gap & drain lowest buffered seq"]
    N -- "No" --> P["Schedule gap timer for remaining (gap_deadline_at - now) ms"]
```

## 3. Crash Scenarios Handled

1. **Restart with Contiguous Pending Events:** Ready pending events matching `next_seq_to_process` are drained automatically on boot with the full recovered `context.session` (`config`, `status`, `sequence_state`) and committed atomically inside the single outer MongoDB transaction (`responses`, `events(PROCESSED)`, and `sessions.sequence_state`).
2. **Restart with Buffered Events Behind an Active or Chained Gap:** Pending events are reloaded into the buffer. If `gap_deadline_at` is still in the future, a new timer is scheduled for the exact remaining time; if `gap_deadline_at` already expired during downtime, the missing slot(s) are skipped immediately and buffered events are drained. If higher-seq buffered events still sit behind a subsequent gap (e.g., `4` drained after `3` expired while `6` waits for `5`), `drainReadyEvents()` schedules a fresh `config.gap_timeout_ms` timer for the next gap without redundant timer churn.
3. **Restart After a Sequence Was Skipped:** Because `next_seq_to_process` and `skipped_seqs` are persisted in `sessions` *before* draining post-gap events, a late arrival after restart still returns `409 STALE_SEQ`.
4. **Restart After Commit but Before HTTP Response Delivery:** Because `responses` is committed in the same transaction as event processing, when the caller retries the interrupted request after restart, `submitEvent()` finds the persisted `responses` document and replays the exact original HTTP status and body without re-executing business logic.
5. **Reconciling Partial Non-Transactional State:** If a `PENDING` event already has a matching `responses` record, recovery marks it `PROCESSED`, marks the session `ENDED` if the event was `SESSION_END`, and advances `next_seq_to_process` without re-invoking `processOrderedEvent()`.

## 4. Assumptions & Known Limitations

- **Interrupted In-Flight HTTP Connections:** Clients whose TCP connections dropped during a restart will not receive a response on the dead socket; they rely on retry delivery, which is handled idempotently via persisted `events` and `responses`.
- **Clock Consistency:** Remaining gap duration (`gap_deadline_at - Date.now()`) assumes reasonably monotonic/synchronized wall-clock time across restarts on the host.
- **Domain Processor Wiring on Startup:** Startup recovery executes drained events through whatever `processOrderedEvent(event, context)` implementation is wired into `createEventSequencer()` (the Ledger/Analyst `DecisionPipeline` once wired by the Lead Architect, or the default placeholder processor where `SESSION_END` executes normally and unimplemented domain events return `501` without consuming sequence slots).
- **Single-Process Recovery Ownership:** Startup recovery assumes a single active application instance per MongoDB database (no distributed leader election across multiple replicas).
