# Outcome aggregation policy

## Organizer-confirmed behavior

The strictest matching rule decision wins: DECLINE > HOLD > APPROVE.

reason_codes contains reasons only from matched rules whose decision equals the winning decision. Reasons retain rule evaluation order and are not deduplicated or stripped by this implementation. matched_rules contains all matched rule IDs in evaluation order.

A FREEZE action is emitted only when the final decision is DECLINE and at least one matched DECLINE rule has freeze: true.

If no rule matches, use the ruleset default decision and reason.
