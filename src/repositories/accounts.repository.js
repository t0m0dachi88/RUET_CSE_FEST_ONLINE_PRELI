import { COLLECTIONS, withMongoSession } from './collections.js';

export const ACCOUNTS_INDEXES = Object.freeze([
  {
    key: { session_id: 1, account_id: 1 },
    name: 'uniq_accounts_session_account',
    unique: true,
  },
  {
    key: { session_id: 1, customer_id: 1 },
    name: 'uniq_accounts_session_customer',
    unique: true,
  },
]);

function unwrapModifyResult(result) {
  return result && typeof result === 'object' && 'value' in result ? result.value : result;
}

/**
 * Repository for the `accounts` collection.
 * All account records and atomic financial updates are strictly scoped by `session_id`.
 *
 * `balance` represents the current available balance (opening + credits - debits - open holds).
 * `reserved_balance` tracks funds locked in OPEN holds separately from settled debits.
 *
 * @param {import('mongodb').Db} db
 */
export function createAccountsRepository(db) {
  const collection = db.collection(COLLECTIONS.ACCOUNTS);

  async function ensureIndexes() {
    await collection.createIndexes(ACCOUNTS_INDEXES.map((spec) => ({ ...spec })));
  }

  async function insertManyForSession(sessionId, accounts, options = {}) {
    if (!Array.isArray(accounts) || accounts.length === 0) {
      return [];
    }

    const now = new Date();
    const documents = accounts.map((acc) => ({
      session_id: sessionId,
      account_id: acc.account_id,
      customer_id: acc.customer_id,
      opening_balance: acc.balance,
      balance: acc.balance,
      reserved_balance: 0,
      frozen: false,
      frozen_at_seq: null,
      created_at: now,
      updated_at: now,
    }));

    await collection.insertMany(documents, {
      ordered: true,
      ...withMongoSession(options),
    });

    return documents;
  }

  async function findBySessionId(sessionId, options = {}) {
    return collection
      .find({ session_id: sessionId }, withMongoSession(options))
      .sort({ account_id: 1 })
      .toArray();
  }

  async function findBySessionAndAccountId(sessionId, accountId, options = {}) {
    return collection.findOne(
      { session_id: sessionId, account_id: accountId },
      withMongoSession(options)
    );
  }

  async function existsInSession(sessionId, accountId, options = {}) {
    const doc = await collection.findOne(
      { session_id: sessionId, account_id: accountId },
      { projection: { _id: 1 }, ...withMongoSession(options) }
    );
    return Boolean(doc);
  }

  async function findExistingAccountIds(sessionId, accountIds, options = {}) {
    const uniqueIds = [...new Set(accountIds)];
    if (uniqueIds.length === 0) {
      return new Set();
    }

    const docs = await collection
      .find(
        { session_id: sessionId, account_id: { $in: uniqueIds } },
        { projection: { account_id: 1 }, ...withMongoSession(options) }
      )
      .toArray();

    return new Set(docs.map((doc) => doc.account_id));
  }

  /**
   * Credits an account's available balance (allowed even if account is frozen per §10.1).
   */
  async function creditBalance(sessionId, accountId, amount, options = {}) {
    const result = await collection.findOneAndUpdate(
      { session_id: sessionId, account_id: accountId },
      {
        $inc: { balance: amount },
        $set: { updated_at: new Date() },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  /**
   * Atomically debits available balance only if account is NOT frozen and has sufficient funds.
   */
  async function debitBalance(sessionId, accountId, amount, options = {}) {
    const result = await collection.findOneAndUpdate(
      {
        session_id: sessionId,
        account_id: accountId,
        frozen: false,
        balance: { $gte: amount },
      },
      {
        $inc: { balance: -amount },
        $set: { updated_at: new Date() },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  /**
   * Atomically reserves `amount` for a HOLD (decrements available `balance`, increments `reserved_balance`).
   */
  async function reserveBalance(sessionId, accountId, amount, options = {}) {
    const result = await collection.findOneAndUpdate(
      {
        session_id: sessionId,
        account_id: accountId,
        frozen: false,
        balance: { $gte: amount },
      },
      {
        $inc: { balance: -amount, reserved_balance: amount },
        $set: { updated_at: new Date() },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  /**
   * Releases a previously reserved hold back to available balance (on analyst FRAUD verdict).
   */
  async function releaseReservedBalance(sessionId, accountId, amount, options = {}) {
    const result = await collection.findOneAndUpdate(
      {
        session_id: sessionId,
        account_id: accountId,
        reserved_balance: { $gte: amount },
      },
      {
        $inc: { balance: amount, reserved_balance: -amount },
        $set: { updated_at: new Date() },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  /**
   * Captures a previously reserved hold into a final debit (on analyst LEGIT verdict).
   * Available balance was already reduced upon reservation, so only `reserved_balance` decreases.
   */
  async function captureReservedBalance(sessionId, accountId, amount, options = {}) {
    const result = await collection.findOneAndUpdate(
      {
        session_id: sessionId,
        account_id: accountId,
        reserved_balance: { $gte: amount },
      },
      {
        $inc: { reserved_balance: -amount },
        $set: { updated_at: new Date() },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  /**
   * Irreversibly freezes an account for the remainder of the session (§10.5).
   */
  async function freezeAccount(sessionId, accountId, seq, options = {}) {
    const result = await collection.findOneAndUpdate(
      { session_id: sessionId, account_id: accountId },
      {
        $set: {
          frozen: true,
          frozen_at_seq: seq,
          updated_at: new Date(),
        },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );
    return unwrapModifyResult(result);
  }

  return {
    collectionName: COLLECTIONS.ACCOUNTS,
    ensureIndexes,
    insertManyForSession,
    findBySessionId,
    findBySessionAndAccountId,
    existsInSession,
    findExistingAccountIds,
    creditBalance,
    debitBalance,
    reserveBalance,
    releaseReservedBalance,
    captureReservedBalance,
    freezeAccount,
  };
}
