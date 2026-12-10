/**
 * Official Night Watch event types and domain enumerations
 * per Problem Statement §7.3–§7.7, §8.3, and Rule Language §1.2.
 */

export const EVENT_TYPES = Object.freeze({
  SESSION_START: 'SESSION_START',
  SESSION_END: 'SESSION_END',
  LOGIN: 'LOGIN',
  SIM_SWAP: 'SIM_SWAP',
  DEVICE_CHANGE: 'DEVICE_CHANGE',
  PASSWORD_RESET: 'PASSWORD_RESET',
  BENEFICIARY_ADD: 'BENEFICIARY_ADD',
  TRANSFER: 'TRANSFER',
  MFS_CASHOUT: 'MFS_CASHOUT',
  CARD_TXN: 'CARD_TXN',
  BILL_PAY: 'BILL_PAY',
  SALARY_CREDIT: 'SALARY_CREDIT',
  REMITTANCE_IN: 'REMITTANCE_IN',
  RULES_UPDATE: 'RULES_UPDATE',
  ANALYST_VERDICT: 'ANALYST_VERDICT',
});

export const ALL_EVENT_TYPES = Object.freeze(Object.values(EVENT_TYPES));

export const VALID_EVENT_TYPE_SET = new Set(ALL_EVENT_TYPES);

export const MONEY_IN_EVENT_TYPES = new Set([
  EVENT_TYPES.SALARY_CREDIT,
  EVENT_TYPES.REMITTANCE_IN,
]);

export const MONEY_OUT_EVENT_TYPES = new Set([
  EVENT_TYPES.TRANSFER,
  EVENT_TYPES.MFS_CASHOUT,
  EVENT_TYPES.CARD_TXN,
  EVENT_TYPES.BILL_PAY,
]);

export const MONEY_EVENT_TYPES = new Set([
  ...MONEY_IN_EVENT_TYPES,
  ...MONEY_OUT_EVENT_TYPES,
]);

export const CUSTOMER_SEGMENTS = Object.freeze([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
]);

export const AGE_BANDS = Object.freeze([
  '18-25',
  '26-35',
  '36-45',
  '46-59',
  '60+',
]);

export const TRANSFER_RAILS = Object.freeze([
  'NPSB',
  'BEFTN',
  'RTGS',
  'INTERNAL',
]);

export const CARD_ENTRY_MODES = Object.freeze(['ONLINE', 'POS']);

export const ANALYST_VERDICTS = Object.freeze(['FRAUD', 'LEGIT']);

export const RULE_DECISIONS = Object.freeze(['APPROVE', 'HOLD', 'DECLINE']);

export const RULE_REASONS = Object.freeze([
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  'NONE',
]);

/**
 * Standard ACK response body for non-money events per Problem Statement §8.2.
 */
export const STANDARD_ACK_BODY = Object.freeze({
  decision: 'ACK',
  reason_codes: Object.freeze(['NONE']),
  matched_rules: Object.freeze([]),
  actions: Object.freeze([]),
});
