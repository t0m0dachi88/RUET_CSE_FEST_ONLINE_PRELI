import { LEDGER_ENTRY_TYPES } from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import {
  EVENT_TYPES,
  MONEY_IN_EVENT_TYPES,
  MONEY_OUT_EVENT_TYPES,
  RULE_DECISIONS,
  STANDARD_ACK_BODY,
} from '../events/constants.js';
import { createSessionHistoryReader } from '../events/session-history-reader.js';

const SECURITY_ACK_EVENT_TYPES = new Set([
  EVENT_TYPES.LOGIN,
  EVENT_TYPES.SIM_SWAP,
  EVENT_TYPES.DEVICE_CHANGE,
  EVENT_TYPES.PASSWORD_RESET,
  EVENT_TYPES.BENEFICIARY_ADD,
]);

const VALID_DECISION_SET = new Set(RULE_DECISIONS);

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

function createRuleEnginePlaceholderResponse(eventType) {
  return {
    statusCode: 501,
    body: {
      error: ERROR_CODES.NOT_IMPLEMENTED,
      placeholder: true,
      message: `Rule Engine adapter is not implemented or injected for event type ${eventType}.`,
    },
  };
}

/**
 * Night Watch Ordered Event Decision Pipeline (§10.2).
 *
 * Implements:
 * - Non-money security events (`LOGIN`, `SIM_SWAP`, `DEVICE_CHANGE`, `PASSWORD_RESET`, `BENEFICIARY_ADD`) -> `200 ACK`
 * - `SESSION_END` -> `200 ACK` (Sequencer marks session `ENDED` atomically)
 * - `ANALYST_VERDICT` -> delegates to `analystService.resolveVerdict()` and returns `200 ACK`
 * - `RULES_UPDATE` -> delegates to provisional injectable `ruleEngineAdapter.activateRuleset()` (or returns `501` placeholder)
 * - Money events -> exact 7-step §10.2 pipeline:
 *   1. Money coming in (`SALARY_CREDIT`, `REMITTANCE_IN`) -> credit even if frozen -> `APPROVE ["NONE"]`
 *   2. Frozen account -> `DECLINE ["ACCOUNT_FROZEN"]`
 *   3. Insufficient funds -> `DECLINE ["INSUFFICIENT_FUNDS"]`
 *   4. Rule Engine -> provisional injectable `ruleEngineAdapter.evaluate()` (or `501` placeholder)
 *   5. Hold capacity -> enforce `hold_capacity_per_hour` per Dhaka hour; override to `APPROVE ["HOLD_CAPACITY_EXCEEDED"]` preserving `matched_rules`
 *   6. Freeze -> if final decision is `DECLINE` and `ruleResult.freeze === true`, freeze irreversibly and emit `FREEZE` action
 *   7. Apply financial effect -> `APPROVE` debit/internal transfer, `HOLD` reserve, `DECLINE` no-op
 *
 * Strictly propagates `{ mongoSession }` without opening nested MongoDB transactions.
 *
 * @param {object} deps
 * @param {ReturnType<import('./ledger.service.js').createLedgerService>} deps.ledgerService
 * @param {ReturnType<import('../analysts/analyst.service.js').createAnalystService>} deps.analystService
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} [deps.eventsRepo]
 * @param {object | null} [deps.ruleEngineAdapter=null] - Provisional injectable Rule Engine adapter
 * @param {import('pino').Logger} [deps.logger]
 */
export function createDecisionPipeline({
  ledgerService,
  analystService,
  eventsRepo = null,
  ruleEngineAdapter = null,
  logger,
}) {
  /**
   * Performs work that must happen when an event reaches the head of its session queue,
   * but before the sequencer opens its MongoDB transaction. In particular, remote rule
   * compilation must never hold a database transaction open.
   *
   * @param {object} event
   * @param {object} [context]
   * @returns {Promise<object | undefined>}
   */
  async function prepareEvent(event, context = {}) {
    if (event.type !== EVENT_TYPES.RULES_UPDATE) {
      return undefined;
    }

    if (ruleEngineAdapter && typeof ruleEngineAdapter.compileRuleset === 'function') {
      try {
        const compilation = await ruleEngineAdapter.compileRuleset(event.rules, {
          timeoutMs: 4500,
          sessionId: context.sessionId ?? event.session_id,
          seq: context.seq ?? event.seq,
        });
        return { rulesetCompilation: compilation };
      } catch (error) {
        logger?.warn(
          {
            sessionId: context.sessionId ?? event.session_id,
            seq: context.seq ?? event.seq,
            err: { name: error?.name, code: error?.code, message: error?.message },
          },
          'Rule compilation failed before RULES_UPDATE transaction'
        );
        return { rulesetCompilation: { ok: false, error: 'COMPILATION_FAILED' } };
      }
    }

    return undefined;
  }

  /**
   * Processes a single ordered event inside the caller's MongoDB transaction context.
   *
   * @param {object} event - Validated Night Watch event payload
   * @param {object} [context]
   * @param {string} [context.sessionId]
   * @param {number} [context.seq]
   * @param {object} [context.session]
   * @param {import('mongodb').ClientSession} [context.mongoSession]
   * @param {object} [context.sessionsRepo]
   * @returns {Promise<{ statusCode: number, body: object }>}
   */
  async function processEvent(event, context = {}) {
    const sessionId = context.sessionId ?? event.session_id;
    const seq = context.seq ?? event.seq;
    const mongoSession = context.mongoSession;
    const sessionsRepo = context.sessionsRepo;

    // Non-money security events skip the money pipeline completely (§10.2)
    if (SECURITY_ACK_EVENT_TYPES.has(event.type)) {
      return createAckResponse();
    }

    // SESSION_END returns standard ACK; EventSequencer marks session ENDED atomically
    if (event.type === EVENT_TYPES.SESSION_END) {
      return createAckResponse();
    }

    // ANALYST_VERDICT delegates to AnalystService and returns standard ACK
    if (event.type === EVENT_TYPES.ANALYST_VERDICT) {
      await analystService.resolveVerdict({
        sessionId,
        seq,
        refSeq: event.ref_seq,
        verdict: event.verdict,
        mongoSession,
      });
      return createAckResponse();
    }

    // RULES_UPDATE delegates strictly to provisional injectable Rule Engine adapter
    if (event.type === EVENT_TYPES.RULES_UPDATE) {
      if (!ruleEngineAdapter) {
        return createRuleEnginePlaceholderResponse(event.type);
      }

      let compiledRuleset = null;
      if (typeof ruleEngineAdapter.compileRuleset === 'function') {
        const preparation = context.prepared ?? (await prepareEvent(event, context));
        const compilation = preparation?.rulesetCompilation;
        if (!compilation || compilation.ok !== true || !compilation.compiledRuleset) {
          return {
            statusCode: 422,
            body: { error: ERROR_CODES.COMPILATION_FAILED },
          };
        }
        compiledRuleset = compilation.compiledRuleset;
      } else if (typeof ruleEngineAdapter.activateRuleset === 'function') {
        // Backward-compatible path for the original provisional adapter contract.
        const activation = await ruleEngineAdapter.activateRuleset({ sessionId, seq, rules: event.rules });
        if (activation && activation.ok === false) {
          return {
            statusCode: 422,
            body: { error: ERROR_CODES.COMPILATION_FAILED },
          };
        }
        compiledRuleset = activation?.compiledRuleset ?? null;
      } else {
        return createRuleEnginePlaceholderResponse(event.type);
      }

      if (sessionsRepo && typeof sessionsRepo.updateRulesetMetadata === 'function') {
        await sessionsRepo.updateRulesetMetadata(
          sessionId,
          {
            version: event.rules?.version ?? null,
            default_decision: event.rules?.default?.decision ?? null,
            default_reason: event.rules?.default?.reason ?? null,
            rule_count: Array.isArray(event.rules?.rules) ? event.rules.rules.length : 0,
            compiled: true,
            updated_at_seq: seq,
            active_ruleset: event.rules,
            compiled_ruleset: compiledRuleset,
          },
          { session: mongoSession }
        );
      }

      return createAckResponse();
    }

    // =========================================================================
    // Money Event 7-Step Pipeline (§10.2)
    // =========================================================================

    // Step 1: Money coming in (`SALARY_CREDIT`, `REMITTANCE_IN`)
    // Always credited even into a frozen account (§10.1); no rules evaluated.
    if (MONEY_IN_EVENT_TYPES.has(event.type)) {
      const { balanceAfter } = await ledgerService.credit({
        sessionId,
        seq,
        accountId: event.account_id,
        amount: event.amount,
        entryType: LEDGER_ENTRY_TYPES.CREDIT,
        refSeq: null,
        mongoSession,
      });

      return {
        statusCode: 200,
        body: {
          decision: 'APPROVE',
          reason_codes: ['NONE'],
          matched_rules: [],
          actions: [],
          balance_after: balanceAfter,
          explanation: `Approved ${event.type} credit of ${event.amount} Taka to ${event.account_id}.`,
        },
      };
    }

    if (!MONEY_OUT_EVENT_TYPES.has(event.type)) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_TYPE,
        message: `Unsupported event type in decision pipeline: ${event.type}`,
      });
    }

    const account = await ledgerService.getAccountState(sessionId, event.account_id, {
      session: mongoSession,
    });

    if (!account) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
        message: `Unknown account ${event.account_id} in session ${sessionId}`,
      });
    }

    const availableBalance = account.balance;

    // Step 2: Frozen account -> DECLINE with ["ACCOUNT_FROZEN"], no money change, no rules
    if (account.frozen) {
      return {
        statusCode: 200,
        body: {
          decision: 'DECLINE',
          reason_codes: ['ACCOUNT_FROZEN'],
          matched_rules: [],
          actions: [],
          balance_after: availableBalance,
          explanation: `Declined ${event.type} of ${event.amount} Taka because account ${event.account_id} is frozen.`,
        },
      };
    }

    // Step 3: Insufficient funds -> DECLINE with ["INSUFFICIENT_FUNDS"], no money change, no rules
    if (availableBalance < event.amount) {
      return {
        statusCode: 200,
        body: {
          decision: 'DECLINE',
          reason_codes: ['INSUFFICIENT_FUNDS'],
          matched_rules: [],
          actions: [],
          balance_after: availableBalance,
          explanation: `Declined ${event.type} of ${event.amount} Taka due to insufficient available balance (${availableBalance}).`,
        },
      };
    }

    // Step 4: Rule Engine (strictly behind provisional injectable adapter)
    if (
      !ruleEngineAdapter ||
      (typeof ruleEngineAdapter.evaluateRules !== 'function' &&
        typeof ruleEngineAdapter.evaluate !== 'function')
    ) {
      return createRuleEnginePlaceholderResponse(event.type);
    }

    const session =
      context.session ||
      (sessionsRepo
        ? await sessionsRepo.findBySessionId(sessionId, { session: mongoSession })
        : null);

    let confirmedFraudPayee = false;
    if (
      event.type === EVENT_TYPES.TRANSFER &&
      event.counterparty?.account_id &&
      typeof analystService?.isConfirmedFraudPayee === 'function'
    ) {
      confirmedFraudPayee = await analystService.isConfirmedFraudPayee(
        sessionId,
        event.counterparty.account_id,
        { session: mongoSession }
      );
    }

    let ruleResult;
    if (typeof ruleEngineAdapter.evaluateRules === 'function') {
      const confirmedFraudPayees = new Set();
      if (confirmedFraudPayee && event.type === EVENT_TYPES.TRANSFER) {
        confirmedFraudPayees.add(event.counterparty.account_id);
      }

      const historyReader = context.historyReader ?? (eventsRepo
        ? createSessionHistoryReader({ eventsRepo, sessionId, mongoSession })
        : null);

      ruleResult = await ruleEngineAdapter.evaluateRules({
        event,
        compiledRuleset: session?.compiled_ruleset ?? null,
        availableBalance,
        confirmedFraudPayees,
        historyReader,
      });
    } else if (typeof ruleEngineAdapter.evaluate === 'function') {
      // Backward-compatible adapter contract used by earlier integration fixtures.
      ruleResult = await ruleEngineAdapter.evaluate({
        sessionId,
        seq,
        event,
        session,
        accountBalance: availableBalance,
        confirmedFraudPayee,
        mongoSession,
      });
    } else {
      return createRuleEnginePlaceholderResponse(event.type);
    }

    if (!ruleResult || !VALID_DECISION_SET.has(ruleResult.decision)) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.INTERNAL_ERROR,
        message: `Rule engine adapter returned invalid decision "${ruleResult?.decision}" for (${sessionId}, seq=${seq})`,
      });
    }

    let decision = ruleResult.decision;
    let reasonCodes =
      Array.isArray(ruleResult.reason_codes) && ruleResult.reason_codes.length > 0
        ? [...ruleResult.reason_codes]
        : ['NONE'];
    const matchedRules = Array.isArray(ruleResult.matched_rules)
      ? [...ruleResult.matched_rules]
      : [];
    const shouldFreeze = Boolean(ruleResult.should_freeze ?? ruleResult.freeze);
    const facts =
      ruleResult.facts && typeof ruleResult.facts === 'object' ? { ...ruleResult.facts } : {};
    let explanation =
      typeof ruleResult.explanation === 'string' && ruleResult.explanation.length > 0
        ? ruleResult.explanation
        : `${decision} (${reasonCodes.join(', ')})`;

    // Step 5: Hold capacity check (Asia/Dhaka hour bucket, monotonic counter)
    let holdDhakaHourKey = null;
    if (decision === 'HOLD') {
      const capacityLimit = session?.config?.hold_capacity_per_hour ?? 0;
      const capacityResult = await analystService.consumeHoldCapacity({
        sessionId,
        eventTs: event.ts,
        capacityLimit,
        mongoSession,
      });

      holdDhakaHourKey = capacityResult.hourBucket;

      if (!capacityResult.allowed) {
        decision = 'APPROVE';
        reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
        // matched_rules is preserved verbatim per §10.2 step 5
        explanation = `${explanation} Overridden from HOLD to APPROVE (HOLD_CAPACITY_EXCEEDED for ${capacityResult.hourBucket}).`;
      }
    }

    // Step 6: Freeze (only when final decision is DECLINE and freeze === true)
    let actions = [];
    if (decision === 'DECLINE' && shouldFreeze) {
      const { action } = await ledgerService.freezeAccount({
        sessionId,
        seq,
        accountId: event.account_id,
        mongoSession,
      });
      actions = [action];
    }

    // Step 7: Apply financial effect and return final response
    let balanceAfter = availableBalance;

    if (decision === 'APPROVE') {
      if (event.type === EVENT_TYPES.TRANSFER && event.rail === 'INTERNAL') {
        const transferResult = await ledgerService.applyInternalTransferApproval({
          sessionId,
          seq,
          senderAccountId: event.account_id,
          receiverAccountId: event.counterparty.account_id,
          amount: event.amount,
          mongoSession,
        });
        balanceAfter = transferResult.senderBalanceAfter;
      } else {
        const debitResult = await ledgerService.debit({
          sessionId,
          seq,
          accountId: event.account_id,
          amount: event.amount,
          mongoSession,
        });
        balanceAfter = debitResult.balanceAfter;
      }
    } else if (decision === 'HOLD') {
      const reserveResult = await ledgerService.reserve({
        sessionId,
        seq,
        event,
        dhakaHourKey: holdDhakaHourKey,
        mongoSession,
      });
      balanceAfter = reserveResult.balanceAfter;
    }
    // DECLINE: no money effect; balanceAfter remains availableBalance.

    logger?.debug(
      {
        sessionId,
        seq,
        type: event.type,
        decision,
        reasonCodes,
        matchedRules,
        actions,
        balanceAfter,
      },
      'Decision pipeline completed money-out event'
    );

    return {
      statusCode: 200,
      body: {
        decision,
        reason_codes: reasonCodes,
        matched_rules: matchedRules,
        actions,
        balance_after: balanceAfter,
        facts,
        explanation,
      },
    };
  }

  return {
    prepareEvent,
    processEvent,
  };
}
