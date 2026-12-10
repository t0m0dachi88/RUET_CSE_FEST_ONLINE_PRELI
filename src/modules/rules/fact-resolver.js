import { FEATURE_NAMES } from './feature-engine.js';
import { MISSING, getPath, toBigIntExact } from './value-semantics.js';

const BUILTIN_FACTS = new Set([
  'account.balance', 'txn.hour', 'txn.geo_is_home', 'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new', 'counterparty.first_seen_days', 'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

function calendarDayNumber(dateText) {
  if (typeof dateText !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null;
  const [year, month, day] = dateText.split('-').map(Number);
  const value = Date.UTC(year, month - 1, day);
  const check = new Date(value);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return Math.floor(value / 86_400_000);
}

/** Resolves event fields, built-in facts and registry features with per-event memoization. */
export function createFactResolver({
  event,
  availableBalance,
  confirmedFraudPayees = new Set(),
  historyReader,
  featureEngine,
}) {
  const memo = new Map();

  async function resolveBuiltin(name) {
    const isMoneyOut = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'].includes(event.type);
    if (name === 'account.balance') return isMoneyOut ? availableBalance : MISSING;
    if (name === 'txn.hour') {
      if (!isMoneyOut) return MISSING;
      return Number(event.ts.slice(11, 13));
    }
    if (name === 'txn.geo_is_home') {
      if (!isMoneyOut || !Object.hasOwn(event, 'geo') || event.geo === null) return MISSING;
      return event.geo === event.customer?.home_geo;
    }
    if (name === 'txn.amount_pct_of_monthly_avg') {
      if (!isMoneyOut) return MISSING;
      const amount = getPath(event, 'amount');
      const average = getPath(event, 'customer.avg_monthly_out');
      if (amount === MISSING || average === MISSING) return MISSING;
      const divisor = toBigIntExact(average) > 1n ? toBigIntExact(average) : 1n;
      const result = (toBigIntExact(amount) * 100n) / divisor;
      return result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : result;
    }
    if (name === 'counterparty.is_new') {
      if (event.type !== 'TRANSFER') return MISSING;
      return event.counterparty?.first_seen === null;
    }
    if (name === 'counterparty.first_seen_days') {
      if (event.type !== 'TRANSFER' || event.counterparty?.first_seen == null) return MISSING;
      const eventDay = calendarDayNumber(event.ts.slice(0, 10));
      const firstSeenDay = calendarDayNumber(event.counterparty.first_seen);
      if (eventDay === null || firstSeenDay === null) return MISSING;
      return eventDay - firstSeenDay;
    }
    if (name === 'counterparty.confirmed_fraud') {
      if (event.type !== 'TRANSFER') return MISSING;
      return confirmedFraudPayees.has(event.counterparty?.account_id);
    }
    if (name === 'counterparty.mins_since_beneficiary_add') {
      if (event.type !== 'TRANSFER') return MISSING;
      const customerId = event.customer?.id;
      const payeeId = event.counterparty?.account_id;
      if (!customerId || !payeeId || !historyReader?.getLatestBeneficiaryAddTsMs) return MISSING;
      const lastAddedAt = await historyReader.getLatestBeneficiaryAddTsMs(customerId, payeeId);
      if (lastAddedAt === null || lastAddedAt === undefined) return MISSING;
      return Math.floor((Date.parse(event.ts) - lastAddedAt) / 60_000);
    }
    return MISSING;
  }

  async function resolve(name) {
    if (memo.has(name)) return memo.get(name);
    let promise;
    if (name.startsWith('event.')) {
      const value = getPath(event, name.slice('event.'.length));
      promise = Promise.resolve(value);
    } else if (BUILTIN_FACTS.has(name)) {
      promise = resolveBuiltin(name);
    } else if (FEATURE_NAMES.has(name)) {
      promise = featureEngine.computeFeature(name, event, historyReader);
    } else {
      promise = Promise.resolve(MISSING);
    }
    const pending = Promise.resolve(promise);
    memo.set(name, pending);
    try {
      const value = await pending;
      memo.set(name, value);
      return value;
    } catch (error) {
      memo.delete(name);
      throw error;
    }
  }

  async function resolveMany(names) {
    const entries = await Promise.all([...names].map(async (name) => [name, await resolve(name)]));
    return new Map(entries);
  }

  return Object.freeze({ resolve, resolveMany, memo });
}
