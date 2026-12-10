import { MISSING, jsonType, strictEqual, toBigIntExact } from './value-semantics.js';
import { createFactResolver } from './fact-resolver.js';
import { createFeatureEngine } from './feature-engine.js';

const DEFAULT_PRECEDENCE = Object.freeze({ APPROVE: 1, HOLD: 2, DECLINE: 3 });

export function createOutcomeAggregationPolicy() {
  const decisionStrategy = 'SEVERITY_PRECEDENCE'; // Organizer-confirmed: DECLINE > HOLD > APPROVE
  const reasonScope = 'WINNING_DECISION_ONLY'; // Organizer-confirmed reason scope

  function aggregate(matchedRules, defaultOutcome) {
    if (matchedRules.length === 0) {
      return {
        decision: defaultOutcome.decision,
        reason_codes: [defaultOutcome.reason],
        matched_rules: [],
        should_freeze: false,
      };
    }

    let winningRule = matchedRules[0];
    if (decisionStrategy === 'FIRST_MATCH_WINS') {
      winningRule = matchedRules[0];
    } else if (decisionStrategy === 'LAST_MATCH_WINS') {
      winningRule = matchedRules[matchedRules.length - 1];
    } else {
      for (const rule of matchedRules.slice(1)) {
        if ((DEFAULT_PRECEDENCE[rule.then.decision] || 0) > (DEFAULT_PRECEDENCE[winningRule.then.decision] || 0)) {
          winningRule = rule;
        }
      }
    }

    const reasonRules = reasonScope === 'WINNING_DECISION_ONLY'
      ? matchedRules.filter((rule) => rule.then.decision === winningRule.then.decision)
      : matchedRules;
    // Preserve one reason per winning-decision matched rule, in evaluation order.
    // The organizer clarified the winning-rule scope but did not authorize deduplication.
    const reasons = reasonRules.map((rule) => rule.then.reason);

    return {
      decision: winningRule.then.decision,
      reason_codes: reasons,
      matched_rules: matchedRules.map((rule) => rule.id),
      should_freeze: winningRule.then.decision === 'DECLINE' &&
        matchedRules.some((rule) => rule.then.decision === 'DECLINE' && rule.then.freeze === true),
    };
  }

  return Object.freeze({ aggregate, config: Object.freeze({ decisionStrategy, reasonScope }) });
}

function evaluateLeaf(node, facts) {
  const value = facts.has(node.fact) ? facts.get(node.fact) : MISSING;
  if (node.op === 'is_missing') return value === MISSING;
  if (value === MISSING) return false;
  const valueType = jsonType(value);
  const targetType = jsonType(node.value);
  switch (node.op) {
    case 'eq': return strictEqual(value, node.value);
    case 'neq':
      if (targetType === 'missing' || targetType === 'null' || valueType !== targetType) return false;
      return valueType === 'integer'
        ? toBigIntExact(value) !== toBigIntExact(node.value)
        : value !== node.value;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (valueType !== 'integer' || targetType !== 'integer') return false;
      const left = toBigIntExact(value);
      const right = toBigIntExact(node.value);
      if (node.op === 'gt') return left > right;
      if (node.op === 'gte') return left >= right;
      if (node.op === 'lt') return left < right;
      return left <= right;
    }
    case 'in': return Array.isArray(node.value) && node.value.some((item) => strictEqual(value, item));
    case 'not_in': return Array.isArray(node.value) && node.value.every((item) => !strictEqual(value, item));
    case 'contains_any': {
      if (typeof value !== 'string' || !Array.isArray(node.value)) return false;
      const haystack = value.normalize('NFC').toLowerCase();
      return node.value.some((item) => typeof item === 'string' && haystack.includes(item.normalize('NFC').toLowerCase()));
    }
    default: return false;
  }
}

function evaluateCondition(node, facts) {
  if (Object.hasOwn(node, 'fact')) return evaluateLeaf(node, facts);
  if (Object.hasOwn(node, 'all')) return node.all.every((child) => evaluateCondition(child, facts));
  if (Object.hasOwn(node, 'any')) return node.any.some((child) => evaluateCondition(child, facts));
  if (Object.hasOwn(node, 'not')) return !evaluateCondition(node.not, facts);
  return false;
}

function publicFactValue(value) {
  if (value === MISSING || value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
    throw new RangeError('Fact exceeds safe JSON integer range; configure lossless JSON/BSON numeric transport');
  }
  return value;
}

export function createRuleEvaluator({ featureEngine = createFeatureEngine(), aggregationPolicy = createOutcomeAggregationPolicy() } = {}) {
  async function evaluateRules({ event, compiledRuleset, availableBalance, confirmedFraudPayees = new Set(), historyReader }) {
    if (!compiledRuleset) throw new TypeError('A compiled ruleset is required for rule evaluation');
    const resolver = createFactResolver({ event, availableBalance, confirmedFraudPayees, historyReader, featureEngine });

    // Resolve all response facts before rule short-circuiting, as required by §8.2.
    const factMap = await resolver.resolveMany(compiledRuleset.required_facts || compiledRuleset.required_output_facts || []);
    const facts = {};
    for (const name of (compiledRuleset.required_output_facts || [])) {
      facts[name] = publicFactValue(factMap.has(name) ? factMap.get(name) : MISSING);
    }

    const matchedRules = [];
    for (const rule of compiledRuleset.enabled_rules) {
      if (evaluateCondition(rule.when, factMap)) {
        matchedRules.push(rule);
        if (rule.stop) break;
      }
    }

    const outcome = aggregationPolicy.aggregate(matchedRules, {
      decision: compiledRuleset.default_decision,
      reason: compiledRuleset.default_reason,
    });
    const explanation = matchedRules.length === 0
      ? `No enabled rule matched; applied default ${outcome.decision} (${outcome.reason_codes.join(', ')}).`
      : `Matched ${outcome.matched_rules.join(', ')}; applied ${outcome.decision} (${outcome.reason_codes.join(', ')}).`;

    return {
      ...outcome,
      facts,
      explanation,
    };
  }

  return Object.freeze({ evaluateRules, featureEngine, aggregationPolicy });
}
