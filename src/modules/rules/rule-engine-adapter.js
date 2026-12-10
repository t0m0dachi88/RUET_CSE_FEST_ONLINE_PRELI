import { createRuleCompiler } from './rule-compiler.js';
import { createRuleEvaluator, createOutcomeAggregationPolicy } from './rule-evaluator.js';

/**
 * Production Rule Engine adapter. Compilation is performed only on SESSION_START/RULES_UPDATE;
 * evaluateRules performs no LLM/network calls and is deterministic for a fixed input/history.
 */
export function createRuleEngineAdapter(options = {}) {
  const compiler = options.compiler || createRuleCompiler(options.compilerOptions || {});
  // Fixed to the organizer-confirmed semantics; do not allow runtime overrides.
  const aggregationPolicy = createOutcomeAggregationPolicy();
  const evaluator = options.evaluator || createRuleEvaluator({ aggregationPolicy });

  return Object.freeze({
    compileRuleset: (ruleset, compileOptions) => compiler.compileRuleset(ruleset, compileOptions),
    evaluateRules: (input) => evaluator.evaluateRules(input),
    compiler,
    evaluator,
    aggregationPolicy,
  });
}
