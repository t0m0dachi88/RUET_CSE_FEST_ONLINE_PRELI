# Night Watch — Current System Architecture

## 1. Purpose

Night Watch is an event-processing API for simulated banking nights. The competition grader sends every event to `POST /decide`; the service validates it, orders it within its `session_id`, applies the official banking pipeline, persists the result, and returns the final JSON response synchronously.

## 2. High-level flow

```mermaid
flowchart TD
  G[Competition Grader] --> API[Express API]
  API --> V[Event validation and reference checks]
  V --> S[Session and idempotency management]
  S --> Q[Per-session sequencer and gap handling]
  Q --> PRE[Pre-transaction preparation]
  PRE --> TX[MongoDB transaction]
  TX --> PIPE[Core event / banking pipeline]
  PIPE --> RE[Rule Engine adapter]
  RE --> LEDGER[Ledger and analyst operations]
  LEDGER --> DB[(MongoDB Atlas)]
  DB --> RESP[Stored response]
  RESP --> API
```

The Rule Engine adapter is a separate boundary. Rule compilation is prepared only when the event reaches the head of its session queue and occurs before opening the MongoDB transaction. Evaluation is local and deterministic inside the banking pipeline.

## 3. Main modules

| Module | Responsibility |
|---|---|
| Express API | HTTP contract, JSON parsing, request IDs and error responses |
| Session Manager | Creates and ends isolated simulated nights; stores active raw/compiled ruleset snapshots |
| Event Validator | Validates all official event schemas and account/session references |
| Idempotency Manager | Reserves `(session_id, seq)`, detects payload mismatch and replays exact responses |
| Ordering Engine | Serializes one session, buffers out-of-order events, applies gap timeout and recovers pending events |
| Rule Engine Adapter | Isolates compile/evaluate contracts; final engine implementation is separate |
| Decision Pipeline | Implements the official seven-step money-event pipeline |
| Ledger | Credits, debits, holds, releases, captures, internal transfers and freezes |
| Analyst Manager | Hold capacity, analyst verdicts and confirmed fraudulent payees |
| MongoDB repositories | Persistent state, unique indexes, event history and exact responses |

## 4. Transaction boundaries

- `SESSION_START`: ruleset preparation (if configured) occurs before the database transaction. Session, accounts, event and response are created atomically.
- Ordered events: optional `prepareOrderedEvent` runs outside the transaction; the domain processor, response persistence, event status transition and sequence advancement run inside one outer MongoDB transaction.
- `SESSION_END`: response, event completion, session end state and sequence advancement are committed atomically.
- No downstream ledger or analyst service opens a nested transaction when a `mongoSession` is supplied.

## 5. Session isolation

All persisted domain records are scoped by `session_id`. Account IDs, customer IDs, balances, rulesets, history, holds, analyst capacity, fraud payees, sequence state and responses never leak between simulated nights.

## 6. Rule Engine boundary

The final Rule Engine owns natural-language compilation, AST validation, fact resolution, the 49-feature registry, deterministic rule evaluation and outcome aggregation. The core backend owns persistent event history and provides a per-session history reader. The Rule Engine never mutates the ledger directly; it returns a decision result for the pipeline to apply.

## 7. Current limitation

Without the final Rule Engine adapter, money-out events reaching Step 4 and `RULES_UPDATE` return a non-consuming 501 development placeholder. The core backend is not competition-ready until the Rule Engine is integrated and the complete hidden-test-style verification suite passes.
