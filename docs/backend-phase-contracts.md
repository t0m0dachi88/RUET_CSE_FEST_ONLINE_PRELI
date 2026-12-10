# Night Watch — Parallel Backend Phase Contracts

> **Author:** Lead Backend Architect (Main Agent)  
> **Scope:** Shared technical contracts, MongoDB schemas, transaction ownership, and strict file ownership boundaries for the parallel backend development phase (Ordering, Ledger, Analysts, and Independent Test Engineering).  
> **Strict Exclusion:** Natural-language rule compilation, AST construction, rule evaluation, and historical feature computation remain outside this phase. The Rule Engine remains an injectable provisional boundary.

---

## 1. Strict File Ownership Boundaries

To enable safe parallel execution on a shared workspace without conflicting edits:

| Owner | Exclusive File / Directory Ownership | Must NOT Modify |
| --- | --- | --- |
| **Main Agent (Lead Architect)** | `docs/backend-phase-contracts.md`, `src/repositories/*`, `src/services/*`, `src/app.js`, `src/server.js`, `src/routes/*`, `src/controllers/*`, `tests/helpers/inMemoryMongo.js`, `README.md` | — |
| **Subagent 1 (Ordering & Concurrency)** | `src/modules/ordering/*`, `docs/ordering-design.md`, `docs/concurrency-design.md`, `docs/recovery-design.md`, `tests/unit/ordering.*.test.js` | `src/repositories/*`, `src/modules/ledger/*`, `src/modules/analysts/*`, `src/modules/rules/*`, `tests/fixtures/*`, `tests/ordering/*`, `tests/ledger/*`, `tests/analysts/*` |
| **Subagent 2 (Financial Ledger & Analysts)** | `src/modules/ledger/*`, `src/modules/analysts/*`, `docs/ledger-design.md`, `docs/analyst-processing.md`, `docs/financial-state-transitions.md`, `tests/unit/ledger.test.js`, `tests/unit/analysts.test.js` | `src/repositories/*`, `src/modules/ordering/*`, `src/modules/rules/*`, `tests/fixtures/*`, `tests/ordering/*`, `tests/ledger/*`, `tests/analysts/*` |
| **Subagent 3 (Test Engineering)** | `tests/fixtures/*`, `tests/ordering/*`, `tests/ledger/*`, `tests/analysts/*`, `tests/integration/backend.phase.integration.test.js`, `docs/backend-test-matrix.md` | Any file under `src/` |

---

## 2. Shared Data Model (MongoDB Collections & Indexes)

All collections are strictly scoped by `session_id`.

### 2.1 `sessions` (existing)
- Unique index: `{ session_id: 1 }` (`uniq_sessions_session_id`)
- Index: `{ status: 1 }` (`idx_sessions_status`)
- `sequence_state`: `{ last_processed_seq, next_expected_seq, next_seq_to_process, gap_deadline_at, skipped_seqs }`

### 2.2 `accounts` (extended for Ledger)
- Unique index: `{ session_id: 1, account_id: 1 }` (`uniq_accounts_session_account`)
- Index: `{ session_id: 1, customer_id: 1 }` (`idx_accounts_session_customer`)
- Fields:
  - `session_id: string`, `account_id: string`, `customer_id: string`
  - `opening_balance: integer` (opening balance from `SESSION_START`)
  - `balance: integer` (**available balance** = opening + credits - approved debits - open holds; reported as `balance_after`)
  - `reserved_balance: integer` (sum of `OPEN` holds; initialized to `0`)
  - `frozen: boolean` (irreversible per-session freeze; initialized to `false`)
  - `frozen_at_seq: integer | null` (initialized to `null`)
  - `created_at: Date`, `updated_at: Date`

### 2.3 `holds` (new)
- Unique index: `{ session_id: 1, event_seq: 1 }` (`uniq_holds_session_event_seq`)
- Indexes: `{ session_id: 1, status: 1, event_seq: 1 }`, `{ session_id: 1, account_id: 1, status: 1 }`
- Fields:
  - `session_id: string`, `event_seq: integer`, `event_type: string`
  - `account_id: string` (sender account)
  - `receiver_account_id: string | null` (non-null only for `INTERNAL` `TRANSFER`)
  - `counterparty_account_id: string | null` (payee account on `TRANSFER`)
  - `rail: string | null`
  - `amount: integer` (positive whole Taka)
  - `status: 'OPEN' | 'RELEASED' | 'CAPTURED'`
  - `verdict: 'FRAUD' | 'LEGIT' | null`
  - `resolved_by_seq: integer | null`
  - `dhaka_hour_key: string` (`YYYY-MM-DDTHH` in `Asia/Dhaka`)
  - `created_at: Date`, `resolved_at: Date | null`

### 2.4 `ledger_entries` (new)
- Unique index: `{ session_id: 1, event_seq: 1, account_id: 1, entry_type: 1 }` (`uniq_ledger_session_seq_account_type`)
- Index: `{ session_id: 1, account_id: 1, event_seq: 1 }`
- Fields:
  - `session_id: string`, `event_seq: integer`, `ref_seq: integer | null`, `account_id: string`
  - `entry_type: 'CREDIT' | 'DEBIT' | 'HOLD_RESERVE' | 'HOLD_RELEASE' | 'HOLD_CAPTURE' | 'INTERNAL_CREDIT' | 'FREEZE'`
  - `amount: integer`, `balance_after: integer`, `reserved_balance_after: integer`, `created_at: Date`

### 2.5 `analyst_capacities` (new)
- Unique index: `{ session_id: 1, hour_bucket: 1 }` (`uniq_analyst_cap_session_hour`)
- Fields:
  - `session_id: string`, `hour_bucket: string` (`YYYY-MM-DDTHH` in `Asia/Dhaka`), `used_holds: integer`, `capacity_limit: integer`, `created_at: Date`, `updated_at: Date`
- Rule (§10.3): `used_holds` increments ONLY on final `HOLD` decisions and NEVER decrements when a hold is resolved.

### 2.6 `confirmed_fraud_payees` (new)
- Unique index: `{ session_id: 1, counterparty_account_id: 1 }` (`uniq_fraud_payees_session_counterparty`)
- Fields:
  - `session_id: string`, `counterparty_account_id: string`, `confirmed_by_seq: integer`, `ref_transfer_seq: integer`, `created_at: Date`
- Rule (§10.4): A `FRAUD` verdict on any processed `TRANSFER` confirms its payee regardless of the transfer's original decision (`APPROVE`, `HOLD`, or `DECLINE`).

### 2.7 `events` & `responses` (existing)
- `events`: unique `{ session_id: 1, seq: 1 }`, status `PENDING | PROCESSED`.
- `responses`: unique `{ session_id: 1, seq: 1 }`, stores exact `{ status_code, body, payload_hash }`.

---

## 3. Shared Component Interfaces

### 3.1 Event Processor Contract (`processOrderedEvent`)
Invoked by `EventSequencer` inside the per-session queue AND inside the outer MongoDB transaction:
```js
/**
 * @param {object} event - Validated incoming event payload
 * @param {object} context
 * @param {string} context.sessionId
 * @param {number} context.seq
 * @param {string} context.payloadHash
 * @param {object} context.session - Session document (config, status, sequence_state)
 * @param {import('mongodb').ClientSession | undefined} context.mongoSession
 * @param {object} context.sessionsRepo
 * @param {object} context.accountsRepo
 * @param {object} context.eventsRepo
 * @param {object} context.responsesRepo
 * @returns {Promise<{ statusCode: number, body: object }>}
 */
async function processOrderedEvent(event, context)
```
- Returning `{ statusCode: 501, body: { placeholder: true, ... } }` MUST abort the transaction without storing a response or advancing `next_seq_to_process`.
- Returning `200` or `422` (`COMPILATION_FAILED`) commits atomically with `responses.insert`, `events.markProcessed`, and `sessions.updateSequenceState`.

### 3.2 Ledger Service Contract (`src/modules/ledger/index.js`)
`createLedgerService({ accountsRepo, holdsRepo, ledgerRepo, transactionManager, logger })`:
- `getAvailableBalance(sessionId, accountId, options)` -> `Promise<number>`
- `getAccountState(sessionId, accountId, options)` -> `Promise<object | null>`
- `isAccountFrozen(sessionId, accountId, options)` -> `Promise<boolean>`
- `credit({ sessionId, seq, accountId, amount, entryType, refSeq, mongoSession })` -> `Promise<{ balanceAfter, reservedBalanceAfter }>`
- `debit({ sessionId, seq, accountId, amount, mongoSession })` -> `Promise<{ balanceAfter, reservedBalanceAfter }>`
- `reserve({ sessionId, seq, event, dhakaHourKey, mongoSession })` -> `Promise<{ hold, balanceAfter, reservedBalanceAfter }>`
- `release({ sessionId, verdictSeq, hold, mongoSession })` -> `Promise<{ balanceAfter, reservedBalanceAfter }>`
- `capture({ sessionId, verdictSeq, hold, mongoSession })` -> `Promise<{ senderBalanceAfter, receiverBalanceAfter }>`
- `applyInternalTransferApproval({ sessionId, seq, senderAccountId, receiverAccountId, amount, mongoSession })` -> `Promise<{ senderBalanceAfter, receiverBalanceAfter }>`
- `freezeAccount({ sessionId, seq, accountId, mongoSession })` -> `Promise<{ account, action }>`

### 3.3 Analyst Service Contract (`src/modules/analysts/index.js`)
`createAnalystService({ holdsRepo, analystCapacitiesRepo, confirmedFraudPayeesRepo, eventsRepo, ledgerService, transactionManager, logger })`:
- `getDhakaHourBucket(tsString)` -> `string` (`YYYY-MM-DDTHH`)
- `consumeHoldCapacity({ sessionId, eventTs, capacityLimit, mongoSession })` -> `Promise<{ allowed, usedHolds, capacityLimit, hourBucket }>`
- `getHourCapacityUsage(sessionId, hourBucket, options)` -> `Promise<number>`
- `confirmFraudPayee({ sessionId, counterpartyAccountId, verdictSeq, refTransferSeq, mongoSession })` -> `Promise<{ newlyConfirmed }>`
- `isConfirmedFraudPayee(sessionId, counterpartyAccountId, options)` -> `Promise<boolean>`
- `resolveVerdict({ sessionId, seq, refSeq, verdict, mongoSession })` -> `Promise<{ holdResolved, resolution, fraudPayeeConfirmed, counterpartyAccountId }>`

### 3.4 Decision Pipeline Contract (`src/modules/ledger/index.js`)
`createDecisionPipeline({ ledgerService, analystService, ruleEngineAdapter, logger })`:
- `processEvent(event, context)` -> `Promise<{ statusCode: number, body: object }>`
- Implements the exact §10.2 7-step decision pipeline for money events, `ANALYST_VERDICT` delegation, non-money security event `ACK`, `SESSION_END` `ACK`, and `RULES_UPDATE` / Step 4 delegation to the provisional `ruleEngineAdapter`.

### 3.5 Provisional Rule Engine Adapter Contract (Injectable Only)
Unchanged provisional boundary (`src/modules/rules/` stays placeholder). When injected for tests or future integration:
- `activateRuleset({ sessionId, seq, rules })` -> `Promise<{ ok: boolean, error?: string }>`
- `evaluate({ sessionId, seq, event, session, accountBalance, confirmedFraudPayee, mongoSession })` -> `Promise<{ decision: 'APPROVE'|'HOLD'|'DECLINE', reason_codes: string[], matched_rules: string[], freeze: boolean, facts: object, explanation: string }>`

---

## 4. MongoDB Transaction Ownership

- **Single Outer Transaction Rule (Zero Nested Transactions):**
  - `SESSION_START` (`seq = 1`): transaction owned by `SessionService.startSession()`.
  - All ordered events (`seq = 2..N`): transaction owned by `EventSequencer.executeOrderedEvent()`.
  - `LedgerService`, `AnalystService`, and `DecisionPipeline` ALWAYS accept `{ mongoSession }` and propagate `{ session: mongoSession }` to every repository operation. They NEVER open a nested transaction when `mongoSession` is provided.
  - When called standalone in direct unit tests without `mongoSession`, multi-document operations (`reserve`, `capture`, `applyInternalTransferApproval`, `resolveVerdict`) may wrap themselves in `transactionManager.withTransaction()` if `transactionManager` is provided.
