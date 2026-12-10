import { EVENT_STATUS } from '../../repositories/collections.js';
import { hashPayload } from '../../utils/hash.js';
import { toNightWatchDate } from '../../utils/time.js';

/**
 * Event Persistence Service (Sprint 2).
 *
 * Responsibilities:
 * - Persists structurally validated events preserving original payload and canonical payload hash.
 * - Strictly distinguishes `PENDING` vs `PROCESSED` events.
 * - Never stores invalid events (validates via `eventValidator` when provided).
 * - Exposes a Feature-Engine-ready read interface (`getProcessedHistory`) that strictly excludes
 *   pending/unprocessed events. Does NOT compute any fraud features in Sprint 2.
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} deps.eventsRepo
 * @param {ReturnType<import('./validator.js').createEventValidator>} [deps.eventValidator]
 * @param {import('pino').Logger} [deps.logger]
 */
export function createEventPersistenceService({ eventsRepo, eventValidator, logger }) {
  function buildEventRecord(event, { status, payloadHash }) {
    return {
      session_id: event.session_id,
      seq: event.seq,
      type: event.type,
      ts: event.ts,
      ts_date: toNightWatchDate(event.ts),
      received_at: event.received_at,
      status,
      payload_hash: payloadHash || hashPayload(event),
      payload: event,
    };
  }

  /**
   * Stores a valid event in `PENDING` state prior to ordered processing.
   *
   * @param {object} event
   * @param {object} [options]
   * @param {string} [options.payloadHash]
   * @param {boolean} [options.skipValidation=false]
   * @param {import('mongodb').ClientSession} [options.mongoSession]
   */
  async function persistPendingEvent(event, options = {}) {
    if (!options.skipValidation && eventValidator) {
      eventValidator.validateStructure(event);
    }

    const record = buildEventRecord(event, {
      status: EVENT_STATUS.PENDING,
      payloadHash: options.payloadHash,
    });

    const persisted = await eventsRepo.insert(record, { session: options.mongoSession });
    logger?.debug(
      { sessionId: event.session_id, seq: event.seq, type: event.type, status: EVENT_STATUS.PENDING },
      'Persisted pending event'
    );
    return persisted;
  }

  /**
   * Stores a valid event directly in `PROCESSED` state (e.g., atomic SESSION_START / SESSION_END).
   *
   * @param {object} event
   * @param {object} [options]
   * @param {string} [options.payloadHash]
   * @param {boolean} [options.skipValidation=false]
   * @param {import('mongodb').ClientSession} [options.mongoSession]
   */
  async function persistProcessedEvent(event, options = {}) {
    if (!options.skipValidation && eventValidator) {
      eventValidator.validateStructure(event);
    }

    const record = buildEventRecord(event, {
      status: EVENT_STATUS.PROCESSED,
      payloadHash: options.payloadHash,
    });

    const persisted = await eventsRepo.insert(record, { session: options.mongoSession });
    logger?.debug(
      { sessionId: event.session_id, seq: event.seq, type: event.type, status: EVENT_STATUS.PROCESSED },
      'Persisted processed event'
    );
    return persisted;
  }

  /**
   * Marks an existing pending event as `PROCESSED`.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {object} [options]
   * @param {import('mongodb').ClientSession} [options.mongoSession]
   */
  async function markEventProcessed(sessionId, seq, options = {}) {
    return eventsRepo.markProcessed(sessionId, seq, { session: options.mongoSession });
  }

  /**
   * Retrieves a single persisted event by `(session_id, seq)`.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {object} [options]
   */
  async function getEvent(sessionId, seq, options = {}) {
    return eventsRepo.findBySessionAndSeq(sessionId, seq, { session: options.mongoSession });
  }

  /**
   * Feature-Engine-ready read interface for processed event history.
   * Strictly returns ONLY `PROCESSED` events for the specified `session_id` in ascending `seq` order.
   * Pending events and rejected invalid events are guaranteed to be excluded.
   *
   * @param {string} sessionId
   * @param {object} [filters]
   * @param {object} [options]
   */
  async function getProcessedHistory(sessionId, filters = {}, options = {}) {
    return eventsRepo.findProcessedHistory(sessionId, filters, { session: options.mongoSession });
  }

  /**
   * Retrieves currently pending (unprocessed) events for a session.
   *
   * @param {string} sessionId
   * @param {object} [options]
   */
  async function getPendingEvents(sessionId, options = {}) {
    return eventsRepo.findPendingBySession(sessionId, { session: options.mongoSession });
  }

  return {
    persistPendingEvent,
    persistProcessedEvent,
    markEventProcessed,
    getEvent,
    getProcessedHistory,
    getPendingEvents,
  };
}
