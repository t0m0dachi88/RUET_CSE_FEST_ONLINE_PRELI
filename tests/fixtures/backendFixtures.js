/**
 * Independent, specification-driven test fixtures and configurable Rule Engine mock adapter
 * for the Night Watch backend test suite.
 *
 * Strictly conforms to:
 * - Night Watch Problem Statement §5, §6, §7, §8, §10
 * - docs/backend-phase-contracts.md §2, §3
 */

/**
 * Generates an official Night Watch timestamp (`YYYY-MM-DDTHH:MM:SS+06:00`) by adding
 * `offsetSeconds` to a base Bangladesh Standard Time (`+06:00`) timestamp.
 *
 * @param {number} [offsetSeconds=0]
 * @param {string} [baseIso='2026-12-10T22:30:00+06:00']
 * @returns {string}
 */
export function dhakaTimestamp(offsetSeconds = 0, baseIso = '2026-12-10T22:30:00+06:00') {
  const baseMs = Date.parse(baseIso);
  const targetMs = baseMs + offsetSeconds * 1000;
  // Shift by +6 hours to format UTC components as Asia/Dhaka wall-clock time
  const dhakaDate = new Date(targetMs + 6 * 60 * 60 * 1000);
  const yyyy = String(dhakaDate.getUTCFullYear()).padStart(4, '0');
  const mm = String(dhakaDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dhakaDate.getUTCDate()).padStart(2, '0');
  const hh = String(dhakaDate.getUTCHours()).padStart(2, '0');
  const mi = String(dhakaDate.getUTCMinutes()).padStart(2, '0');
  const ss = String(dhakaDate.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+06:00`;
}

export function buildCustomer(overrides = {}) {
  return {
    id: 'C-101',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 920,
    last_active_days: 1,
    avg_monthly_out: 40000,
    home_geo: 'Dhaka',
    ...overrides,
  };
}

export function buildRuleset(overrides = {}) {
  return {
    version: 'R-100',
    default: {
      decision: 'APPROVE',
      reason: 'NONE',
    },
    rules: [
      {
        id: 'R-ATO-01',
        priority: 10,
        enabled: true,
        text: 'If the amount is 50000 Taka or more, hold it as an account takeover.',
      },
    ],
    ...overrides,
  };
}

export function buildNightConfig(overrides = {}) {
  const base = {
    night_start: '2026-12-10T22:30:00+06:00',
    night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 3,
    gap_timeout_ms: 1500,
    accounts: [
      { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
      { account_id: 'A-202', customer_id: 'C-202', balance: 50000 },
    ],
    rules: buildRuleset(),
  };

  return {
    ...base,
    ...overrides,
    accounts: overrides.accounts ?? base.accounts.map((a) => ({ ...a })),
    rules: overrides.rules ?? base.rules,
  };
}

export function buildSessionStart(overrides = {}) {
  const ts = overrides.ts || dhakaTimestamp(0);
  const base = {
    session_id: 'S-NIGHT-01',
    seq: 1,
    type: 'SESSION_START',
    ts,
    received_at: overrides.received_at || ts,
    config: buildNightConfig(overrides.config),
  };

  return {
    ...base,
    ...overrides,
    config: overrides.config ? buildNightConfig(overrides.config) : base.config,
  };
}

export function buildSessionEnd(overrides = {}) {
  const seq = overrides.seq ?? 10;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'SESSION_END',
    ts,
    received_at: overrides.received_at || ts,
    ...overrides,
  };
}

export function buildLogin(overrides = {}) {
  const seq = overrides.seq ?? 2;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'LOGIN',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    device_id: 'D-9001',
    geo: 'Dhaka',
    success: true,
    ...overrides,
  };
}

export function buildSimSwap(overrides = {}) {
  const seq = overrides.seq ?? 3;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'SIM_SWAP',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    ...overrides,
  };
}

export function buildDeviceChange(overrides = {}) {
  const seq = overrides.seq ?? 3;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'DEVICE_CHANGE',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    old_device_id: 'D-1000',
    new_device_id: 'D-9001',
    ...overrides,
  };
}

export function buildPasswordReset(overrides = {}) {
  const seq = overrides.seq ?? 4;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'PASSWORD_RESET',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    device_id: 'D-9001',
    method: 'SMS_OTP',
    ...overrides,
  };
}

export function buildBeneficiaryAdd(overrides = {}) {
  const seq = overrides.seq ?? 4;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'BENEFICIARY_ADD',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    beneficiary: {
      account_id: 'X-880',
      bank: 'City Bank',
      name: 'Delta Trading',
      ...(overrides.beneficiary || {}),
    },
    ...overrides,
  };
}

export function buildTransfer(overrides = {}) {
  const seq = overrides.seq ?? 4;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  const defaultCounterparty = {
    account_id: 'X-880',
    bank: 'City Bank',
    name: 'Delta Trading',
    first_seen: null,
  };

  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'TRANSFER',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 2),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 20000,
    rail: 'NPSB',
    device_id: 'D-9001',
    geo: 'Dhaka',
    memo: 'invoice payment',
    ...overrides,
    counterparty:
      overrides.counterparty !== undefined
        ? overrides.counterparty
        : defaultCounterparty,
  };
}

export function buildInternalTransfer(overrides = {}) {
  const receiverAccountId = overrides.receiverAccountId || 'A-202';
  const rest = { ...overrides };
  delete rest.receiverAccountId;

  return buildTransfer({
    rail: 'INTERNAL',
    counterparty: {
      account_id: receiverAccountId,
      bank: 'Byte City Bank',
      name: 'Internal Recipient',
      first_seen: null,
      ...(rest.counterparty || {}),
    },
    ...rest,
  });
}

export function buildMfsCashout(overrides = {}) {
  const seq = overrides.seq ?? 5;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'MFS_CASHOUT',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 10000,
    agent_id: 'AG-55',
    geo: 'Dhaka',
    ...overrides,
  };
}

export function buildCardTxn(overrides = {}) {
  const seq = overrides.seq ?? 5;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'CARD_TXN',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 3500,
    card_id: 'CARD-4411',
    merchant: {
      id: 'M-500',
      category: 'ELECTRONICS',
      country: 'BD',
      ...(overrides.merchant || {}),
    },
    entry_mode: 'ONLINE',
    ...overrides,
  };
}

export function buildBillPay(overrides = {}) {
  const seq = overrides.seq ?? 5;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'BILL_PAY',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 4000,
    biller_category: 'UTILITIES',
    ...overrides,
  };
}

export function buildSalaryCredit(overrides = {}) {
  const seq = overrides.seq ?? 6;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'SALARY_CREDIT',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 55000,
    source: 'BYTE_CORP_PAYROLL',
    ...overrides,
  };
}

export function buildRemittanceIn(overrides = {}) {
  const seq = overrides.seq ?? 7;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'REMITTANCE_IN',
    ts,
    received_at: overrides.received_at || dhakaTimestamp(seq * 60 + 1),
    customer: buildCustomer(overrides.customer),
    account_id: 'A-101',
    amount: 35000,
    source_country: 'SG',
    ...overrides,
  };
}

export function buildAnalystVerdict(overrides = {}) {
  const seq = overrides.seq ?? 6;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'ANALYST_VERDICT',
    ts,
    received_at: overrides.received_at || ts,
    ref_seq: overrides.ref_seq ?? 4,
    verdict: overrides.verdict ?? 'FRAUD',
    ...overrides,
  };
}

export function buildRulesUpdate(overrides = {}) {
  const seq = overrides.seq ?? 3;
  const ts = overrides.ts || dhakaTimestamp(seq * 60);
  return {
    session_id: 'S-NIGHT-01',
    seq,
    type: 'RULES_UPDATE',
    ts,
    received_at: overrides.received_at || ts,
    rules: buildRuleset({ version: 'R-200' }),
    ...overrides,
  };
}

/**
 * Builds a complete self-consistent HOLD + ANALYST_VERDICT scenario fixture set.
 *
 * @param {object} [options]
 * @param {string} [options.sessionId='S-HOLD-01']
 * @param {number} [options.openingBalance=100000]
 * @param {number} [options.receiverOpeningBalance=40000]
 * @param {number} [options.holdAmount=25000]
 * @param {number} [options.holdCapacityPerHour=3]
 * @param {'NPSB'|'BEFTN'|'RTGS'|'INTERNAL'} [options.rail='NPSB']
 * @param {'FRAUD'|'LEGIT'} [options.verdict='FRAUD']
 */
export function buildHoldScenario({
  sessionId = 'S-HOLD-01',
  openingBalance = 100000,
  receiverOpeningBalance = 40000,
  holdAmount = 25000,
  holdCapacityPerHour = 3,
  rail = 'NPSB',
  verdict = 'FRAUD',
} = {}) {
  const sessionStart = buildSessionStart({
    session_id: sessionId,
    seq: 1,
    config: {
      hold_capacity_per_hour: holdCapacityPerHour,
      accounts: [
        { account_id: 'A-101', customer_id: 'C-101', balance: openingBalance },
        { account_id: 'A-202', customer_id: 'C-202', balance: receiverOpeningBalance },
      ],
    },
  });

  const transfer =
    rail === 'INTERNAL'
      ? buildInternalTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: holdAmount,
        })
      : buildTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          rail,
          amount: holdAmount,
        });

  const analystVerdict = buildAnalystVerdict({
    session_id: sessionId,
    seq: 3,
    ref_seq: 2,
    verdict,
  });

  return { sessionStart, transfer, analystVerdict };
}

/**
 * Configurable test-only mock Rule Engine adapter conforming strictly to
 * `docs/backend-phase-contracts.md` §3.5:
 * - `activateRuleset({ sessionId, seq, rules }) -> Promise<{ ok: boolean, error?: string }>`
 * - `evaluate({ sessionId, seq, event, session, accountBalance, confirmedFraudPayee, mongoSession })`
 *   -> `Promise<{ decision, reason_codes, matched_rules, freeze, facts, explanation }>`
 *
 * @param {object} [options]
 */
export function createConfigurableRuleEngineAdapter(options = {}) {
  const {
    defaultOutcome = {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      freeze: false,
      facts: {},
      explanation: 'Mock rule engine default APPROVE',
    },
    bySeq = {},
    byAccountId = {},
    byRuleVersion = {},
    evaluator = null,
    onActivate = null,
    failActivationVersions = [],
  } = options;

  /** @type {Map<string, object>} */
  const activeRulesets = new Map();
  /** @type {object[]} */
  const activationCalls = [];
  /** @type {object[]} */
  const evaluateCalls = [];

  async function activateRuleset({ sessionId, seq, rules }) {
    activationCalls.push({
      sessionId,
      seq,
      version: rules?.version ?? null,
      rules: structuredClone(rules),
    });

    if (typeof onActivate === 'function') {
      const customResult = await onActivate({ sessionId, seq, rules });
      if (customResult?.ok) {
        activeRulesets.set(sessionId, structuredClone(rules));
      }
      return customResult;
    }

    if (rules?.version && failActivationVersions.includes(rules.version)) {
      return {
        ok: false,
        error: `Mock compilation failure for ruleset version ${rules.version}`,
      };
    }

    activeRulesets.set(sessionId, structuredClone(rules));
    return { ok: true };
  }

  async function evaluate(args) {
    const { sessionId, seq, event, session, accountBalance, confirmedFraudPayee, mongoSession } =
      args;
    const activeRules = activeRulesets.get(sessionId) ?? session?.config?.rules ?? null;
    const activeVersion = activeRules?.version ?? null;

    evaluateCalls.push({
      sessionId,
      seq,
      eventType: event?.type ?? null,
      accountId: event?.account_id ?? null,
      amount: event?.amount ?? null,
      accountBalance,
      confirmedFraudPayee: Boolean(confirmedFraudPayee),
      hasMongoSession: Boolean(mongoSession),
      activeVersion,
    });

    const evalContext = { ...args, activeRules, activeVersion };

    let rawOutcome = defaultOutcome;

    if (typeof evaluator === 'function') {
      rawOutcome = await evaluator(evalContext);
    } else if (Object.prototype.hasOwnProperty.call(bySeq, seq)) {
      const spec = bySeq[seq];
      rawOutcome = typeof spec === 'function' ? await spec(evalContext) : spec;
    } else if (
      activeVersion &&
      Object.prototype.hasOwnProperty.call(byRuleVersion, activeVersion)
    ) {
      const spec = byRuleVersion[activeVersion];
      rawOutcome = typeof spec === 'function' ? await spec(evalContext) : spec;
    } else if (
      event?.account_id &&
      Object.prototype.hasOwnProperty.call(byAccountId, event.account_id)
    ) {
      const spec = byAccountId[event.account_id];
      rawOutcome = typeof spec === 'function' ? await spec(evalContext) : spec;
    }

    return {
      decision: rawOutcome.decision ?? 'APPROVE',
      reason_codes: [...(rawOutcome.reason_codes ?? ['NONE'])],
      matched_rules: [...(rawOutcome.matched_rules ?? [])],
      freeze: Boolean(rawOutcome.freeze),
      facts: structuredClone(rawOutcome.facts ?? {}),
      explanation:
        rawOutcome.explanation ??
        `Mock rule engine decision ${rawOutcome.decision ?? 'APPROVE'} for seq ${seq}`,
    };
  }

  return {
    isProvisionalMock: true,
    activateRuleset,
    evaluate,
    activationCalls,
    evaluateCalls,
    getActiveVersion(sessionId) {
      return activeRulesets.get(sessionId)?.version ?? null;
    },
    resetLogs() {
      activationCalls.length = 0;
      evaluateCalls.length = 0;
    },
  };
}
