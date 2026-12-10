import { EVENT_STATUS, HOLD_STATUS } from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import { parseNightWatchTimestamp } from '../../utils/time.js';
import { EVENT_TYPES } from '../events/constants.js';

function resolveSessionOptions(options = {}) {
  const session = options?.session ?? options?.mongoSession;
  return session ? { session } : {};
}

/**
 * Analyst Processing Service (§10.3 & §10.4).
 *
 * Responsibilities:
 * - Compute Asia/Dhaka hour buckets (`YYYY-MM-DDTHH`) from validated Night Watch timestamps.
 * - Atomically enforce monotonic per-session, per-hour analyst hold capacity (`hold_capacity_per_hour`).
 *   Capacity is consumed ONLY on final `HOLD` decisions and NEVER decremented upon verdict resolution.
 * - Maintain per-session `confirmed_fraud_payees` registry (`FRAUD` verdict on any processed `TRANSFER`).
 * - Resolve `ANALYST_VERDICT` events atomically against `OPEN` holds (`FRAUD` -> release, `LEGIT` -> capture),
 *   guaranteeing zero money effect on repeated verdicts or non-OPEN/non-HOLD/missing/future/non-money events.
 * - Strictly obey the Single Outer Transaction Rule (never open nested MongoDB transactions when `mongoSession` is provided).
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/holds.repository.js').createHoldsRepository>} deps.holdsRepo
 * @param {ReturnType<import('../../repositories/analysts.repository.js').createAnalystCapacitiesRepository>} deps.analystCapacitiesRepo
 * @param {ReturnType<import('../../repositories/analysts.repository.js').createConfirmedFraudPayeesRepository>} deps.confirmedFraudPayeesRepo
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} deps.eventsRepo
 * @param {ReturnType<import('../ledger/ledger.service.js').createLedgerService>} deps.ledgerService
 * @param {ReturnType<import('../../repositories/transactionManager.js').createTransactionManager> | null} [deps.transactionManager]
 * @param {import('pino').Logger} [deps.logger]
 */
export function createAnalystService({
  holdsRepo,
  analystCapacitiesRepo,
  confirmedFraudPayeesRepo,
  eventsRepo,
  ledgerService,
  transactionManager = null,
  logger,
}) {
  async function runWithSession(mongoSession, work) {
    if (mongoSession) {
      return work(mongoSession);
    }
    if (transactionManager) {
      return transactionManager.withTransaction(work);
    }
    return work(undefined);
  }

  /**
   * Formats a Night Watch timestamp (`YYYY-MM-DDTHH:MM:SS+06:00`) into its Asia/Dhaka hour bucket (`YYYY-MM-DDTHH`).
   *
   * @param {string} tsString
   * @returns {string}
   */
  function getDhakaHourBucket(tsString) {
    const parsed = parseNightWatchTimestamp(tsString);
    if (!parsed.isValid) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
        message: `Invalid Night Watch timestamp for Dhaka hour bucket: ${tsString}`,
      });
    }
    return parsed.toFormat("yyyy-MM-dd'T'HH");
  }

  /**
   * Atomically attempts to consume 1 analyst hold capacity slot in the Dhaka hour of `eventTs`.
   * Never increments when `used_holds >= capacityLimit` or `capacityLimit <= 0`.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {string} params.eventTs
   * @param {number} params.capacityLimit
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ allowed: boolean, usedHolds: number, capacityLimit: number, hourBucket: string }>}
   */
  async function consumeHoldCapacity({ sessionId, eventTs, capacityLimit, mongoSession }) {
    const hourBucket = getDhakaHourBucket(eventTs);
    const { allowed, usedHolds } = await analystCapacitiesRepo.tryConsumeSlot(
      sessionId,
      hourBucket,
      capacityLimit,
      { session: mongoSession }
    );

    logger?.debug(
      { sessionId, hourBucket, capacityLimit, allowed, usedHolds },
      'Evaluated analyst hourly hold capacity'
    );

    return {
      allowed,
      usedHolds,
      capacityLimit,
      hourBucket,
    };
  }

  /**
   * Returns the current number of holds consumed in `(sessionId, hourBucket)`.
   *
   * @param {string} sessionId
   * @param {string} hourBucket
   * @param {object} [options]
   * @returns {Promise<number>}
   */
  async function getHourCapacityUsage(sessionId, hourBucket, options = {}) {
    const doc = await analystCapacitiesRepo.findBySessionAndHour(
      sessionId,
      hourBucket,
      resolveSessionOptions(options)
    );
    return doc?.used_holds ?? 0;
  }

  /**
   * Idempotently confirms a counterparty account as a fraudster for the remainder of the session (§10.4).
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {string} params.counterpartyAccountId
   * @param {number} params.verdictSeq
   * @param {number} params.refTransferSeq
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ newlyConfirmed: boolean }>}
   */
  async function confirmFraudPayee({
    sessionId,
    counterpartyAccountId,
    verdictSeq,
    refTransferSeq,
    mongoSession,
  }) {
    const { newlyConfirmed } = await confirmedFraudPayeesRepo.confirmPayee(
      sessionId,
      counterpartyAccountId,
      { verdictSeq, refTransferSeq },
      { session: mongoSession }
    );

    return { newlyConfirmed };
  }

  /**
   * Checks whether `counterpartyAccountId` has been confirmed as a fraudster in `sessionId`.
   *
   * @param {string} sessionId
   * @param {string} counterpartyAccountId
   * @param {object} [options]
   * @returns {Promise<boolean>}
   */
  async function isConfirmedFraudPayee(sessionId, counterpartyAccountId, options = {}) {
    if (!counterpartyAccountId) {
      return false;
    }
    return confirmedFraudPayeesRepo.isConfirmedFraudPayee(
      sessionId,
      counterpartyAccountId,
      resolveSessionOptions(options)
    );
  }

  /**
   * Processes an `ANALYST_VERDICT` event (`FRAUD` or `LEGIT`) referencing an earlier `refSeq` (§10.4).
   *
   * Rules enforced:
   * 1. Only `PROCESSED` earlier events count (`PENDING`, missing, skipped, or future `refSeq` have zero effect).
   * 2. If `verdict === 'FRAUD'` and the referenced processed event is a `TRANSFER` with a `counterparty_account_id`,
   *    ALWAYS confirms the payee regardless of the transfer's original decision (`APPROVE`, `HOLD`, or `DECLINE`).
   * 3. Atomically resolves an `OPEN` hold via `holdsRepo.resolveOpenHold`:
   *    - `FRAUD` -> status `RELEASED`, calls `ledgerService.release()` (restores sender available balance; no receiver credit).
   *    - `LEGIT` -> status `CAPTURED`, calls `ledgerService.capture()` (clears sender reserved balance; credits receiver on `INTERNAL`).
   * 4. Repeated verdicts or verdicts on non-OPEN / non-HOLD / missing / future / non-money events apply zero money effect.
   * 5. Hourly analyst hold capacity is NEVER decremented.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {number} params.refSeq
   * @param {'FRAUD' | 'LEGIT'} params.verdict
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ holdResolved: boolean, resolution: 'RELEASED' | 'CAPTURED' | null, fraudPayeeConfirmed: boolean, newlyConfirmed: boolean, counterpartyAccountId: string | null }>}
   */
  async function resolveVerdict({ sessionId, seq, refSeq, verdict, mongoSession }) {
    if (verdict !== 'FRAUD' && verdict !== 'LEGIT') {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
        message: `Invalid analyst verdict "${verdict}" for (${sessionId}, seq=${seq})`,
      });
    }

    return runWithSession(mongoSession, async (txSession) => {
      const refEvent = await eventsRepo.findBySessionAndSeq(sessionId, refSeq, {
        session: txSession,
      });

      // Missing, skipped, pending, or future events have zero effect (§10.4)
      if (!refEvent || refEvent.status !== EVENT_STATUS.PROCESSED || refSeq >= seq) {
        logger?.debug(
          {
            sessionId,
            seq,
            refSeq,
            verdict,
            refEventStatus: refEvent?.status ?? null,
          },
          'Analyst verdict referenced non-processed/missing/future event; no effect applied'
        );
        return {
          holdResolved: false,
          resolution: null,
          fraudPayeeConfirmed: false,
          newlyConfirmed: false,
          counterpartyAccountId: null,
        };
      }

      const counterpartyAccountId =
        refEvent.type === EVENT_TYPES.TRANSFER
          ? (refEvent.counterparty_account_id ??
            refEvent.payload?.counterparty?.account_id ??
            null)
          : null;

      // §10.4: FRAUD verdict on any processed TRANSFER always confirms its payee,
      // regardless of original decision (APPROVE, HOLD, or DECLINE).
      let fraudPayeeConfirmed = false;
      let newlyConfirmed = false;
      if (verdict === 'FRAUD' && refEvent.type === EVENT_TYPES.TRANSFER && counterpartyAccountId) {
        const confirmResult = await confirmFraudPayee({
          sessionId,
          counterpartyAccountId,
          verdictSeq: seq,
          refTransferSeq: refSeq,
          mongoSession: txSession,
        });
        fraudPayeeConfirmed = true;
        newlyConfirmed = confirmResult.newlyConfirmed;
      }

      // Atomically transition OPEN hold -> RELEASED (FRAUD) or CAPTURED (LEGIT)
      const targetStatus = verdict === 'FRAUD' ? HOLD_STATUS.RELEASED : HOLD_STATUS.CAPTURED;
      const resolvedHold = await holdsRepo.resolveOpenHold(
        sessionId,
        refSeq,
        {
          status: targetStatus,
          verdict,
          resolvedBySeq: seq,
        },
        { session: txSession }
      );

      if (!resolvedHold) {
        logger?.debug(
          { sessionId, seq, refSeq, verdict, fraudPayeeConfirmed },
          'Analyst verdict had no OPEN hold to resolve; zero money effect'
        );
        return {
          holdResolved: false,
          resolution: null,
          fraudPayeeConfirmed,
          newlyConfirmed,
          counterpartyAccountId,
        };
      }

      if (verdict === 'FRAUD') {
        await ledgerService.release({
          sessionId,
          verdictSeq: seq,
          hold: resolvedHold,
          mongoSession: txSession,
        });
      } else {
        await ledgerService.capture({
          sessionId,
          verdictSeq: seq,
          hold: resolvedHold,
          mongoSession: txSession,
        });
      }

      logger?.info(
        {
          sessionId,
          seq,
          refSeq,
          verdict,
          resolution: targetStatus,
          fraudPayeeConfirmed,
          counterpartyAccountId,
        },
        'Analyst verdict resolved OPEN hold'
      );

      return {
        holdResolved: true,
        resolution: targetStatus,
        fraudPayeeConfirmed,
        newlyConfirmed,
        counterpartyAccountId,
      };
    });
  }

  return {
    getDhakaHourBucket,
    consumeHoldCapacity,
    getHourCapacityUsage,
    confirmFraudPayee,
    isConfirmedFraudPayee,
    resolveVerdict,
  };
}
