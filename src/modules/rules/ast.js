import { isStrictInteger } from './value-semantics.js';

export const RULE_OPERATORS = Object.freeze([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing',
]);

export const RULE_DECISIONS = Object.freeze(['APPROVE', 'HOLD', 'DECLINE']);
export const RULE_REASONS = Object.freeze([
  'ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE',
]);

export const EVENT_FIELDS = new Set([
  'event.type', 'event.amount', 'event.account_id', 'event.customer.id',
  'event.customer.segment', 'event.customer.age_band', 'event.customer.account_age_days',
  'event.customer.last_active_days', 'event.customer.avg_monthly_out', 'event.customer.home_geo',
  'event.geo', 'event.device_id', 'event.rail', 'event.memo',
  'event.counterparty.account_id', 'event.counterparty.bank', 'event.counterparty.name',
  'event.counterparty.first_seen', 'event.agent_id', 'event.card_id', 'event.merchant.id',
  'event.merchant.category', 'event.merchant.country', 'event.entry_mode', 'event.biller_category',
  'event.source', 'event.source_country', 'event.success', 'event.old_device_id',
  'event.new_device_id', 'event.method', 'event.beneficiary.account_id',
  'event.beneficiary.bank', 'event.beneficiary.name', 'event.ref_seq', 'event.verdict',
]);

export const BUILTIN_FACTS = new Set([
  'account.balance', 'txn.hour', 'txn.geo_is_home', 'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new', 'counterparty.first_seen_days', 'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

export function validateCondition(node, { featureNames, maxDepth = 5 } = {}, depth = 1) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError('Condition must be an object');
  }
  if (depth > maxDepth) throw new TypeError(`Condition nesting exceeds ${maxDepth} levels`);
  const keys = Object.keys(node);
  if (keys.length !== 1) {
    if (!(keys.length === 3 && keys.includes('fact') && keys.includes('op') && keys.includes('value'))) {
      throw new TypeError('Condition must contain exactly one condition operator');
    }
  }

  if (keys.includes('fact')) {
    const { fact, op, value } = node;
    if (typeof fact !== 'string' || fact.length === 0) throw new TypeError('Condition fact must be a non-empty string');
    if (!RULE_OPERATORS.includes(op)) throw new TypeError(`Unsupported condition operator: ${op}`);
    if (!(EVENT_FIELDS.has(fact) || BUILTIN_FACTS.has(fact) || featureNames.has(fact) || /^unknown\.[a-z0-9_]+$/.test(fact))) {
      throw new TypeError(`Unknown fact keyword: ${fact}`);
    }
    if (['gt', 'gte', 'lt', 'lte'].includes(op) && !isStrictInteger(value)) {
      throw new TypeError(`${op} requires a strict integer value`);
    }
    if (['in', 'not_in'].includes(op) && !Array.isArray(value)) {
      throw new TypeError(`${op} requires an array value`);
    }
    if (op === 'contains_any' && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
      throw new TypeError('contains_any requires an array of strings');
    }
    if (op === 'is_missing') return { fact, op, value: null };
    if (value === undefined) throw new TypeError('Condition value is required');
    return { fact, op, value };
  }

  if (keys[0] === 'all' || keys[0] === 'any') {
    if (!Array.isArray(node[keys[0]])) throw new TypeError(`${keys[0]} must be an array`);
    return { [keys[0]]: node[keys[0]].map((child) => validateCondition(child, { featureNames, maxDepth }, depth + 1)) };
  }
  if (keys[0] === 'not') {
    return { not: validateCondition(node.not, { featureNames, maxDepth }, depth + 1) };
  }
  throw new TypeError('Condition must be a leaf, all, any, or not node');
}

export function validateCompiledRule(rawRule, { featureNames } = {}) {
  if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) throw new TypeError('Compiled rule must be an object');
  if (typeof rawRule.id !== 'string' || rawRule.id.length === 0) throw new TypeError('Compiled rule id is required');
  if (!rawRule.then || !RULE_DECISIONS.includes(rawRule.then.decision)) throw new TypeError('Invalid rule decision');
  if (!RULE_REASONS.includes(rawRule.then.reason)) throw new TypeError('Invalid rule reason');
  if (typeof rawRule.then.freeze !== 'boolean') throw new TypeError('Rule freeze must be boolean');
  if (rawRule.then.freeze && rawRule.then.decision !== 'DECLINE') throw new TypeError('freeze is only valid for DECLINE rules');
  if (typeof rawRule.stop !== 'boolean') throw new TypeError('Rule stop must be boolean');
  const when = validateCondition(rawRule.when, { featureNames });
  return {
    id: rawRule.id,
    when,
    then: {
      decision: rawRule.then.decision,
      reason: rawRule.then.reason,
      freeze: rawRule.then.decision === 'DECLINE' && rawRule.then.freeze,
    },
    stop: rawRule.stop,
  };
}

export function collectReferencedFacts(condition, into = new Set()) {
  if (condition.fact) into.add(condition.fact);
  else if (condition.all) condition.all.forEach((child) => collectReferencedFacts(child, into));
  else if (condition.any) condition.any.forEach((child) => collectReferencedFacts(child, into));
  else if (condition.not) collectReferencedFacts(condition.not, into);
  return into;
}
