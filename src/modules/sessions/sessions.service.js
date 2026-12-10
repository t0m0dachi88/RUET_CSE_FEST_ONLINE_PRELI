import {
  SESSION_STATUS,
  EVENT_STATUS,
  isDuplicateKeyError,
} from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import { toNightWatchDate } from '../../utils/time.js';
import { STANDARD_ACK_BODY } from '../events/constants.js';
import { IDEMPOTENCY_OUTCOMES } from '../idempotency/idempotency.service.js';

function createAckBody() {
  return {
    decision: STANDARD_ACK_BODY.decision,
    reason_codes: [...STANDARD_ACK_BODY.reason_codes],
    matched_rules: [...STANDARD_ACK_BODY.matched_rules],
    actions: [...STANDARD_ACK_BODY.actions],
  };
}

/**
 * Sessions Module Service (Sprint 2).
 *
 * Responsibilities:
 * - Handle `SESSION_START`: persist session config, ruleset metadata, sequence state,
 *   initialize all session accounts with opening balances, persist event & response atomically.
 * - Handle `SESSION_END`: verify session existence, transition status to `ENDED`,
 *   persist event & ACK response atomically.
 * - Enforce strict per-session isolation (`session_id` scoping on every read/write).
 * - Keep Rule Engine interaction strictly behind an optional injected adapter (never implements
 *   or invents the final Rule Engine contract).
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/sessions.repository.js').createSessionsRepository>} deps.sessionsRepo
 * @param {ReturnType<import('../../repositories/accounts.repository.js').createAccountsRepository>} deps.accountsRepo
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} deps.eventsRepo
 * @param {ReturnType<import('../../repositories/responses.repository.js').createResponsesRepository>} deps.responsesRepo
 * @param {ReturnType<import('../idempotency/idempotency.service.js').createIdempotencyService>} deps.idempotencyService
 * @param {ReturnType<import('../../repositories/transactionManager.js').createTransactionManager> | null} [deps.transactionManager]
 * @param {object | null} [deps.ruleEngineAdapter] - Optional injectable test double or future Rule Engine adapter
 * @param {import('pino').Logger} [deps.logger]
 */
export function createSessionService({
  sessionsRepo,
  accountsRepo,
  eventsRepo,
  responsesRepo,
  idempotencyService,
  transactionManager = null,
  ruleEngineAdapter = null,
  logger,
}) {
  async function runAtomic(work) {
    if (transactionManager) {
      return transactionManager.withTransaction(work);
    }
    return work(undefined);
  }

  /**
   * Resolves a duplicate-key race by checking persisted responses/events via IdempotencyService.
   */
  async function resolveDuplicateRace(sessionId, seq, payloadHash) {
    const existing = await idempotencyService.checkExisting(sessionId, seq, payloadHash);
    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
      return {
        statusCode: existing.response.statusCode,
        body: existing.response.body,
        replayed: true,
      };
    }

    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE) {
      const awaited = await existing.waitForResponse();
      if (awaited) {
        return {
          statusCode: awaited.statusCode,
          body: awaited.body,
          replayed: true,
        };
      }
    }

    return null;
  }

  /**
   * Handles a structurally validated `SESSION_START` event.
   *
   * @param {object} event
   * @returns {Promise<{ statusCode: number, body: object, replayed: boolean }>}
   */
  async function startSession(event) {
    const { session_id: sessionId, seq } = event;
    const payloadHash = idempotencyService.computePayloadHash(event);

    // 1. Idempotency fast-path: exact replay or 409 PAYLOAD_MISMATCH
    const existing = await idempotencyService.checkExisting(sessionId, seq, payloadHash);
    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
      return {
        statusCode: existing.response.statusCode,
        body: existing.response.body,
        replayed: true,
      };
    }
    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE) {
      const awaited = await existing.waitForResponse();
      if (awaited) {
        return {
          statusCode: awaited.statusCode,
          body: awaited.body,
          replayed: true,
        };
      }
      throw new AppError({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
        message: `Duplicate SESSION_START already in progress for ${sessionId}`,
      });
    }

    // 2. Guard against a second SESSION_START arriving with a different seq for an existing session
    const existingSession = await sessionsRepo.findBySessionId(sessionId);
    if (existingSession) {
      throw new AppError({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
        message: `Session ${sessionId} already initialized`,
      });
    }

    // 3. Compile the initial ruleset before opening the MongoDB transaction.
    // This keeps any remote compiler latency outside the financial/session transaction.
    const ruleset = structuredClone(event.config.rules);
    let activeRuleset = structuredClone(ruleset);
    let compiledRuleset = null;
    let statusCode = 200;
    let body = createAckBody();
    let compiled = false;

    if (ruleEngineAdapter && typeof ruleEngineAdapter.compileRuleset === 'function') {
      const compilation = await ruleEngineAdapter.compileRuleset(ruleset);
      if (!compilation || compilation.ok !== true || !compilation.compiledRuleset) {
        // Rule Language §1.8: failed SESSION_START still creates the night and accounts,
        // consumes seq 1, stores 422, and uses only the supplied default (no active rules).
        statusCode = 422;
        body = { error: ERROR_CODES.COMPILATION_FAILED };
        activeRuleset = {
          version: ruleset.version,
          default: structuredClone(ruleset.default),
          rules: [],
        };
        compiledRuleset = {
          version: ruleset.version,
          default_decision: ruleset.default.decision,
          default_reason: ruleset.default.reason,
          enabled_rules: [],
          required_facts: [],
          required_output_facts: [],
          compiler_version: 'compilation-failed-default-only',
        };
      } else {
        compiledRuleset = structuredClone(compilation.compiledRuleset);
        compiled = true;
      }
    } else if (ruleEngineAdapter && typeof ruleEngineAdapter.activateRuleset === 'function') {
      // Backward-compatible provisional adapter used by earlier tests/integrations.
      const activation = await ruleEngineAdapter.activateRuleset({ sessionId, seq, rules: ruleset });
      if (activation && activation.ok === false) {
        statusCode = 422;
        body = { error: ERROR_CODES.COMPILATION_FAILED };
        activeRuleset = {
          version: ruleset.version,
          default: structuredClone(ruleset.default),
          rules: [],
        };
        compiledRuleset = {
          version: ruleset.version,
          default_decision: ruleset.default.decision,
          default_reason: ruleset.default.reason,
          enabled_rules: [],
          required_facts: [],
          required_output_facts: [],
          compiler_version: 'compilation-failed-default-only',
        };
      } else {
        compiledRuleset = activation?.compiledRuleset
          ? structuredClone(activation.compiledRuleset)
          : null;
        compiled = true;
      }
    }

    const rulesetMetadata = {
      version: ruleset.version,
      default_decision: ruleset.default.decision,
      default_reason: ruleset.default.reason,
      rule_count: activeRuleset.rules.length,
      compiled,
      updated_at_seq: seq,
    };

    const startedAt = toNightWatchDate(event.ts);
    idempotencyService.coordinator.track(sessionId, seq);

    try {
      await runAtomic(async (mongoSession) => {
        await sessionsRepo.create(
          {
            session_id: sessionId,
            status: SESSION_STATUS.ACTIVE,
            config: {
              night_start: event.config.night_start,
              night_end: event.config.night_end,
              hold_capacity_per_hour: event.config.hold_capacity_per_hour,
              gap_timeout_ms: event.config.gap_timeout_ms,
            },
            ruleset_metadata: rulesetMetadata,
            active_ruleset: activeRuleset,
            compiled_ruleset: compiledRuleset,
            sequence_state: {
              last_processed_seq: seq,
              next_expected_seq: seq + 1,
            },
            started_at: startedAt,
            ended_at: null,
          },
          { session: mongoSession }
        );

        await accountsRepo.insertManyForSession(sessionId, event.config.accounts, {
          session: mongoSession,
        });

        await eventsRepo.insert(
          {
            session_id: sessionId,
            seq,
            type: event.type,
            ts: event.ts,
            ts_date: startedAt,
            received_at: event.received_at,
            status: EVENT_STATUS.PROCESSED,
            payload_hash: payloadHash,
            payload: event,
          },
          { session: mongoSession }
        );

        await responsesRepo.insert(
          {
            session_id: sessionId,
            seq,
            payload_hash: payloadHash,
            status_code: statusCode,
            body,
          },
          { session: mongoSession }
        );
      });

      const result = { statusCode, body, replayed: false };
      idempotencyService.coordinator.resolve(sessionId, seq, { statusCode, body });

      logger?.info(
        {
          sessionId,
          accountCount: event.config.accounts.length,
          rulesetVersion: rulesetMetadata.version,
          statusCode,
        },
        'Session initialized'
      );

      return result;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const resolved = await resolveDuplicateRace(sessionId, seq, payloadHash);
        if (resolved) {
          return resolved;
        }
      }

      idempotencyService.coordinator.reject(sessionId, seq, error);
      throw error;
    }
  }

  /**
   * Handles a structurally validated `SESSION_END` event.
   *
   * @param {object} event
   * @returns {Promise<{ statusCode: number, body: object, replayed: boolean }>}
   */
  async function endSession(event) {
    const { session_id: sessionId, seq } = event;
    const payloadHash = idempotencyService.computePayloadHash(event);

    const session = await sessionsRepo.findBySessionId(sessionId);
    if (!session) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_SESSION,
        message: `Unknown session_id: ${sessionId}`,
      });
    }

    const existing = await idempotencyService.checkExisting(sessionId, seq, payloadHash);
    if (existing?.outcome === IDEMPOTENCY_OUTCOMES.REPLAY) {
      return {
        statusCode: existing.response.statusCode,
        body: existing.response.body,
        replayed: true,
      };
    }

    const endedAt = toNightWatchDate(event.ts);
    const statusCode = 200;
    const body = createAckBody();

    idempotencyService.coordinator.track(sessionId, seq);

    try {
      await runAtomic(async (mongoSession) => {
        await sessionsRepo.markEnded(
          sessionId,
          { endedAt, seq },
          { session: mongoSession }
        );

        await eventsRepo.insert(
          {
            session_id: sessionId,
            seq,
            type: event.type,
            ts: event.ts,
            ts_date: endedAt,
            received_at: event.received_at,
            status: EVENT_STATUS.PROCESSED,
            payload_hash: payloadHash,
            payload: event,
          },
          { session: mongoSession }
        );

        await responsesRepo.insert(
          {
            session_id: sessionId,
            seq,
            payload_hash: payloadHash,
            status_code: statusCode,
            body,
          },
          { session: mongoSession }
        );
      });

      idempotencyService.coordinator.resolve(sessionId, seq, { statusCode, body });
      logger?.info({ sessionId, seq }, 'Session ended');
      return { statusCode, body, replayed: false };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const resolved = await resolveDuplicateRace(sessionId, seq, payloadHash);
        if (resolved) {
          return resolved;
        }
      }

      idempotencyService.coordinator.reject(sessionId, seq, error);
      throw error;
    }
  }

  async function getSession(sessionId) {
    return sessionsRepo.findBySessionId(sessionId);
  }

  async function requireSession(sessionId) {
    const session = await sessionsRepo.findBySessionId(sessionId);
    if (!session) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_SESSION,
        message: `Unknown session_id: ${sessionId}`,
      });
    }
    return session;
  }

  async function getSessionStatus(sessionId) {
    const session = await sessionsRepo.findBySessionId(sessionId);
    return session ? session.status : null;
  }

  async function getSessionAccounts(sessionId) {
    return accountsRepo.findBySessionId(sessionId);
  }

  async function getAccount(sessionId, accountId) {
    return accountsRepo.findBySessionAndAccountId(sessionId, accountId);
  }

  return {
    startSession,
    endSession,
    getSession,
    requireSession,
    getSessionStatus,
    getSessionAccounts,
    getAccount,
  };
}
