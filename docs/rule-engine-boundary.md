# Rule Engine Integration Boundary (PROVISIONAL)

> **PROVISIONAL SPECIFICATION — AWAITING RULE ENGINE TEAMMATE APPROVAL**
>
> This document describes the intended architectural boundary between the **Core Backend** and the **Rule Engine** so both tracks can progress independently. Nothing in this document defines a final AST format, internal rule representation, or locked TypeScript/JavaScript interface.

## 1. Purpose of the Boundary

The Night Watch backend is split into two independent tracks:

1. **Core Backend (this track):** HTTP API contract, request validation, session isolation, out-of-order sequencing, idempotency, account ledger (balances, holds, freezes), analyst capacity/verdicts, and persistence.
2. **Rule Engine (separate track):** Interpreting natural-language rulesets arriving in `SESSION_START` and `RULES_UPDATE`, producing executable rule representations, computing/reading required historical facts/features, and evaluating money-out events against the active ruleset.

To prevent tight coupling, the Core Backend will interact with the Rule Engine exclusively through an adapter module located in `src/modules/rules/` once the contract is finalized.

## 2. Provisional Interaction Points

Based on the Night Watch Problem Statement, the Core Backend will need to communicate with the Rule Engine at two lifecycle points:

### A. Ruleset Activation (`SESSION_START` and `RULES_UPDATE`)
- **Trigger:** The Core Backend receives a valid `SESSION_START` (with `config.rules`) or `RULES_UPDATE` (with `rules`).
- **Direction:** Core Backend -> Rule Engine boundary.
- **Expected Responsibility:** Validate and prepare the incoming ruleset for subsequent events in that `session_id`, returning either an opaque handle/representation owned by the Rule Engine or a structured compilation failure signal so the Core Backend can respond with HTTP `422 {"error":"COMPILATION_FAILED"}` per API contract §5.1 / §8.4.
- **Core Backend Constraint:** The Core Backend treats any compiled representation as **opaque** and never inspects internal AST nodes.

### B. Event Evaluation (Decision Pipeline Step 4)
- **Trigger:** A valid, ordered money-out event passes Steps 1–3 of the bank pipeline (not money-in, account not frozen, sufficient available balance).
- **Direction:** Core Backend -> Rule Engine boundary.
- **Inputs (to be finalized jointly):**
  - Current event payload and session identifier.
  - Opaque active ruleset reference for the session.
  - Read-only view / query interface over session state and history (exact shape and ownership of historical feature computation to be agreed with the Rule Engine track).
- **Outputs (to be finalized jointly):**
  - Decision recommendation (`APPROVE` | `HOLD` | `DECLINE`) prior to Core Backend hold-capacity override (Step 5).
  - Ordered `reason_codes` and `matched_rules`.
  - Whether a matched `DECLINE` rule requests an account freeze (consumed by Core Backend Step 6).
  - Computed `facts` map for enabled rules and human-readable `explanation`.

## 3. Explicit Non-Goals in Sprint 1

- **No final AST or DSL schema** is defined here.
- **No natural-language parsing, compilation, or evaluation** exists in the Core Backend.
- **No historical feature calculation** is implemented yet.
- `src/modules/rules/` remains a placeholder only.

## 4. Testing Strategy Before Integration

When future Core Backend sprints require testing pipeline flows (e.g., hold capacity override or freeze actions) before the real Rule Engine is ready, tests will inject a **test-only mock adapter** (see [`tests/mocks/mockRuleEngineAdapter.js`](../tests/mocks/mockRuleEngineAdapter.js)).

- The mock adapter is **provisional**, lives strictly under `tests/mocks/`, and is never mounted in production code.
- Once the teammate's Rule Engine design is approved, the real adapter will be implemented behind `src/modules/rules/` and the mock updated to match the approved contract.

## 5. Open Decisions Requiring Joint Sign-Off

1. **Feature / Fact Ownership:** Will the Core Backend provide raw session history queries to the Rule Engine, or expose a shared feature-provider interface?
2. **State Persistence:** Does the Rule Engine keep compiled rulesets purely in memory per `session_id`, or serialize an opaque artifact via the Core Backend's repository layer?
3. **Synchronous vs Async Contract:** Confirmation of whether compilation (`SESSION_START` / `RULES_UPDATE`) and evaluation are async Promises and how timeouts fit within the 8-second `/decide` HTTP budget.
4. **Error Contract:** Exact error shape returned by the Rule Engine when rule compilation fails (`COMPILATION_FAILED`).
