import { EVENT_TYPES } from '../modules/events/constants.js';
import { IDEMPOTENCY_OUTCOMES } from '../modules/idempotency/idempotency.service.js';
import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Sprint 3 Decide Orchestration Service.
 *
 * Coordinates:
 * 1. Complete AJV structural & reference validation (`400` errors never consume sequences).
 * 2. `SESSION_START` initialization via `sessionService` (delivered alone, sets `next_seq_to_process = 2`).
 * 3. Ordered per-session execution via `sequencer` for `SESSION_END` and (when an injectable
 *    domain `processOrderedEvent` handler is provided) all subsequent event types.
 * 4. Official error semantics (`REPLAY`, `409 PAYLOAD_MISMATCH`, `409 STALE_SEQ`).
 *
 * IMPORTANT (Sprint 3 scope boundary):
 * When no Sprint 4+ domain event processor is injected, validated non-session events return
 * HTTP `501 NOT_IMPLEMENTED` (`placeholder: true`) without storing a response or consuming a sequence.
 *
 * @param {object} deps
 * @param {ReturnType<import('../modules/events/validator.js').createEventValidator>} deps.eventValidator
 * @param {ReturnType<import('../modules/sessions/sessions.service.js').createSessionService>} deps.sessionService
 * @param {ReturnType<import('../modules/idempotency/idempotency.service.js').createIdempotencyService>} deps.idempotencyService
 * @param {ReturnType<import('../modules/ordering/sequencer.js').createEventSequencer>} [deps.sequencer]
 * @param {boolean} [deps.hasDomainProcessor=false]
 * @param {ReturnType<import('../repositories/sessions.repository.js').createSessionsRepository>} deps.sessionsRepo
 * @param {ReturnType<import('../repositories/accounts.repository.js').createAccountsRepository>} deps.accountsRepo
 * @param {import('pino').Logger} [deps.logger]
 */
export function createDecideService({
  eventValidator,
  sessionService,
  idempotencyService,
  sequencer = null,
  hasDomainProcessor = false,
  sessionsRepo,
  accountsRepo,
  logger,
}) {
  /**
   * Processes an incoming JSON object payload for `POST /decide`.
   *
   * @param {object} payload
   * @returns {Promise<{ statusCode: number, body: object }>}
   */
  async function handleEvent(payload) {
    // 1. Structural, type, schema, amount, enum & timestamp validation (400 errors; never consumes seq)
    const event = eventValidator.validateStructure(payload);

    // 2. SESSION_START creates the session + accounts atomically with idempotency
    if (event.type === EVENT_TYPES.SESSION_START) {
      const result = await sessionService.startSession(event);
      return { statusCode: result.statusCode, body: result.body };
    }

    // 3. Verify session existence (UNKNOWN_SESSION) and account references (UNKNOWN_ACCOUNT)
    const { session } = await eventValidator.validateReferences(event, {
      sessionsRepo,
      accountsRepo,
    });

    // 4. SESSION_END never bypasses ordering — route through the session sequencer
    if (event.type === EVENT_TYPES.SESSION_END) {
      if (sequencer) {
        const result = await sequencer.submitEvent(event);
        return { statusCode: result.statusCode, body: result.body };
      }
      const result = await sessionService.endSession(event);
      return { statusCode: result.statusCode, body: result.body };
    }

    // 5. When a domain event processor is injected (tests / Sprint 4+), route through sequencer
    if (sequencer && hasDomainProcessor) {
      const result = await sequencer.submitEvent(event);
      return { statusCode: result.statusCode, body: result.body };
    }

    // 6. Sprint 3 default boundary for unimplemented domain events:
    // Check existing idempotency & stale sequence, then return 501 WITHOUT consuming seq or storing a response.
    const payloadHash = idempotencyService.computePayloadHash(event);
    const existing = await idempotencyService.checkExisting(
      event.session_id,
      event.seq,
      payloadHash
    );

    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
      return {
        statusCode: existing.response.statusCode,
        body: existing.response.body,
      };
    }

    const nextSeqToProcess =
      session?.sequence_state?.next_seq_to_process ??
      session?.sequence_state?.next_expected_seq ??
      2;
    const skippedSeqs = session?.sequence_state?.skipped_seqs || [];

    if (event.seq < nextSeqToProcess || skippedSeqs.includes(event.seq)) {
      throw new AppError({
        statusCode: 409,
        code: ERROR_CODES.STALE_SEQ,
        message: `Sequence ${event.seq} is stale for session ${event.session_id}`,
      });
    }

    logger?.debug(
      { sessionId: event.session_id, seq: event.seq, type: event.type },
      'Validated event reached Sprint 3 unimplemented domain execution boundary'
    );

    return {
      statusCode: 501,
      body: {
        error: ERROR_CODES.NOT_IMPLEMENTED,
        placeholder: true,
        message: `Event type ${event.type} passed validation, but domain execution (financial ledger, features, and Rule Engine evaluation) is not implemented yet.`,
      },
    };
  }

  return {
    handleEvent,
  };
}
