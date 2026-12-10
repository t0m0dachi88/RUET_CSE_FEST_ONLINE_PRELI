import { COLLECTIONS, HOLD_STATUS, withMongoSession } from './collections.js';

export const HOLDS_INDEXES = Object.freeze([
  {
    key: { session_id: 1, event_seq: 1 },
    name: 'uniq_holds_session_event_seq',
    unique: true,
  },
  {
    key: { session_id: 1, status: 1, event_seq: 1 },
    name: 'idx_holds_session_status_seq',
  },
  {
    key: { session_id: 1, account_id: 1, status: 1 },
    name: 'idx_holds_session_account_status',
  },
]);

function unwrapModifyResult(result) {
  return result && typeof result === 'object' && 'value' in result ? result.value : result;
}

/**
 * Repository for the `holds` collection.
 * Tracks reserved HOLD transactions per session and enforces single atomic resolution.
 *
 * @param {import('mongodb').Db} db
 */
export function createHoldsRepository(db) {
  const collection = db.collection(COLLECTIONS.HOLDS);

  async function ensureIndexes() {
    await collection.createIndexes(HOLDS_INDEXES.map((spec) => ({ ...spec })));
  }

  async function create(holdDoc, options = {}) {
    const now = new Date();
    const document = {
      session_id: holdDoc.session_id,
      event_seq: holdDoc.event_seq,
      event_type: holdDoc.event_type,
      account_id: holdDoc.account_id,
      receiver_account_id: holdDoc.receiver_account_id ?? null,
      counterparty_account_id: holdDoc.counterparty_account_id ?? null,
      rail: holdDoc.rail ?? null,
      amount: holdDoc.amount,
      status: HOLD_STATUS.OPEN,
      verdict: null,
      resolved_by_seq: null,
      dhaka_hour_key: holdDoc.dhaka_hour_key,
      created_at: holdDoc.created_at || now,
      resolved_at: null,
    };

    await collection.insertOne(document, withMongoSession(options));
    return document;
  }

  async function findBySessionAndEventSeq(sessionId, eventSeq, options = {}) {
    return collection.findOne(
      { session_id: sessionId, event_seq: eventSeq },
      withMongoSession(options)
    );
  }

  async function findOpenBySession(sessionId, options = {}) {
    return collection
      .find({ session_id: sessionId, status: HOLD_STATUS.OPEN }, withMongoSession(options))
      .sort({ event_seq: 1 })
      .toArray();
  }

  /**
   * Atomically resolves an OPEN hold to `RELEASED` or `CAPTURED`.
   * Returns `null` if the hold does not exist or was already resolved (idempotent guard).
   */
  async function resolveOpenHold(
    sessionId,
    eventSeq,
    { status, verdict, resolvedBySeq },
    options = {}
  ) {
    const result = await collection.findOneAndUpdate(
      {
        session_id: sessionId,
        event_seq: eventSeq,
        status: HOLD_STATUS.OPEN,
      },
      {
        $set: {
          status,
          verdict,
          resolved_by_seq: resolvedBySeq,
          resolved_at: new Date(),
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
    collectionName: COLLECTIONS.HOLDS,
    ensureIndexes,
    create,
    findBySessionAndEventSeq,
    findOpenBySession,
    resolveOpenHold,
  };
}
