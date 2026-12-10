import { describe, it, expect } from 'vitest';
import { SESSIONS_MODULE_STATUS } from '../../src/modules/sessions/index.js';
import { EVENTS_MODULE_STATUS } from '../../src/modules/events/index.js';
import { ORDERING_MODULE_STATUS } from '../../src/modules/ordering/index.js';
import { IDEMPOTENCY_MODULE_STATUS } from '../../src/modules/idempotency/index.js';
import { LEDGER_MODULE_STATUS } from '../../src/modules/ledger/index.js';
import { ANALYSTS_MODULE_STATUS } from '../../src/modules/analysts/index.js';
import { RULE_ENGINE_BOUNDARY_STATUS } from '../../src/modules/rules/index.js';
import { REPOSITORIES_STATUS } from '../../src/repositories/index.js';
import { DHAKA_ZONE, nowDhaka, parseIsoTimestamp } from '../../src/utils/time.js';
import { createMockRuleEngineAdapter } from '../mocks/mockRuleEngineAdapter.js';

describe('Core module boundaries & utilities (offline)', () => {
  it('exposes Sprint 2 & Sprint 3 implemented modules and keeps Sprint 4+ modules as placeholders', () => {
    expect(SESSIONS_MODULE_STATUS).toBe('implemented');
    expect(EVENTS_MODULE_STATUS).toBe('implemented');
    expect(IDEMPOTENCY_MODULE_STATUS).toBe('implemented');
    expect(ORDERING_MODULE_STATUS).toBe('implemented');
    expect(REPOSITORIES_STATUS).toBe('implemented');

    // Deferred to subsequent sprints — must remain placeholders
    expect(LEDGER_MODULE_STATUS).toBe('placeholder');
    expect(ANALYSTS_MODULE_STATUS).toBe('placeholder');
    expect(RULE_ENGINE_BOUNDARY_STATUS).toBe('provisional-placeholder');
  });

  it('uses Luxon for Asia/Dhaka timezone and ISO timestamp parsing', () => {
    const current = nowDhaka();
    expect(current.isValid).toBe(true);
    expect(current.zoneName).toBe(DHAKA_ZONE);
    expect(current.offset).toBe(360);

    const parsed = parseIsoTimestamp('2026-12-10T23:20:00+06:00');
    expect(parsed.isValid).toBe(true);
    expect(parsed.year).toBe(2026);
    expect(parsed.hour).toBe(23);

    const invalid = parseIsoTimestamp('not-a-timestamp');
    expect(invalid.isValid).toBe(false);
  });

  it('provides a clearly marked provisional test-only mock rule engine adapter', async () => {
    const adapter = createMockRuleEngineAdapter();
    expect(adapter.isProvisionalMock).toBe(true);

    const activated = await adapter.activateRuleset();
    expect(activated.ok).toBe(true);

    const evaluated = await adapter.evaluate();
    expect(evaluated.decision).toBe('APPROVE');
  });
});
