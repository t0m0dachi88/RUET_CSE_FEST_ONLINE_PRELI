import { COLLECTIONS, withMongoSession } from './collections.js';

export const RESPONSES_INDEXES = Object.freeze([
  {
    key: { session_id: 1, seq: 1 },
    name: 'uniq_responses_session_seq',
    unique: true,
  },
]);

/**
 * Repository for the `responses` collection.
 * Stores the exact HTTP status code, exact JSON response body, and canonical `payload_hash`
 * keyed uniquely by `(session_id, seq)` for deterministic idempotent replay.
 *
 * @param {import('mongodb').Db} db
 */
export function createResponsesRepository(db) {
  const collection = db.collection(COLLECTIONS.RESPONSES);

  async function ensureIndexes() {
    await collection.createIndexes(RESPONSES_INDEXES.map((spec) => ({ ...spec })));
  }

  async function insert(responseRecord, options = {}) {
    const document = {
      session_id: responseRecord.session_id,
      seq: responseRecord.seq,
      payload_hash: responseRecord.payload_hash,
      status_code: responseRecord.status_code,
      body: structuredClone(responseRecord.body),
      created_at: responseRecord.created_at || new Date(),
    };

    await collection.insertOne(document, withMongoSession(options));
    return document;
  }

  async function findBySessionAndSeq(sessionId, seq, options = {}) {
    return collection.findOne({ session_id: sessionId, seq }, withMongoSession(options));
  }

  return {
    collectionName: COLLECTIONS.RESPONSES,
    ensureIndexes,
    insert,
    findBySessionAndSeq,
  };
}
