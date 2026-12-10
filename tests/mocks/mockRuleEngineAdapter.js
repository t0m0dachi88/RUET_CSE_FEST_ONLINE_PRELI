/**
 * PROVISIONAL Test-Only Mock Adapter for the Rule Engine Integration Boundary.
 *
 * WARNING:
 * - This is NOT the final Rule Engine interface or AST specification.
 * - Awaiting approved Rule Engine design from the Rule Engine track.
 * - For isolated Core Backend tests ONLY; never wire into production routes.
 *
 * @param {object} [overrides]
 */
export function createMockRuleEngineAdapter(overrides = {}) {
  return {
    isProvisionalMock: true,
    async activateRuleset() {
      return { ok: true, rulesetHandle: { mock: true } };
    },
    async evaluate() {
      return {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        freeze: false,
        facts: {},
        explanation: 'Provisional mock adapter response (test-only)',
      };
    },
    ...overrides,
  };
}
