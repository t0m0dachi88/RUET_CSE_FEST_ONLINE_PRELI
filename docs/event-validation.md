# Night Watch — Event Validation Design (Sprint 2)

## 1. Architecture

Validation is split cleanly into three layers (`src/modules/events/` + `src/middleware/jsonValidator.js`):

1. **HTTP JSON Framing (`requireJsonObject` + `errorHandler`):** Rejects syntactically invalid JSON, empty bodies, non-JSON content types, JSON arrays, and JSON primitives with `400 {"error":"MALFORMED_JSON"}`.
2. **Structural & Schema Validation (`createEventValidator().validateStructure`):** Uses pre-compiled AJV v8 schemas (`src/modules/events/schemas.js`) with custom Luxon-backed formats covering all **15 official event types**:
   - `SESSION_START`, `SESSION_END`, `LOGIN`, `SIM_SWAP`, `DEVICE_CHANGE`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`, `SALARY_CREDIT`, `REMITTANCE_IN`, `RULES_UPDATE`, `ANALYST_VERDICT`.
3. **Reference Validation (`createEventValidator().validateReferences`):** Checks persisted MongoDB state for session existence (`UNKNOWN_SESSION`) and session-scoped account ownership (`UNKNOWN_ACCOUNT`).

## 2. Official Error Code Mapping (Problem Statement §8.4)

| HTTP Status | Error Code | Trigger Condition |
| --- | --- | --- |
| `400` | `MALFORMED_JSON` | Invalid JSON syntax, empty body, or top-level JSON value is not a plain object. |
| `400` | `MISSING_FIELD` | Any required envelope, top-level, or nested field is absent or set to `null` (except nullable `counterparty.first_seen` and optional `memo`). |
| `400` | `UNKNOWN_TYPE` | `type` is a string not matching any of the 15 official event types. |
| `400` | `INVALID_FIELD` | Wrong JSON type, unknown enum value, non-integer/non-positive `amount`, malformed timestamp/date, `night_end < night_start`, or duplicate `account_id` in `SESSION_START.config.accounts`. |
| `400` | `UNKNOWN_SESSION` | Non-`SESSION_START` event references a `session_id` with no initialized session. |
| `400` | `UNKNOWN_ACCOUNT` | Money event `account_id`, or `counterparty.account_id` on an `INTERNAL` transfer, is not in the session's `accounts` collection. |
| `409` | `PAYLOAD_MISMATCH` | Existing `(session_id, seq)` receives a payload with a different canonical SHA-256 hash. |

No non-standard competition error codes are invented.

## 3. Specification Details Enforced

- **Additional Fields Ignored (§7.2):** Every object schema sets `additionalProperties: true` so extra unlisted fields pass validation untouched.
- **Optional `memo` (§7.3–§7.4):** On `TRANSFER` and `MFS_CASHOUT`, `memo` may be absent, `null`, or any string (including `""`). Non-string, non-null values (e.g., numbers or objects) fail with `INVALID_FIELD`.
- **Required Nullable `counterparty.first_seen` (§7.6):** On `TRANSFER`, the `first_seen` key is required (absence produces `MISSING_FIELD`), while value `null` or a valid `YYYY-MM-DD` calendar date is valid.
- **Strict Bangladesh Timestamps (§7.2):** Custom AJV format `night-watch-timestamp` uses `parseNightWatchTimestamp()` (`src/utils/time.js`) enforcing `YYYY-MM-DDTHH:MM:SS+06:00` with strict Luxon calendar validation (rejecting missing offsets, non-`+06:00` offsets, fractional seconds, and impossible dates like `2026-02-30`).
- **Positive Whole-Taka Amounts (§7.4):** Money event `amount` requires `{ type: 'integer', minimum: 1 }`.
- **No Persistence of Invalid Events (§8.4):** Validation runs strictly before persistence or state mutation; rejected `400` events never enter the `events` collection or processed history.

## 4. Known Limitations (Sprint 2)

- `STALE_SEQ` (`409`) detection requires per-session sequence ordering and `gap_timeout_ms` scheduling (deferred to Sprint 3).
- `ANALYST_VERDICT.ref_seq` structural validity (positive integer) is validated, while verdict resolution against prior holds is deferred to Sprint 3+.
- Event execution after Sprint 2 validation for non-session events explicitly returns `501 NOT_IMPLEMENTED` (`placeholder: true`) until Sprint 3+ pipeline execution is implemented.
