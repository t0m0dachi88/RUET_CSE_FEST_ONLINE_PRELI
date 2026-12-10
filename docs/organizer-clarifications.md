# Organizer clarifications – implementation record

Source: organizer message supplied on 10 December 2026.

## Multiple matched rules

The winning decision is the strictest among matched rules: `DECLINE` > `HOLD` > `APPROVE`.

`matched_rules` retains every matched rule in evaluation order. `reason_codes` contains only reasons from matched rules whose decision equals the winning decision, in evaluation order. This implementation preserves repeated reason codes because the organizer did not instruct deduplication.

## Duplicate deliveries

A duplicate is identified by the same `session_id`, `seq`, and event payload, except `received_at` may differ. The payload hash therefore excludes only the root-level `received_at` field. Every other field remains part of event identity.

## Verification

Automated Node.js tests cover the two clarifications and Night 0 R-1/R-2 compile/evaluation behavior in `tests/organizer/`.
