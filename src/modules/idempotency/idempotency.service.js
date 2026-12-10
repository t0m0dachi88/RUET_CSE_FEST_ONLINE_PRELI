import { EVENT_STATUS, isDuplicateKeyError } from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import { hashPayload } from '../../utils/hash.js';
import { toNightWatchDate } from '../../utils/time.js';
import { createInFlightCoordinator } from './coordinator.js';

export const IDEMPOTENCY_OUTCOMES = Object.freeze({
  RESERVED: 'RESERVED',
  REPLAY: 'REPLAY',
  PENDING_DUPLICATE: 'PENDING_DUPLICATE',
});

/**
 * Idempotency Service (Sprint 2).
 *
 * Guarantees:
 * - Events are uniquely identified by `(session_id, seq)`.
 * - Payload is canonically hashed (SHA-256) independent of key ordering; root-level received_at is excluded per organizer clarification.
 * - Same `(session_id, seq)` + same payload returns exact stored HTTP status & body once available.
 * - Same `(session_id, seq)` + different payload throws `409 PAYLOAD_MISMATCH`.
 * - Atomic reservation via MongoDB unique index `{ session_id: 1, seq: 1 }` prevents concurrent
 *   duplicate requests from applying side effects twice.
 * - If an event is currently `PENDING`, returns `PENDING_DUPLICATE` along with a coordination
 *   hook (`waitForResponse`) for the future ordering processor rather than inventing a response.
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} deps.eventsRepo
 * @param {ReturnType<import('../../repositories/responses.repository.js').createResponsesRepository>} deps.responsesRepo
 * @param {ReturnType<import('../../repositories/transactionManager.js').createTransactionManager> | null} [deps.transactionManager]
 * @param {ReturnType<typeof createInFlightCoordinator>} [deps.coordinator]
 * @param {import('pino').Logger} [deps.logger]
 */
export function createIdempotencyService({
  eventsRepo,
  responsesRepo,
  transactionManager = null,
  coordinator = createInFlightCoordinator(),
  logger,
}) {
  function computePayloadHash(payload) {
    return hashPayload(payload);
  }

  function createMismatchError(sessionId, seq) {
    return new AppError({
      statusCode: 409,
      code: ERROR_CODES.PAYLOAD_MISMATCH,
      message: `Payload mismatch for existing event (${sessionId}, seq=${seq})`,
    });
  }

  /**
   * Inspects persisted responses and events for `(sessionId, seq)` against `payloadHash`.
   *
   * Returns:
   * - `{ outcome: 'REPLAY', response: { statusCode, body }, payloadHash }` if response exists with same hash
   * - `{ outcome: 'PENDING_DUPLICATE', event, payloadHash, waitForResponse }` if pending event exists with same hash
   * - `null` if no record exists yet
   *
   * Throws `AppError(409, PAYLOAD_MISMATCH)` if an existing record has a different payload hash.
   */
  async function checkExisting(sessionId, seq, payloadHash, options = {}) {
    const storedResponse = await responsesRepo.findBySessionAndSeq(sessionId, seq, {
      session: options.mongoSession,
    });

    if (storedResponse) {
      if (storedResponse.payload_hash !== payloadHash) {
        throw createMismatchError(sessionId, seq);
      }

      return {
        outcome: IDEMPOTENCY_OUTCOMES.REPLAY,
        payloadHash,
        response: {
          statusCode: storedResponse.status_code,
          body: structuredClone(storedResponse.body),
        },
      };
    }

    const existingEvent = await eventsRepo.findBySessionAndSeq(sessionId, seq, {
      session: options.mongoSession,
    });

    if (!existingEvent) {
      return null;
    }

    if (existingEvent.payload_hash !== payloadHash) {
      throw createMismatchError(sessionId, seq);
    }

    // Handle race where response was committed right between the two lookups
    if (existingEvent.status === EVENT_STATUS.PROCESSED) {
      const committedResponse = await responsesRepo.findBySessionAndSeq(sessionId, seq, {
        session: options.mongoSession,
      });
      if (committedResponse) {
        return {
          outcome: IDEMPOTENCY_OUTCOMES.REPLAY,
          payloadHash,
          response: {
            statusCode: committedResponse.status_code,
            body: structuredClone(committedResponse.body),
          },
        };
      }
    }

    return {
      outcome: IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE,
      payloadHash,
      event: existingEvent,
      waitForResponse: async (waitOptions = {}) => {
        const awaited = await coordinator.waitForResponse(sessionId, seq, waitOptions);
        if (awaited) {
          return awaited;
        }
        // Fallback: check persisted store in case primary finished just before wait attached
        const latest = await getStoredResponse(sessionId, seq);
        if (latest) {
          return { statusCode: latest.statusCode, body: latest.body };
        }
        return null;
      },
    };
  }

  /**
   * Atomically reserves `(event.session_id, event.seq)` as `PENDING` in MongoDB.
   * Only ONE concurrent caller can receive `{ outcome: 'RESERVED' }`; all concurrent
   * duplicates hit the MongoDB unique index `{ session_id: 1, seq: 1 }` and resolve cleanly
   * to `REPLAY`, `PENDING_DUPLICATE`, or `409 PAYLOAD_MISMATCH`.
   *
   * @param {object} event - Structurally validated event object
   * @param {object} [options]
   * @param {import('mongodb').ClientSession} [options.mongoSession]
   */
  async function reserveSlot(event, options = {}) {
    const { session_id: sessionId, seq } = event;
    const payloadHash = computePayloadHash(event);

    const preCheck = await checkExisting(sessionId, seq, payloadHash, options);
    if (preCheck) {
      return preCheck;
    }

    const pendingRecord = {
      session_id: sessionId,
      seq,
      type: event.type,
      ts: event.ts,
      ts_date: toNightWatchDate(event.ts),
      received_at: event.received_at,
      status: EVENT_STATUS.PENDING,
      payload_hash: payloadHash,
      payload: event,
    };

    try {
      const inserted = await eventsRepo.insert(pendingRecord, { session: options.mongoSession });
      coordinator.track(sessionId, seq);

      logger?.debug({ sessionId, seq, type: event.type }, 'Reserved idempotency slot');
      return {
        outcome: IDEMPOTENCY_OUTCOMES.RESERVED,
        payloadHash,
        event: inserted,
      };
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }

      logger?.debug(
        { sessionId, seq, type: event.type },
        'Concurrent duplicate hit unique index on (session_id, seq)'
      );

      const resolved = await checkExisting(sessionId, seq, payloadHash, options);
      if (resolved) {
        return resolved;
      }

      throw error;
    }
  }

  /**
   * Records the exact final HTTP response for `(sessionId, seq)` and transitions the event
   * from `PENDING` to `PROCESSED` atomically, then wakes any waiting duplicate callers.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {string} params.payloadHash
   * @param {number} params.statusCode
   * @param {object} params.body
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   */
  async function completeSlot({ sessionId, seq, payloadHash, statusCode, body, mongoSession }) {
    const responseRecord = {
      session_id: sessionId,
      seq,
      payload_hash: payloadHash,
      status_code: statusCode,
      body,
    };

    const executeWrite = async (activeSession) => {
      await responsesRepo.insert(responseRecord, { session: activeSession });
      await eventsRepo.markProcessed(sessionId, seq, { session: activeSession });
    };

    if (mongoSession) {
      await executeWrite(mongoSession);
    } else if (transactionManager) {
      await transactionManager.withTransaction(executeWrite);
    } else {
      await executeWrite(undefined);
    }

    const stored = {
      statusCode,
      body: structuredClone(body),
    };

    coordinator.resolve(sessionId, seq, stored);
    return stored;
  }

  /**
   * Notifies waiters if processing of a reserved slot fails before response storage.
   */
  function failSlot({ sessionId, seq, error }) {
    coordinator.reject(sessionId, seq, error);
  }

  /**
   * Retrieves the exact stored HTTP response for `(sessionId, seq)` if available.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {object} [options]
   */
  async function getStoredResponse(sessionId, seq, options = {}) {
    const doc = await responsesRepo.findBySessionAndSeq(sessionId, seq, {
      session: options.mongoSession,
    });
    if (!doc) {
      return null;
    }
    return {
      statusCode: doc.status_code,
      body: structuredClone(doc.body),
      payloadHash: doc.payload_hash,
    };
  }

  return {
    computePayloadHash,
    checkExisting,
    reserveSlot,
    completeSlot,
    failSlot,
    getStoredResponse,
    coordinator,
  };
}
