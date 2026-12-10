# Rule Engine Integration Boundary (Placeholder)

This directory is reserved as the integration boundary between the Night Watch core backend and the separately developed Rule Engine.

**Status:** Provisional placeholder only (Sprint 1).

- Do **not** implement rule parsing, rule compilation, AST schemas, feature calculation, or fraud evaluation here until the Rule Engine design is formally approved.
- Refer to [`docs/rule-engine-boundary.md`](../../../docs/rule-engine-boundary.md) for the provisional boundary notes.
- Test-only mock adapters live under `tests/mocks/` and are not wired into production routes.
