export { createRuleEngineAdapter } from './rule-engine-adapter.js';
export { createRuleCompiler, compilePublishedFallback } from './rule-compiler.js';
export { createRuleEvaluator, createOutcomeAggregationPolicy } from './rule-evaluator.js';
export { createFactResolver } from './fact-resolver.js';
export { createFeatureEngine, FEATURE_REGISTRY, FEATURE_NAMES } from './feature-engine.js';
export { MISSING, getPath, jsonType, strictEqual } from './value-semantics.js';
export { validateCondition, validateCompiledRule, collectReferencedFacts } from './ast.js';

// This module is a provisional integration boundary until the approved Rule Engine is wired.
export const RULE_ENGINE_BOUNDARY_STATUS = 'provisional-placeholder';
