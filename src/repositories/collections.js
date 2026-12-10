/**
 * MongoDB collection names and lifecycle enums for Night Watch core backend persistence.
 */
export const COLLECTIONS = Object.freeze({
  SESSIONS: 'sessions',
  ACCOUNTS: 'accounts',
  EVENTS: 'events',
  RESPONSES: 'responses',
  HOLDS: 'holds',
  LEDGER_ENTRIES: 'ledger_entries',
  ANALYST_CAPACITIES: 'analyst_capacities',
  CONFIRMED_FRAUD_PAYEES: 'confirmed_fraud_payees',
});

export const SESSION_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  ENDED: 'ENDED',
});

export const EVENT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PROCESSED: 'PROCESSED',
});

export const HOLD_STATUS = Object.freeze({
  OPEN: 'OPEN',
  RELEASED: 'RELEASED',
  CAPTURED: 'CAPTURED',
});

export const LEDGER_ENTRY_TYPES = Object.freeze({
  CREDIT: 'CREDIT',
  DEBIT: 'DEBIT',
  HOLD_RESERVE: 'HOLD_RESERVE',
  HOLD_RELEASE: 'HOLD_RELEASE',
  HOLD_CAPTURE: 'HOLD_CAPTURE',
  INTERNAL_CREDIT: 'INTERNAL_CREDIT',
  FREEZE: 'FREEZE',
});

/**
 * Checks whether a MongoDB driver error is a duplicate key violation (E11000).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isDuplicateKeyError(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }
  if (error.code === 11000) {
    return true;
  }
  if (Array.isArray(error.writeErrors)) {
    return error.writeErrors.some((writeErr) => writeErr?.code === 11000);
  }
  return false;
}

/**
 * Builds MongoDB operation options object, propagating an active transaction session when present.
 *
 * @param {object} [options]
 * @param {import('mongodb').ClientSession} [options.session]
 * @returns {object}
 */
export function withMongoSession(options = {}) {
  return options?.session ? { session: options.session } : {};
}
