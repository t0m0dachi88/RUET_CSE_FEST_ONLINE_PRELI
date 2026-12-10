import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRuleCompiler } from '../../src/modules/rules/rule-compiler.js';
import { createRuleEngineAdapter } from '../../src/modules/rules/rule-engine-adapter.js';

const night = JSON.parse(fs.readFileSync(new URL('../../problem_set/Night_Watch_Night_0.json', import.meta.url), 'utf8'));
const events = night.deliveries.map((delivery) => delivery.event);
const sessionStart = events.find((event) => event.type === 'SESSION_START');
const rulesUpdate = events.find((event) => event.type === 'RULES_UPDATE');
const transfer = events.find((event) => event.type === 'TRANSFER');
const history = events.filter((event) => [2, 3, 4].includes(event.seq));

function makeHistoryReader() {
  const get = (event, path) => path.split('.').reduce((value, key) => value?.[key], event);
  return {
    queryWindow: async ({ keyField, keyValue, eventTypes, fromTsMs, toTsMs }) => history
      .filter((event) => eventTypes.includes(event.type) && get(event, keyField) === keyValue)
      .filter((event) => Date.parse(event.ts) >= fromTsMs && Date.parse(event.ts) <= toTsMs)
      .map((event) => ({ ...event, _ts_ms: Date.parse(event.ts) })),
    queryLatest: async ({ keyField, keyValue, eventTypes, filter }) => {
      const candidates = history.filter((event) => eventTypes.includes(event.type) && get(event, keyField) === keyValue);
      const filtered = filter ? candidates.filter((event) => {
        const actual = get(event, filter.field);
        if (filter.op === 'eq') return actual === filter.value;
        if (filter.op === 'is_missing') return actual === undefined || actual === null;
        return false;
      }) : candidates;
      return filtered.sort((a, b) => a.seq - b.seq).at(-1) ?? null;
    },
    getLatestBeneficiaryAddTsMs: async () => null,
  };
}

test('Night 0 R-1 initial ruleset compiles with exact rule metadata and AST', async () => {
  const compiler = createRuleCompiler({ apiKey: undefined, allowLocalFallback: true });
  const result = await compiler.compileRuleset(sessionStart.config.rules);
  assert.equal(result.ok, true);
  assert.equal(result.compiledRuleset.enabled_rules.length, 1);
  const rule = result.compiledRuleset.enabled_rules[0];
  assert.equal(rule.id, 'R-ATO-02');
  assert.equal(rule.then.decision, 'DECLINE');
  assert.equal(rule.then.freeze, true);
  assert.equal(rule.stop, true);
  assert.ok(result.compiledRuleset.required_output_facts.includes('f.mins_since_sim_swap'));
});

test('Night 0 R-2 update compiles and transfer evaluates to HOLD by R-ATO-03', async () => {
  const adapter = createRuleEngineAdapter({ compilerOptions: { apiKey: undefined, allowLocalFallback: true } });
  const compilation = await adapter.compileRuleset(rulesUpdate.rules);
  assert.equal(compilation.ok, true, compilation.diagnostic);
  const result = await adapter.evaluateRules({
    event: transfer,
    compiledRuleset: compilation.compiledRuleset,
    availableBalance: 80000,
    confirmedFraudPayees: new Set(),
    historyReader: makeHistoryReader(),
  });
  assert.equal(result.decision, 'HOLD');
  assert.deepEqual(result.reason_codes, ['ACCOUNT_TAKEOVER']);
  assert.deepEqual(result.matched_rules, ['R-ATO-03']);
  assert.equal(result.facts['f.failed_logins_45m'], 2);
  assert.equal(result.facts['f.mins_since_sim_swap'], 15);
  assert.equal(result.facts['f.out_count_10m'], 0);
});
