import { COLLECTIONS, withMongoSession } from './collections.js';

export const LEDGER_INDEXES = Object.freeze([
  {
    key: { session_id: 1, event_seq: 1, account_id: 1, entry_type: 1 },
    name: 'uniq_ledger_session_seq_account_type',
    unique: true,
  },
  {
    key: { session_id: 1, account_id: 1, event_seq: 1 },
    name: 'idx_ledger_session_account_seq',
  },
]);

/**
 * Repository for the `ledger_entries` collection.
 * Provides an immutable audit trail and unique-index safeguard against duplicate debits/credits.
 *
 * @param {import('mongodb').Db} db
 */
export function createLedgerRepository(db) {
  const collection = db.collection(COLLECTIONS.LEDGER_ENTRIES);

  async function ensureIndexes() {
    await collection.createIndexes(LEDGER_INDEXES.map((spec) => ({ ...spec })));
  }

  async function insert(entry, options = {}) {
    const document = {
      session_id: entry.session_id,
      event_seq: entry.event_seq,
      ref_seq: entry.ref_seq ?? null,
      account_id: entry.account_id,
      entry_type: entry.entry_type,
      amount: entry.amount,
      balance_after: entry.balance_after,
      reserved_balance_after: entry.reserved_balance_after,
      created_at: entry.created_at || new Date(),
    };

    await collection.insertOne(document, withMongoSession(options));
    return document;
  }

  async function findBySessionAndAccount(sessionId, accountId, options = {}) {
    return collection
      .find({ session_id: sessionId, account_id: accountId }, withMongoSession(options))
      .sort({ event_seq: 1 })
      .toArray();
  }

  async function findBySessionAndEventSeq(sessionId, eventSeq, options = {}) {
    return collection
      .find({ session_id: sessionId, event_seq: eventSeq }, withMongoSession(options))
      .sort({ account_id: 1 })
      .toArray();
  }

  return {
    collectionName: COLLECTIONS.LEDGER_ENTRIES,
    ensureIndexes,
    insert,
    findBySessionAndAccount,
    findBySessionAndEventSeq,
  };
}
