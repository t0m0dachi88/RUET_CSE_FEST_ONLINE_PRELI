/**
 * Reusable Night Watch official event fixtures covering all 15 event types.
 */

export function makeCustomer(overrides = {}) {
  return {
    id: 'C-113',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 1460,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: 'Rajshahi',
    ...overrides,
  };
}

export function makeRuleset(overrides = {}) {
  return {
    version: 'R-1',
    default: {
      decision: 'APPROVE',
      reason: 'NONE',
    },
    rules: [
      {
        id: 'R-ATO-02',
        priority: 10,
        enabled: true,
        text: 'If the amount is 50000 Taka or more, decline it as an account takeover, and keep checking the rest.',
      },
    ],
    ...overrides,
  };
}

export function makeSessionStart(overrides = {}) {
  const base = {
    session_id: 'S-014',
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: 'A-113', customer_id: 'C-113', balance: 80000 },
        { account_id: 'A-200', customer_id: 'C-200', balance: 45000 },
      ],
      rules: makeRuleset(),
    },
  };

  return {
    ...base,
    ...overrides,
    config: overrides.config ? { ...base.config, ...overrides.config } : base.config,
  };
}

export function makeSessionEnd(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 7,
    type: 'SESSION_END',
    ts: '2026-12-10T23:30:00+06:00',
    received_at: '2026-12-10T23:30:00+06:00',
    ...overrides,
  };
}

export function makeLogin(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 2,
    type: 'LOGIN',
    ts: '2026-12-10T22:40:00+06:00',
    received_at: '2026-12-10T22:40:02+06:00',
    customer: makeCustomer(),
    device_id: 'D-ff02',
    geo: 'Dhaka',
    success: false,
    ...overrides,
  };
}

export function makeSimSwap(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 3,
    type: 'SIM_SWAP',
    ts: '2026-12-10T22:45:00+06:00',
    received_at: '2026-12-10T22:45:01+06:00',
    customer: makeCustomer(),
    ...overrides,
  };
}

export function makeDeviceChange(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 4,
    type: 'DEVICE_CHANGE',
    ts: '2026-12-10T22:50:00+06:00',
    received_at: '2026-12-10T22:50:01+06:00',
    customer: makeCustomer(),
    old_device_id: 'D-0001',
    new_device_id: 'D-ff02',
    ...overrides,
  };
}

export function makePasswordReset(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 5,
    type: 'PASSWORD_RESET',
    ts: '2026-12-10T22:55:00+06:00',
    received_at: '2026-12-10T22:55:01+06:00',
    customer: makeCustomer(),
    device_id: 'D-ff02',
    method: 'SMS_OTP',
    ...overrides,
  };
}

export function makeBeneficiaryAdd(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 6,
    type: 'BENEFICIARY_ADD',
    ts: '2026-12-10T23:00:00+06:00',
    received_at: '2026-12-10T23:00:01+06:00',
    customer: makeCustomer(),
    beneficiary: {
      account_id: 'X-771',
      bank: 'Eastern Bank',
      name: 'Rakib Traders',
    },
    ...overrides,
  };
}

export function makeTransfer(overrides = {}) {
  const base = {
    session_id: 'S-014',
    seq: 6,
    type: 'TRANSFER',
    ts: '2026-12-10T23:20:00+06:00',
    received_at: '2026-12-10T23:20:03+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 15000,
    rail: 'NPSB',
    device_id: 'D-ff02',
    geo: 'Dhaka',
    counterparty: {
      account_id: 'X-771',
      bank: 'Eastern Bank',
      name: 'Rakib Traders',
      first_seen: null,
    },
    memo: 'invest bonus',
  };

  return {
    ...base,
    ...overrides,
    counterparty:
      overrides.counterparty !== undefined ? overrides.counterparty : base.counterparty,
  };
}

export function makeMfsCashout(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 8,
    type: 'MFS_CASHOUT',
    ts: '2026-12-10T23:22:00+06:00',
    received_at: '2026-12-10T23:22:01+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 5000,
    agent_id: 'AG-01',
    geo: 'Dhaka',
    ...overrides,
  };
}

export function makeCardTxn(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 9,
    type: 'CARD_TXN',
    ts: '2026-12-10T23:23:00+06:00',
    received_at: '2026-12-10T23:23:01+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 1200,
    card_id: 'CARD-99',
    merchant: {
      id: 'M-100',
      category: 'GROCERY',
      country: 'BD',
    },
    entry_mode: 'POS',
    ...overrides,
  };
}

export function makeBillPay(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 10,
    type: 'BILL_PAY',
    ts: '2026-12-10T23:24:00+06:00',
    received_at: '2026-12-10T23:24:01+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 2500,
    biller_category: 'ELECTRICITY',
    ...overrides,
  };
}

export function makeSalaryCredit(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 11,
    type: 'SALARY_CREDIT',
    ts: '2026-12-10T23:25:00+06:00',
    received_at: '2026-12-10T23:25:01+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 60000,
    source: 'ACME_CORP',
    ...overrides,
  };
}

export function makeRemittanceIn(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 12,
    type: 'REMITTANCE_IN',
    ts: '2026-12-10T23:26:00+06:00',
    received_at: '2026-12-10T23:26:01+06:00',
    customer: makeCustomer(),
    account_id: 'A-113',
    amount: 40000,
    source_country: 'AE',
    ...overrides,
  };
}

export function makeRulesUpdate(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 5,
    type: 'RULES_UPDATE',
    ts: '2026-12-10T23:10:00+06:00',
    received_at: '2026-12-10T23:10:00+06:00',
    rules: makeRuleset({ version: 'R-2' }),
    ...overrides,
  };
}

export function makeAnalystVerdict(overrides = {}) {
  return {
    session_id: 'S-014',
    seq: 13,
    type: 'ANALYST_VERDICT',
    ts: '2026-12-10T23:28:00+06:00',
    received_at: '2026-12-10T23:28:00+06:00',
    ref_seq: 6,
    verdict: 'FRAUD',
    ...overrides,
  };
}
