import { COLLECTIONS, EVENT_STATUS, withMongoSession } from './collections.js';

export const EVENTS_INDEXES = Object.freeze([
  {
    key: { session_id: 1, seq: 1 },
    name: 'uniq_events_session_seq',
    unique: true,
  },
  {
    key: { session_id: 1, status: 1, seq: 1 },
    name: 'idx_events_session_status_seq',
  },
  {
    key: { session_id: 1, status: 1, ts_date: 1, seq: 1 },
    name: 'idx_events_session_status_ts_seq',
  },
  {
    key: { session_id: 1, status: 1, account_id: 1, ts_date: 1 },
    name: 'idx_events_session_status_account_ts',
  },
  {
    key: { session_id: 1, status: 1, customer_id: 1, ts_date: 1 },
    name: 'idx_events_session_status_customer_ts',
  },
]);

/**
 * Extracts lightweight entity lookup keys from an event payload so future Feature Engine
 * historical queries can filter cleanly by account, customer, device, card, or counterparty.
 *
 * @param {object} payload
 */
function extractLookupKeys(payload) {
  return {
    account_id: typeof payload?.account_id === 'string' ? payload.account_id : null,
    customer_id: typeof payload?.customer?.id === 'string' ? payload.customer.id : null,
    device_id: typeof payload?.device_id === 'string' ? payload.device_id : null,
    card_id: typeof payload?.card_id === 'string' ? payload.card_id : null,
    counterparty_account_id:
      typeof payload?.counterparty?.account_id === 'string'
        ? payload.counterparty.account_id
        : null,
  };
}

/**
 * Repository for the `events` collection.
 *
 * Guarantees:
 * - Unique `(session_id, seq)` constraint prevents duplicate sequence records.
 * - Preserves original event payload and canonical `payload_hash`.
 * - Separates `PENDING` and `PROCESSED` records.
 * - Historical query interface (`findProcessedHistory`) strictly filters `status: 'PROCESSED'`
 *   so unprocessed pending events and rejected invalid events never leak into feature history.
 *
 * @param {import('mongodb').Db} db
 */
export function createEventsRepository(db) {
  const collection = db.collection(COLLECTIONS.EVENTS);

  async function ensureIndexes() {
    await collection.createIndexes(EVENTS_INDEXES.map((spec) => ({ ...spec })));
  }

  async function insert(eventRecord, options = {}) {
    const now = new Date();
    const status = eventRecord.status || EVENT_STATUS.PENDING;
    const keys = extractLookupKeys(eventRecord.payload);

    const document = {
      session_id: eventRecord.session_id,
      seq: eventRecord.seq,
      type: eventRecord.type,
      ts: eventRecord.ts,
      ts_date: eventRecord.ts_date,
      received_at: eventRecord.received_at,
      status,
      payload_hash: eventRecord.payload_hash,
      payload: structuredClone(eventRecord.payload),
      ...keys,
      created_at: eventRecord.created_at || now,
      processed_at: status === EVENT_STATUS.PROCESSED ? eventRecord.processed_at || now : null,
    };

    await collection.insertOne(document, withMongoSession(options));
    return document;
  }

  async function findBySessionAndSeq(sessionId, seq, options = {}) {
    return collection.findOne({ session_id: sessionId, seq }, withMongoSession(options));
  }

  async function markProcessed(sessionId, seq, options = {}) {
    const now = new Date();
    const result = await collection.findOneAndUpdate(
      { session_id: sessionId, seq },
      {
        $set: {
          status: EVENT_STATUS.PROCESSED,
          processed_at: now,
        },
      },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );

    return result && typeof result === 'object' && 'value' in result ? result.value : result;
  }

  /**
   * Feature-Engine-ready history query.
   * Strictly returns ONLY `status: 'PROCESSED'` events for the given `session_id`,
   * ordered by `seq` ascending. Pending events are never included.
   *
   * @param {string} sessionId
   * @param {object} [filters]
   * @param {string[]} [filters.types]
   * @param {string} [filters.accountId]
   * @param {string} [filters.customerId]
   * @param {string} [filters.deviceId]
   * @param {string} [filters.cardId]
   * @param {string} [filters.counterpartyAccountId]
   * @param {Date} [filters.fromTs]
   * @param {Date} [filters.toTs]
   * @param {number} [filters.beforeSeq]
   * @param {object} [options]
   */
  async function findProcessedHistory(sessionId, filters = {}, options = {}) {
    const query = {
      session_id: sessionId,
      status: EVENT_STATUS.PROCESSED,
    };

    if (Array.isArray(filters.types) && filters.types.length > 0) {
      query.type = { $in: filters.types };
    }
    if (filters.accountId !== undefined) {
      query.account_id = filters.accountId;
    }
    if (filters.customerId !== undefined) {
      query.customer_id = filters.customerId;
    }
    if (filters.deviceId !== undefined) {
      query.device_id = filters.deviceId;
    }
    if (filters.cardId !== undefined) {
      query.card_id = filters.cardId;
    }
    if (filters.counterpartyAccountId !== undefined) {
      query.counterparty_account_id = filters.counterpartyAccountId;
    }
    if (filters.fromTs || filters.toTs) {
      query.ts_date = {};
      if (filters.fromTs) {
        query.ts_date.$gte = filters.fromTs;
      }
      if (filters.toTs) {
        query.ts_date.$lte = filters.toTs;
      }
    }
    if (Number.isInteger(filters.beforeSeq)) {
      query.seq = { $lt: filters.beforeSeq };
    }

    return collection
      .find(query, withMongoSession(options))
      .sort({ seq: 1 })
      .toArray();
  }

  async function findPendingBySession(sessionId, options = {}) {
    return collection
      .find(
        { session_id: sessionId, status: EVENT_STATUS.PENDING },
        withMongoSession(options)
      )
      .sort({ seq: 1 })
      .toArray();
  }

  return {
    collectionName: COLLECTIONS.EVENTS,
    ensureIndexes,
    insert,
    findBySessionAndSeq,
    markProcessed,
    findProcessedHistory,
    findPendingBySession,
  };
}
