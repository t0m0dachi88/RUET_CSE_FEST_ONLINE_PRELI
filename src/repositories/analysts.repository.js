import { COLLECTIONS, isDuplicateKeyError, withMongoSession } from './collections.js';

export const ANALYST_CAPACITIES_INDEXES = Object.freeze([
  {
    key: { session_id: 1, hour_bucket: 1 },
    name: 'uniq_analyst_cap_session_hour',
    unique: true,
  },
]);

export const CONFIRMED_FRAUD_PAYEES_INDEXES = Object.freeze([
  {
    key: { session_id: 1, counterparty_account_id: 1 },
    name: 'uniq_fraud_payees_session_counterparty',
    unique: true,
  },
]);

function unwrapModifyResult(result) {
  return result && typeof result === 'object' && 'value' in result ? result.value : result;
}

/**
 * Repository for `analyst_capacities`: tracks per-session hourly Dhaka hold counts.
 * Capacity is strictly monotonic within an hour and never decremented on hold resolution (§10.3).
 *
 * @param {import('mongodb').Db} db
 */
export function createAnalystCapacitiesRepository(db) {
  const collection = db.collection(COLLECTIONS.ANALYST_CAPACITIES);

  async function ensureIndexes() {
    await collection.createIndexes(ANALYST_CAPACITIES_INDEXES.map((spec) => ({ ...spec })));
  }

  async function findBySessionAndHour(sessionId, hourBucket, options = {}) {
    return collection.findOne(
      { session_id: sessionId, hour_bucket: hourBucket },
      withMongoSession(options)
    );
  }

  /**
   * Atomically consumes 1 hold capacity slot for `(sessionId, hourBucket)` if `used_holds < capacityLimit`.
   * Returns `{ allowed: true, usedHolds }` when consumed, or `{ allowed: false, usedHolds }` when exhausted.
   */
  async function tryConsumeSlot(sessionId, hourBucket, capacityLimit, options = {}) {
    if (capacityLimit <= 0) {
      return { allowed: false, usedHolds: 0 };
    }

    const existing = await findBySessionAndHour(sessionId, hourBucket, options);
    if (!existing) {
      const now = new Date();
      try {
        await collection.insertOne(
          {
            session_id: sessionId,
            hour_bucket: hourBucket,
            used_holds: 1,
            capacity_limit: capacityLimit,
            created_at: now,
            updated_at: now,
          },
          withMongoSession(options)
        );
        return { allowed: true, usedHolds: 1 };
      } catch (err) {
        if (!isDuplicateKeyError(err)) {
          throw err;
        }
        // Concurrent insert raced; fall through to atomic conditional increment
      }
    }

    const updated = unwrapModifyResult(
      await collection.findOneAndUpdate(
        {
          session_id: sessionId,
          hour_bucket: hourBucket,
          used_holds: { $lt: capacityLimit },
        },
        {
          $inc: { used_holds: 1 },
          $set: { updated_at: new Date() },
        },
        {
          returnDocument: 'after',
          ...withMongoSession(options),
        }
      )
    );

    if (updated) {
      return { allowed: true, usedHolds: updated.used_holds };
    }

    const latest = await findBySessionAndHour(sessionId, hourBucket, options);
    return { allowed: false, usedHolds: latest?.used_holds ?? capacityLimit };
  }

  return {
    collectionName: COLLECTIONS.ANALYST_CAPACITIES,
    ensureIndexes,
    findBySessionAndHour,
    tryConsumeSlot,
  };
}

/**
 * Repository for `confirmed_fraud_payees`: tracks payees confirmed fraudulent via FRAUD verdicts per session.
 *
 * @param {import('mongodb').Db} db
 */
export function createConfirmedFraudPayeesRepository(db) {
  const collection = db.collection(COLLECTIONS.CONFIRMED_FRAUD_PAYEES);

  async function ensureIndexes() {
    await collection.createIndexes(CONFIRMED_FRAUD_PAYEES_INDEXES.map((spec) => ({ ...spec })));
  }

  /**
   * Idempotently marks `counterpartyAccountId` as a confirmed fraudster for `sessionId`.
   */
  async function confirmPayee(
    sessionId,
    counterpartyAccountId,
    { verdictSeq, refTransferSeq },
    options = {}
  ) {
    const existing = await collection.findOne(
      { session_id: sessionId, counterparty_account_id: counterpartyAccountId },
      withMongoSession(options)
    );

    if (existing) {
      return { newlyConfirmed: false, record: existing };
    }

    const document = {
      session_id: sessionId,
      counterparty_account_id: counterpartyAccountId,
      confirmed_by_seq: verdictSeq,
      ref_transfer_seq: refTransferSeq,
      created_at: new Date(),
    };

    try {
      await collection.insertOne(document, withMongoSession(options));
      return { newlyConfirmed: true, record: document };
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const raced = await collection.findOne(
          { session_id: sessionId, counterparty_account_id: counterpartyAccountId },
          withMongoSession(options)
        );
        return { newlyConfirmed: false, record: raced };
      }
      throw err;
    }
  }

  async function isConfirmedFraudPayee(sessionId, counterpartyAccountId, options = {}) {
    const doc = await collection.findOne(
      { session_id: sessionId, counterparty_account_id: counterpartyAccountId },
      { projection: { _id: 1 }, ...withMongoSession(options) }
    );
    return Boolean(doc);
  }

  async function findBySessionId(sessionId, options = {}) {
    return collection
      .find({ session_id: sessionId }, withMongoSession(options))
      .sort({ created_at: 1 })
      .toArray();
  }

  return {
    collectionName: COLLECTIONS.CONFIRMED_FRAUD_PAYEES,
    ensureIndexes,
    confirmPayee,
    isConfirmedFraudPayee,
    findBySessionId,
  };
}
