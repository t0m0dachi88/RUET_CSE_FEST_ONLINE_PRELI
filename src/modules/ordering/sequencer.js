import { SESSION_STATUS, EVENT_STATUS } from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import { toNightWatchDate } from '../../utils/time.js';
import { EVENT_TYPES, STANDARD_ACK_BODY } from '../events/constants.js';
import { IDEMPOTENCY_OUTCOMES } from '../idempotency/idempotency.service.js';
import { createSessionQueue } from './session-queue.js';

const DEFAULT_GAP_TIMEOUT_MS = 1500;
const DEFAULT_REQUEST_TIMEOUT_MS = 7500;

class PlaceholderNotConsumedError extends Error {
  constructor(response) {
    super('Placeholder response must not consume sequence');
    this.name = 'PlaceholderNotConsumedError';
    this.response = response;
  }
}

function createAckResponse() {
  return {
    statusCode: 200,
    body: {
      decision: STANDARD_ACK_BODY.decision,
      reason_codes: [...STANDARD_ACK_BODY.reason_codes],
      matched_rules: [...STANDARD_ACK_BODY.matched_rules],
      actions: [...STANDARD_ACK_BODY.actions],
    },
  };
}

/**
 * Default injectable event processor used when only Sprint 3 ordering + session lifecycle
 * are wired (Rule Engine, financial ledger, and analyst logic belong to Sprint 4+).
 *
 * - `SESSION_END`: marks session ENDED inside the active transaction and returns `200 ACK`.
 * - All other event types: returns `501 NOT_IMPLEMENTED` placeholder (never persisted or consuming seq).
 */
export function createDefaultOrderedEventProcessor() {
  return async function defaultProcessOrderedEvent(event, context) {
    if (event.type === EVENT_TYPES.SESSION_END) {
      await context.sessionsRepo.markEnded(
        event.session_id,
        { endedAt: toNightWatchDate(event.ts), seq: event.seq },
        { session: context.mongoSession }
      );
      return createAckResponse();
    }

    return {
      statusCode: 501,
      body: {
        error: ERROR_CODES.NOT_IMPLEMENTED,
        placeholder: true,
        message: `Event type ${event.type} reached Sprint 3 ordering boundary, but domain execution (ledger, features, Rule Engine) is not implemented yet.`,
      },
    };
  };
}

/**
 * Session-Aware Event Sequencer (Sprint 3).
 *
 * Responsibilities:
 * - Processes events strictly in `seq` order per `session_id` (never by arrival order, `received_at`, or `ts`).
 * - Buffers out-of-order events (`seq > next_seq_to_process`) and starts the session's configured gap timer.
 * - Cancels gap timers when missing events arrive in time; skips missing slots on timeout and advances to
 *   the lowest buffered `seq`.
 * - Rejects late arrivals for already-skipped sequences with `409 STALE_SEQ`.
 * - Coordinates synchronous HTTP responses for buffered events and concurrent duplicates without fabricating
 *   HTTP 202 or premature responses.
 * - Commits event processing, response storage, event `PROCESSED` status, and sequence advancement atomically
 *   inside a MongoDB transaction.
 * - Delegates actual event execution to an injectable `processOrderedEvent(event, context)` handler.
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/sessions.repository.js').createSessionsRepository>} deps.sessionsRepo
 * @param {ReturnType<import('../../repositories/accounts.repository.js').createAccountsRepository>} [deps.accountsRepo]
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} deps.eventsRepo
 * @param {ReturnType<import('../../repositories/responses.repository.js').createResponsesRepository>} deps.responsesRepo
 * @param {ReturnType<import('../idempotency/idempotency.service.js').createIdempotencyService>} deps.idempotencyService
 * @param {ReturnType<import('../../repositories/transactionManager.js').createTransactionManager> | null} [deps.transactionManager]
 * @param {ReturnType<typeof createSessionQueue>} [deps.sessionQueue]
 * @param {(event: object, context: object) => Promise<{ statusCode: number, body: object }>} [deps.processOrderedEvent]
 * @param {(event: object, context: object) => Promise<object>} [deps.prepareOrderedEvent] - Runs before the MongoDB transaction (e.g. bounded rule compilation).
 * @param {number} [deps.defaultRequestTimeoutMs=7500]
 * @param {import('pino').Logger} [deps.logger]
 */
export function createEventSequencer({
  sessionsRepo,
  accountsRepo = null,
  eventsRepo,
  responsesRepo,
  idempotencyService,
  transactionManager = null,
  sessionQueue = createSessionQueue(),
  processOrderedEvent = createDefaultOrderedEventProcessor(),
  prepareOrderedEvent = null,
  defaultRequestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  logger,
}) {
  /** @type {Map<string, object>} */
  const sessionStates = new Map();
  let shuttingDown = false;

  async function runAtomic(work) {
    if (transactionManager) {
      return transactionManager.withTransaction(work);
    }
    return work(undefined);
  }

  function clearGapTimer(state) {
    if (state.gapTimer !== null) {
      clearTimeout(state.gapTimer);
      state.gapTimer = null;
    }
  }

  function buildInitialSessionState(sessionDoc) {
    const nextSeq =
      sessionDoc.sequence_state?.next_seq_to_process ??
      sessionDoc.sequence_state?.next_expected_seq ??
      2;

    const lastProcessedSeq = sessionDoc.sequence_state?.last_processed_seq ?? 1;

    const persistedDeadline = sessionDoc.sequence_state?.gap_deadline_at
      ? new Date(sessionDoc.sequence_state.gap_deadline_at).getTime()
      : null;

    const skippedSeqs = new Set(
      Array.isArray(sessionDoc.sequence_state?.skipped_seqs)
        ? sessionDoc.sequence_state.skipped_seqs
        : []
    );

    return {
      sessionId: sessionDoc.session_id,
      sessionDoc,
      status: sessionDoc.status || SESSION_STATUS.ACTIVE,
      lastProcessedSeq,
      nextSeqToProcess: nextSeq,
      gapTimeoutMs: sessionDoc.config?.gap_timeout_ms ?? DEFAULT_GAP_TIMEOUT_MS,
      gapDeadlineAt: persistedDeadline,
      gapTimer: null,
      gapTimeoutQueuedForSeq: null,
      skippedSeqs,
      buffer: new Map(),
    };
  }

  function buildSessionSnapshot(state) {
    const base = state.sessionDoc || {};
    const skipped = [...state.skippedSeqs].sort((a, b) => a - b);

    return {
      ...base,
      session_id: state.sessionId,
      status: state.status,
      config: base.config ? { ...base.config } : { gap_timeout_ms: state.gapTimeoutMs },
      ...(base.ruleset_metadata ? { ruleset_metadata: { ...base.ruleset_metadata } } : {}),
      sequence_state: {
        ...(base.sequence_state || {}),
        last_processed_seq: state.lastProcessedSeq,
        next_expected_seq: state.nextSeqToProcess,
        next_seq_to_process: state.nextSeqToProcess,
        gap_deadline_at: state.gapDeadlineAt !== null ? new Date(state.gapDeadlineAt) : null,
        skipped_seqs: skipped,
      },
    };
  }

  /**
   * Loads a session's authoritative sequence position and any persisted PENDING events from MongoDB.
   * Must be called inside `sessionQueue.enqueue(sessionId, ...)`.
   */
  async function ensureSessionStateLoaded(sessionId) {
    const existing = sessionStates.get(sessionId);
    if (existing) {
      return existing;
    }

    const sessionDoc = await sessionsRepo.findBySessionId(sessionId);
    if (!sessionDoc) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_SESSION,
        message: `Unknown session_id: ${sessionId}`,
      });
    }

    const state = buildInitialSessionState(sessionDoc);

    const pendingEvents = await eventsRepo.findPendingBySession(sessionId);
    for (const evtDoc of pendingEvents) {
      if (evtDoc.seq >= state.nextSeqToProcess && !state.skippedSeqs.has(evtDoc.seq)) {
        state.buffer.set(evtDoc.seq, {
          seq: evtDoc.seq,
          event: evtDoc.payload,
          payloadHash: evtDoc.payload_hash,
        });
        idempotencyService.coordinator.track(sessionId, evtDoc.seq);
      }
    }

    sessionStates.set(sessionId, state);
    return state;
  }

  /**
   * Schedules a gap timer for `state.nextSeqToProcess` using either a supplied deadline
   * (used during restart recovery) or `Date.now() + state.gapTimeoutMs`.
   */
  async function scheduleGapTimer(state, { deadlineAt = null, persist = true } = {}) {
    if (shuttingDown) {
      return;
    }

    clearGapTimer(state);
    state.gapTimeoutQueuedForSeq = null;

    const targetSeq = state.nextSeqToProcess;
    const now = Date.now();
    const effectiveDeadline =
      typeof deadlineAt === 'number' ? deadlineAt : now + state.gapTimeoutMs;
    const delayMs = Math.max(0, effectiveDeadline - now);

    state.gapDeadlineAt = effectiveDeadline;

    if (persist) {
      const updatedSessionDoc = await sessionsRepo.setGapDeadline(
        state.sessionId,
        new Date(effectiveDeadline)
      );
      if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
        state.sessionDoc = updatedSessionDoc;
      }
    }

    const timerHandle = setTimeout(() => {
      if (state.gapTimer === timerHandle) {
        state.gapTimer = null;
      }
      if (shuttingDown) {
        return;
      }

      state.gapTimeoutQueuedForSeq = targetSeq;
      sessionQueue
        .enqueue(state.sessionId, async () => {
          await handleGapTimeoutInsideQueue(state.sessionId, targetSeq);
        })
        .catch((err) => {
          logger?.error(
            {
              sessionId: state.sessionId,
              targetSeq,
              err: { name: err?.name, code: err?.code, message: err?.message },
            },
            'Error handling gap timeout'
          );
        });
    }, delayMs);

    state.gapTimer = timerHandle;
    state.gapTimer.unref?.();
  }

  /**
   * Executes inside the per-session queue when the gap timer expires.
   * Skips missing sequence slots `[nextSeqToProcess .. lowestBufferedSeq - 1]`, persists the
   * skipped state atomically, and drains the newly ready buffered events.
   */
  async function handleGapTimeoutInsideQueue(sessionId, expectedTargetSeq) {
    const state = sessionStates.get(sessionId);
    if (!state) {
      return { skipped: [], drained: 0 };
    }

    if (state.gapTimeoutQueuedForSeq === expectedTargetSeq) {
      state.gapTimeoutQueuedForSeq = null;
    }

    if (state.buffer.size === 0) {
      return { skipped: [], drained: 0 };
    }

    // Gap was already filled before this timer callback ran
    if (state.nextSeqToProcess !== expectedTargetSeq) {
      return { skipped: [], drained: 0 };
    }

    const lowestBufferedSeq = Math.min(...state.buffer.keys());
    if (lowestBufferedSeq <= state.nextSeqToProcess) {
      const { drainedCount } = await drainReadyEvents(state);
      return { skipped: [], drained: drainedCount };
    }

    const newlySkipped = [];
    for (let s = state.nextSeqToProcess; s < lowestBufferedSeq; s += 1) {
      state.skippedSeqs.add(s);
      newlySkipped.push(s);
    }

    clearGapTimer(state);
    state.gapDeadlineAt = null;
    state.nextSeqToProcess = lowestBufferedSeq;

    // Persist skipped slots & advanced pointer BEFORE processing buffered events
    // so a crash cannot cause skipped sequences to be accepted after restart.
    const updatedSessionDoc = await sessionsRepo.updateSequenceState(sessionId, {
      nextSeqToProcess: lowestBufferedSeq,
      gapDeadlineAt: null,
      skippedSeqs: [...state.skippedSeqs],
    });
    if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
      state.sessionDoc = updatedSessionDoc;
    }

    logger?.warn(
      { sessionId, skippedSeqs: newlySkipped, advancedToSeq: lowestBufferedSeq },
      'Gap timeout expired; skipped missing sequence slot(s) and advancing sequencer'
    );

    const { drainedCount } = await drainReadyEvents(state);
    return { skipped: newlySkipped, drained: drainedCount };
  }

  /**
   * Executes a single ready event (`item.seq === state.nextSeqToProcess`) inside a MongoDB transaction.
   * Commits domain mutations + response storage + event PROCESSED transition + sequence advancement atomically.
   */
  async function executeOrderedEvent(state, item) {
    const { sessionId } = state;
    const { seq, event, payloadHash } = item;

    let finalResponse = null;
    let updatedSessionDoc = null;

    try {
      // Preparation deliberately runs outside the MongoDB transaction. Rule compilation can
      // involve a bounded remote model call; holding an ACID transaction open during that call
      // risks transaction expiry and wastes database resources. The event is already at the
      // head of its session queue, so no later event can overtake this preparation step.
      const preparationContext = {
        sessionId,
        seq,
        payloadHash,
        session: buildSessionSnapshot(state),
        sessionsRepo,
        accountsRepo,
        eventsRepo,
        responsesRepo,
      };
      const prepared = prepareOrderedEvent
        ? await prepareOrderedEvent(event, preparationContext)
        : undefined;

      await runAtomic(async (mongoSession) => {
        const context = {
          ...preparationContext,
          mongoSession,
          prepared,
        };

        const result = await processOrderedEvent(event, context);

        if (!result || typeof result.statusCode !== 'number' || !result.body) {
          throw new AppError({
            statusCode: 500,
            code: ERROR_CODES.INTERNAL_ERROR,
            message: `Event processor returned invalid response for (${sessionId}, seq=${seq})`,
          });
        }

        // Task 6: A 501 development placeholder must NOT be persisted or consume its sequence
        if (result.statusCode === 501 && result.body?.placeholder === true) {
          throw new PlaceholderNotConsumedError(result);
        }

        finalResponse = {
          statusCode: result.statusCode,
          body: structuredClone(result.body),
        };

        await responsesRepo.insert(
          {
            session_id: sessionId,
            seq,
            payload_hash: payloadHash,
            status_code: finalResponse.statusCode,
            body: finalResponse.body,
          },
          { session: mongoSession }
        );

        await eventsRepo.markProcessed(sessionId, seq, { session: mongoSession });

        if (event.type === EVENT_TYPES.SESSION_END) {
          // Ensure session is marked ENDED atomically (even if custom processor didn't call markEnded)
          await sessionsRepo.markEnded(
            sessionId,
            { endedAt: toNightWatchDate(event.ts), seq },
            { session: mongoSession }
          );
          updatedSessionDoc = await sessionsRepo.updateSequenceState(
            sessionId,
            {
              lastProcessedSeq: seq,
              nextSeqToProcess: seq + 1,
              gapDeadlineAt: null,
              skippedSeqs: [...state.skippedSeqs],
            },
            { session: mongoSession }
          );
        } else {
          updatedSessionDoc = await sessionsRepo.updateSequenceState(
            sessionId,
            {
              lastProcessedSeq: seq,
              nextSeqToProcess: seq + 1,
              gapDeadlineAt: null,
              skippedSeqs: [...state.skippedSeqs],
            },
            { session: mongoSession }
          );
        }
      });

      state.buffer.delete(seq);
      state.lastProcessedSeq = seq;
      state.nextSeqToProcess = seq + 1;
      state.gapDeadlineAt = null;
      state.gapTimeoutQueuedForSeq = null;
      if (event.type === EVENT_TYPES.SESSION_END) {
        state.status = SESSION_STATUS.ENDED;
      }
      if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
        state.sessionDoc = updatedSessionDoc;
      } else {
        state.sessionDoc = buildSessionSnapshot(state);
      }

      idempotencyService.coordinator.resolve(sessionId, seq, finalResponse);
      return finalResponse;
    } catch (error) {
      if (error instanceof PlaceholderNotConsumedError) {
        state.buffer.delete(seq);
        idempotencyService.coordinator.resolve(sessionId, seq, error.response);
        return error.response;
      }

      state.buffer.delete(seq);
      idempotencyService.coordinator.reject(sessionId, seq, error);
      throw error;
    }
  }

  /**
   * Drains all contiguous buffered events starting from `state.nextSeqToProcess`.
   * Isolates per-event errors so a failure on a subsequent buffered event (e.g., seq 4)
   * never corrupts the already-committed response of an earlier event (e.g., seq 3).
   * If higher-seq events remain buffered after draining, starts a fresh gap timer for the next gap.
   */
  async function drainReadyEvents(state) {
    let drainedCount = 0;
    /** @type {Map<number, { response?: object, error?: unknown }>} */
    const outcomes = new Map();

    while (state.buffer.has(state.nextSeqToProcess)) {
      clearGapTimer(state);
      const nextItem = state.buffer.get(state.nextSeqToProcess);
      try {
        const response = await executeOrderedEvent(state, nextItem);
        outcomes.set(nextItem.seq, { response });
        if (!(response.statusCode === 501 && response.body?.placeholder === true)) {
          drainedCount += 1;
        }
      } catch (error) {
        outcomes.set(nextItem.seq, { error });
        logger?.error(
          {
            sessionId: state.sessionId,
            seq: nextItem.seq,
            err: { name: error?.name, code: error?.code, message: error?.message },
          },
          'Ordered event execution failed; isolating error and pausing drain for session'
        );
        break;
      }
    }

    if (state.buffer.size > 0) {
      // Higher-seq events remain buffered behind a new missing sequence slot
      if (state.gapTimer === null && state.gapTimeoutQueuedForSeq !== state.nextSeqToProcess) {
        await scheduleGapTimer(state, { persist: true });
      }
    } else {
      clearGapTimer(state);
      state.gapTimeoutQueuedForSeq = null;
      if (state.gapDeadlineAt !== null) {
        state.gapDeadlineAt = null;
        const updatedSessionDoc = await sessionsRepo.setGapDeadline(state.sessionId, null);
        if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
          state.sessionDoc = updatedSessionDoc;
        }
      }
    }

    return { drainedCount, outcomes };
  }

  /**
   * Submits a structurally and reference-validated event (other than `SESSION_START`)
   * into the per-session sequencer and returns its final synchronous HTTP response.
   *
   * @param {object} event
   * @param {object} [options]
   * @param {number} [options.requestTimeoutMs]
   * @returns {Promise<{ statusCode: number, body: object, replayed: boolean }>}
   */
  async function submitEvent(event, options = {}) {
    const { session_id: sessionId, seq } = event;
    if (shuttingDown) {
      throw new AppError({
        statusCode: 503,
        code: ERROR_CODES.INTERNAL_ERROR,
        message: `Sequencer is shutting down; cannot accept event (${sessionId}, seq=${seq})`,
      });
    }

    const payloadHash = idempotencyService.computePayloadHash(event);
    const requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;

    // Fast-path immutable replay/mismatch check against already-committed responses
    const storedResponse = await responsesRepo.findBySessionAndSeq(sessionId, seq);
    if (storedResponse) {
      if (storedResponse.payload_hash !== payloadHash) {
        throw new AppError({
          statusCode: 409,
          code: ERROR_CODES.PAYLOAD_MISMATCH,
          message: `Payload mismatch for existing event (${sessionId}, seq=${seq})`,
        });
      }
      return {
        statusCode: storedResponse.status_code,
        body: structuredClone(storedResponse.body),
        replayed: true,
      };
    }

    // Admission, stale-seq check, reservation, buffering, and contiguous draining run serially per session
    const admission = await sessionQueue.enqueue(sessionId, async () => {
      if (shuttingDown) {
        throw new AppError({
          statusCode: 503,
          code: ERROR_CODES.INTERNAL_ERROR,
          message: `Sequencer is shutting down; cannot accept event (${sessionId}, seq=${seq})`,
        });
      }

      const state = await ensureSessionStateLoaded(sessionId);

      // SESSION_END is the final event in a night. Exact duplicates were handled by the
      // immutable response fast path above; no new event may mutate an ENDED session.
      if (state.status === SESSION_STATUS.ENDED) {
        throw new AppError({
          statusCode: 409,
          code: ERROR_CODES.STALE_SEQ,
          message: `Session ${sessionId} has already ended`,
        });
      }

      // Re-check idempotency inside the session critical section
      const existing = await idempotencyService.checkExisting(sessionId, seq, payloadHash);
      if (existing?.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
        return {
          mode: 'IMMEDIATE',
          result: {
            statusCode: existing.response.statusCode,
            body: existing.response.body,
            replayed: true,
          },
        };
      }

      let reuseOrphanedPending = false;

      if (existing?.outcome === IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE) {
        if (seq < state.nextSeqToProcess || state.skippedSeqs.has(seq)) {
          throw new AppError({
            statusCode: 409,
            code: ERROR_CODES.STALE_SEQ,
            message: `Sequence ${seq} is stale for session ${sessionId} (next expected: ${state.nextSeqToProcess})`,
          });
        }

        if (state.buffer.has(seq)) {
          // Ensure waiter handle exists even if this pending event was recovered after a restart
          if (!idempotencyService.coordinator.hasPending(sessionId, seq)) {
            idempotencyService.coordinator.track(sessionId, seq);
          }
          const waitPromise = idempotencyService.coordinator.waitForResponse(sessionId, seq, {
            timeoutMs: requestTimeoutMs,
          });
          waitPromise.catch(() => {});
          return {
            mode: 'WAIT',
            replayed: true,
            waitPromise,
          };
        }

        // Event is PENDING in MongoDB but not buffered in memory (e.g., retry after a transient failure
        // or non-consumed 501 placeholder): re-track and re-admit it safely.
        idempotencyService.coordinator.track(sessionId, seq);
        reuseOrphanedPending = true;
      }

      // Late event arriving for an already-skipped sequence slot -> 409 STALE_SEQ
      if (seq < state.nextSeqToProcess || state.skippedSeqs.has(seq)) {
        throw new AppError({
          statusCode: 409,
          code: ERROR_CODES.STALE_SEQ,
          message: `Sequence ${seq} is stale for session ${sessionId} (next expected: ${state.nextSeqToProcess})`,
        });
      }

      if (!reuseOrphanedPending) {
        // Atomically reserve (session_id, seq) as PENDING via MongoDB unique index
        const reservation = await idempotencyService.reserveSlot(event);
        if (reservation.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
          return {
            mode: 'IMMEDIATE',
            result: {
              statusCode: reservation.response.statusCode,
              body: reservation.response.body,
              replayed: true,
            },
          };
        }

        if (reservation.outcome === IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE) {
          if (state.buffer.has(seq)) {
            if (!idempotencyService.coordinator.hasPending(sessionId, seq)) {
              idempotencyService.coordinator.track(sessionId, seq);
            }
            const waitPromise = idempotencyService.coordinator.waitForResponse(sessionId, seq, {
              timeoutMs: requestTimeoutMs,
            });
            waitPromise.catch(() => {});
            return {
              mode: 'WAIT',
              replayed: true,
              waitPromise,
            };
          }

          idempotencyService.coordinator.track(sessionId, seq);
        }
      }

      state.buffer.set(seq, {
        seq,
        event,
        payloadHash,
      });

      if (seq === state.nextSeqToProcess) {
        clearGapTimer(state);
        state.gapTimeoutQueuedForSeq = null;
        const { outcomes } = await drainReadyEvents(state);
        const ownOutcome = outcomes.get(seq);

        if (ownOutcome?.error) {
          throw ownOutcome.error;
        }
        if (ownOutcome?.response) {
          return {
            mode: 'IMMEDIATE',
            result: {
              statusCode: ownOutcome.response.statusCode,
              body: ownOutcome.response.body,
              replayed: false,
            },
          };
        }
      }

      // Out-of-order arrival (seq > nextSeqToProcess): keep buffered and ensure gap timer is running
      if (state.gapTimer === null && state.gapTimeoutQueuedForSeq !== state.nextSeqToProcess) {
        if (state.gapDeadlineAt !== null) {
          await scheduleGapTimer(state, { deadlineAt: state.gapDeadlineAt, persist: false });
        } else {
          await scheduleGapTimer(state, { persist: true });
        }
      }

      const waitPromise = idempotencyService.coordinator.waitForResponse(sessionId, seq, {
        timeoutMs: requestTimeoutMs,
      });
      // Prevent unhandled rejection if settled before outer await attaches
      waitPromise.catch(() => {});

      return {
        mode: 'WAIT',
        replayed: false,
        waitPromise,
      };
    });

    if (admission.mode === 'IMMEDIATE') {
      return admission.result;
    }

    // Wait OUTSIDE the session queue lock so missing earlier events and gap timers can run freely!
    const finalResponse = await admission.waitPromise;
    if (!finalResponse) {
      const persisted = await idempotencyService.getStoredResponse(sessionId, seq);
      if (persisted) {
        return {
          statusCode: persisted.statusCode,
          body: persisted.body,
          replayed: admission.replayed,
        };
      }
      throw new AppError({
        statusCode: 503,
        code: ERROR_CODES.INTERNAL_ERROR,
        message: `No final response produced for (${sessionId}, seq=${seq})`,
      });
    }

    return {
      statusCode: finalResponse.statusCode,
      body: finalResponse.body,
      replayed: admission.replayed,
    };
  }

  /**
   * Restores a single active session's ordering state from MongoDB during startup recovery.
   * Reconciles already-committed responses, drains ready contiguous pending events,
   * and restores or expires persisted gap deadlines safely.
   *
   * @param {object} sessionDoc
   */
  async function recoverSession(sessionDoc) {
    const sessionId = sessionDoc.session_id;

    return sessionQueue.enqueue(sessionId, async () => {
      // Drop any stale in-memory state and load fresh from MongoDB
      const prior = sessionStates.get(sessionId);
      if (prior) {
        clearGapTimer(prior);
        sessionStates.delete(sessionId);
      }

      const state = buildInitialSessionState(sessionDoc);

      const pendingEvents = await eventsRepo.findPendingBySession(sessionId);
      let reconciledCompleted = 0;

      for (const evtDoc of pendingEvents) {
        // Crash recovery safeguard: if a response already exists for this pending event,
        // mark it PROCESSED and advance sequence without re-running business logic.
        const existingResponse = await responsesRepo.findBySessionAndSeq(sessionId, evtDoc.seq);
        if (existingResponse) {
          await eventsRepo.markProcessed(sessionId, evtDoc.seq);
          if (evtDoc.type === EVENT_TYPES.SESSION_END && state.status !== SESSION_STATUS.ENDED) {
            const endedDoc = await sessionsRepo.markEnded(sessionId, {
              endedAt: toNightWatchDate(evtDoc.ts),
              seq: evtDoc.seq,
            });
            state.status = SESSION_STATUS.ENDED;
            if (endedDoc && typeof endedDoc === 'object') {
              state.sessionDoc = endedDoc;
            }
          }
          if (evtDoc.seq >= state.nextSeqToProcess) {
            state.lastProcessedSeq = evtDoc.seq;
            state.nextSeqToProcess = evtDoc.seq + 1;
            const updatedSessionDoc = await sessionsRepo.updateSequenceState(sessionId, {
              lastProcessedSeq: evtDoc.seq,
              nextSeqToProcess: state.nextSeqToProcess,
              gapDeadlineAt: null,
              skippedSeqs: [...state.skippedSeqs],
            });
            if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
              state.sessionDoc = updatedSessionDoc;
            }
          }
          reconciledCompleted += 1;
          continue;
        }

        if (evtDoc.seq < state.nextSeqToProcess || state.skippedSeqs.has(evtDoc.seq)) {
          continue;
        }

        state.buffer.set(evtDoc.seq, {
          seq: evtDoc.seq,
          event: evtDoc.payload,
          payloadHash: evtDoc.payload_hash,
        });
        idempotencyService.coordinator.track(sessionId, evtDoc.seq);
      }

      sessionStates.set(sessionId, state);

      let drainedEvents = 0;
      let skippedSlots = [];

      // 1. Drain any contiguous ready pending events immediately
      if (state.buffer.has(state.nextSeqToProcess)) {
        const { drainedCount } = await drainReadyEvents(state);
        drainedEvents += drainedCount;
      }

      // 2. If buffered events remain behind a gap (and drainReadyEvents didn't already schedule a timer),
      //    honor or expire persisted gap_deadline_at
      if (state.buffer.size > 0 && state.gapTimer === null) {
        const now = Date.now();
        if (state.gapDeadlineAt !== null && state.gapDeadlineAt <= now) {
          const timeoutOutcome = await handleGapTimeoutInsideQueue(
            sessionId,
            state.nextSeqToProcess
          );
          skippedSlots = timeoutOutcome.skipped;
          drainedEvents += timeoutOutcome.drained;
        } else if (state.gapDeadlineAt !== null) {
          await scheduleGapTimer(state, { deadlineAt: state.gapDeadlineAt, persist: false });
        } else {
          await scheduleGapTimer(state, { persist: true });
        }
      } else if (state.buffer.size === 0 && state.gapDeadlineAt !== null) {
        state.gapDeadlineAt = null;
        const updatedSessionDoc = await sessionsRepo.setGapDeadline(sessionId, null);
        if (updatedSessionDoc && typeof updatedSessionDoc === 'object') {
          state.sessionDoc = updatedSessionDoc;
        }
      }

      return {
        sessionId,
        reconciledCompleted,
        drainedEvents,
        bufferedEvents: state.buffer.size,
        skippedSlots,
        nextSeqToProcess: state.nextSeqToProcess,
      };
    });
  }

  /**
   * Returns a read-only snapshot of a session's in-memory ordering state (for diagnostics & testing).
   */
  function getSessionState(sessionId) {
    const state = sessionStates.get(sessionId);
    if (!state) return null;
    return {
      sessionId: state.sessionId,
      status: state.status,
      nextSeqToProcess: state.nextSeqToProcess,
      gapTimeoutMs: state.gapTimeoutMs,
      gapDeadlineAt: state.gapDeadlineAt,
      hasActiveGapTimer: state.gapTimer !== null,
      bufferedSeqs: [...state.buffer.keys()].sort((a, b) => a - b),
      skippedSeqs: [...state.skippedSeqs].sort((a, b) => a - b),
    };
  }

  /**
   * Stops all active gap timers and cleans up in-memory waiters/state cleanly on shutdown.
   */
  async function shutdown() {
    shuttingDown = true;

    for (const state of sessionStates.values()) {
      clearGapTimer(state);
      for (const seq of state.buffer.keys()) {
        idempotencyService.coordinator.reject(
          state.sessionId,
          seq,
          new AppError({
            statusCode: 503,
            code: ERROR_CODES.INTERNAL_ERROR,
            message: `Server shutting down while event (${state.sessionId}, seq=${seq}) was pending`,
          })
        );
      }
      state.buffer.clear();
    }

    sessionStates.clear();
    await sessionQueue.drainAll();
  }

  return {
    submitEvent,
    recoverSession,
    getSessionState,
    shutdown,
    sessionQueue,
  };
}
