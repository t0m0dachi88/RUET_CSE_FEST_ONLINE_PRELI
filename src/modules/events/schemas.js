import {
  EVENT_TYPES,
  CUSTOMER_SEGMENTS,
  AGE_BANDS,
  TRANSFER_RAILS,
  CARD_ENTRY_MODES,
  ANALYST_VERDICTS,
  RULE_DECISIONS,
  RULE_REASONS,
} from './constants.js';

const nonEmptyString = { type: 'string', minLength: 1 };
const positiveInteger = { type: 'integer', minimum: 1 };
const nonNegativeInteger = { type: 'integer', minimum: 0 };
const nightWatchTimestamp = { type: 'string', format: 'night-watch-timestamp' };
const nullableMemo = { type: ['string', 'null'] };

const envelopeProperties = {
  session_id: nonEmptyString,
  seq: positiveInteger,
  type: nonEmptyString,
  ts: nightWatchTimestamp,
  received_at: nightWatchTimestamp,
};

const envelopeRequired = ['session_id', 'seq', 'type', 'ts', 'received_at'];

const customerSchema = {
  type: 'object',
  additionalProperties: true,
  required: [
    'id',
    'segment',
    'age_band',
    'account_age_days',
    'last_active_days',
    'avg_monthly_out',
    'home_geo',
  ],
  properties: {
    id: nonEmptyString,
    segment: { type: 'string', enum: [...CUSTOMER_SEGMENTS] },
    age_band: { type: 'string', enum: [...AGE_BANDS] },
    account_age_days: nonNegativeInteger,
    last_active_days: nonNegativeInteger,
    avg_monthly_out: nonNegativeInteger,
    home_geo: nonEmptyString,
  },
};

const counterpartySchema = {
  type: 'object',
  additionalProperties: true,
  required: ['account_id', 'bank', 'name', 'first_seen'],
  properties: {
    account_id: nonEmptyString,
    bank: nonEmptyString,
    name: nonEmptyString,
    first_seen: {
      type: ['string', 'null'],
      format: 'night-watch-date',
    },
  },
};

const beneficiarySchema = {
  type: 'object',
  additionalProperties: true,
  required: ['account_id', 'bank', 'name'],
  properties: {
    account_id: nonEmptyString,
    bank: nonEmptyString,
    name: nonEmptyString,
  },
};

const merchantSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['id', 'category', 'country'],
  properties: {
    id: nonEmptyString,
    category: nonEmptyString,
    country: nonEmptyString,
  },
};

const ruleItemSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['id', 'priority', 'enabled', 'text'],
  properties: {
    id: nonEmptyString,
    priority: { type: 'integer' },
    enabled: { type: 'boolean' },
    text: nonEmptyString,
  },
};

const rulesetSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['version', 'default', 'rules'],
  properties: {
    version: nonEmptyString,
    default: {
      type: 'object',
      additionalProperties: true,
      required: ['decision', 'reason'],
      properties: {
        decision: { type: 'string', enum: [...RULE_DECISIONS] },
        reason: { type: 'string', enum: [...RULE_REASONS] },
      },
    },
    rules: {
      type: 'array',
      items: ruleItemSchema,
    },
  },
};

const sessionAccountInitSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['account_id', 'customer_id', 'balance'],
  properties: {
    account_id: nonEmptyString,
    customer_id: nonEmptyString,
    balance: nonNegativeInteger,
  },
};

const sessionConfigSchema = {
  type: 'object',
  additionalProperties: true,
  required: [
    'night_start',
    'night_end',
    'hold_capacity_per_hour',
    'gap_timeout_ms',
    'accounts',
    'rules',
  ],
  properties: {
    night_start: nightWatchTimestamp,
    night_end: nightWatchTimestamp,
    hold_capacity_per_hour: nonNegativeInteger,
    gap_timeout_ms: nonNegativeInteger,
    accounts: {
      type: 'array',
      items: sessionAccountInitSchema,
    },
    rules: rulesetSchema,
  },
};

function buildEventSchema(type, extraRequired = [], extraProperties = {}) {
  return {
    type: 'object',
    additionalProperties: true,
    required: [...envelopeRequired, ...extraRequired],
    properties: {
      ...envelopeProperties,
      type: { const: type },
      ...extraProperties,
    },
  };
}

/**
 * Complete AJV schemas for all 15 official Night Watch event types.
 * Every object sets `additionalProperties: true` so unlisted fields are ignored per §7.2.
 */
export const EVENT_SCHEMAS = Object.freeze({
  [EVENT_TYPES.SESSION_START]: buildEventSchema(EVENT_TYPES.SESSION_START, ['config'], {
    config: sessionConfigSchema,
  }),

  [EVENT_TYPES.SESSION_END]: buildEventSchema(EVENT_TYPES.SESSION_END),

  [EVENT_TYPES.LOGIN]: buildEventSchema(
    EVENT_TYPES.LOGIN,
    ['customer', 'device_id', 'geo', 'success'],
    {
      customer: customerSchema,
      device_id: nonEmptyString,
      geo: nonEmptyString,
      success: { type: 'boolean' },
    }
  ),

  [EVENT_TYPES.SIM_SWAP]: buildEventSchema(EVENT_TYPES.SIM_SWAP, ['customer'], {
    customer: customerSchema,
  }),

  [EVENT_TYPES.DEVICE_CHANGE]: buildEventSchema(
    EVENT_TYPES.DEVICE_CHANGE,
    ['customer', 'old_device_id', 'new_device_id'],
    {
      customer: customerSchema,
      old_device_id: nonEmptyString,
      new_device_id: nonEmptyString,
    }
  ),

  [EVENT_TYPES.PASSWORD_RESET]: buildEventSchema(
    EVENT_TYPES.PASSWORD_RESET,
    ['customer', 'device_id', 'method'],
    {
      customer: customerSchema,
      device_id: nonEmptyString,
      method: nonEmptyString,
    }
  ),

  [EVENT_TYPES.BENEFICIARY_ADD]: buildEventSchema(
    EVENT_TYPES.BENEFICIARY_ADD,
    ['customer', 'beneficiary'],
    {
      customer: customerSchema,
      beneficiary: beneficiarySchema,
    }
  ),

  [EVENT_TYPES.TRANSFER]: buildEventSchema(
    EVENT_TYPES.TRANSFER,
    ['customer', 'account_id', 'amount', 'rail', 'device_id', 'geo', 'counterparty'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      rail: { type: 'string', enum: [...TRANSFER_RAILS] },
      device_id: nonEmptyString,
      geo: nonEmptyString,
      counterparty: counterpartySchema,
      memo: nullableMemo,
    }
  ),

  [EVENT_TYPES.MFS_CASHOUT]: buildEventSchema(
    EVENT_TYPES.MFS_CASHOUT,
    ['customer', 'account_id', 'amount', 'agent_id', 'geo'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      agent_id: nonEmptyString,
      geo: nonEmptyString,
      memo: nullableMemo,
    }
  ),

  [EVENT_TYPES.CARD_TXN]: buildEventSchema(
    EVENT_TYPES.CARD_TXN,
    ['customer', 'account_id', 'amount', 'card_id', 'merchant', 'entry_mode'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      card_id: nonEmptyString,
      merchant: merchantSchema,
      entry_mode: { type: 'string', enum: [...CARD_ENTRY_MODES] },
    }
  ),

  [EVENT_TYPES.BILL_PAY]: buildEventSchema(
    EVENT_TYPES.BILL_PAY,
    ['customer', 'account_id', 'amount', 'biller_category'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      biller_category: nonEmptyString,
    }
  ),

  [EVENT_TYPES.SALARY_CREDIT]: buildEventSchema(
    EVENT_TYPES.SALARY_CREDIT,
    ['customer', 'account_id', 'amount', 'source'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      source: nonEmptyString,
    }
  ),

  [EVENT_TYPES.REMITTANCE_IN]: buildEventSchema(
    EVENT_TYPES.REMITTANCE_IN,
    ['customer', 'account_id', 'amount', 'source_country'],
    {
      customer: customerSchema,
      account_id: nonEmptyString,
      amount: positiveInteger,
      source_country: nonEmptyString,
    }
  ),

  [EVENT_TYPES.RULES_UPDATE]: buildEventSchema(EVENT_TYPES.RULES_UPDATE, ['rules'], {
    rules: rulesetSchema,
  }),

  [EVENT_TYPES.ANALYST_VERDICT]: buildEventSchema(
    EVENT_TYPES.ANALYST_VERDICT,
    ['ref_seq', 'verdict'],
    {
      ref_seq: positiveInteger,
      verdict: { type: 'string', enum: [...ANALYST_VERDICTS] },
    }
  ),
});
