import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPayload } from '../../src/utils/hash.js';
import { createOutcomeAggregationPolicy } from '../../src/modules/rules/rule-evaluator.js';
import { createEventValidator } from '../../src/modules/events/validator.js';

test('organizer: duplicate deliveries ignore received_at only', () => {
  const base = {
    session_id: 'S-014', seq: 6, type: 'TRANSFER', ts: '2026-12-10T23:20:00+06:00',
    received_at: '2026-12-10T23:20:03+06:00', amount: 15000,
    customer: { id: 'C-113' }, counterparty: { account_id: 'X-771' },
  };
  const duplicate = { ...base, received_at: '2026-12-10T23:20:07+06:00' };
  assert.equal(hashPayload(base), hashPayload(duplicate));
  assert.notEqual(hashPayload(base), hashPayload({ ...duplicate, amount: 15001 }));

  const validator = createEventValidator();
  assert.doesNotThrow(() => validator.validateStructure(base));
  assert.doesNotThrow(() => validator.validateStructure(duplicate));
});

test('organizer: strictest matching decision wins and reasons come only from winning-decision rules', () => {
  const policy = createOutcomeAggregationPolicy();
  const result = policy.aggregate([
    { id: 'R-APPROVE', then: { decision: 'APPROVE', reason: 'NONE', freeze: false } },
    { id: 'R-HOLD', then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false } },
    { id: 'R-DECLINE-1', then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false } },
    { id: 'R-DECLINE-2', then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true } },
  ], { decision: 'APPROVE', reason: 'NONE' });
  assert.equal(result.decision, 'DECLINE');
  assert.deepEqual(result.reason_codes, ['ACCOUNT_TAKEOVER', 'ACCOUNT_TAKEOVER']);
  assert.deepEqual(result.matched_rules, ['R-APPROVE', 'R-HOLD', 'R-DECLINE-1', 'R-DECLINE-2']);
  assert.equal(result.should_freeze, true);
});

test('organizer: HOLD beats APPROVE and returns only HOLD reasons', () => {
  const policy = createOutcomeAggregationPolicy();
  const result = policy.aggregate([
    { id: 'R-A', then: { decision: 'APPROVE', reason: 'NONE', freeze: false } },
    { id: 'R-H1', then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false } },
    { id: 'R-H2', then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false } },
  ], { decision: 'APPROVE', reason: 'NONE' });
  assert.equal(result.decision, 'HOLD');
  assert.deepEqual(result.reason_codes, ['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER']);
  assert.equal(result.should_freeze, false);
});
