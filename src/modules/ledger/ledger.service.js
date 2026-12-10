import { LEDGER_ENTRY_TYPES } from '../../repositories/collections.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import { parseNightWatchTimestamp } from '../../utils/time.js';
import { EVENT_TYPES } from '../events/constants.js';

function resolveSessionOptions(options = {}) {
  const session = options?.session ?? options?.mongoSession;
  return session ? { session } : {};
}

function assertPositiveIntegerAmount(amount, contextLabel) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new AppError({
      statusCode: 400,
      code: ERROR_CODES.INVALID_FIELD,
      message: `${contextLabel} requires a positive integer amount`,
    });
  }
}

function deriveDhakaHourKey(tsString) {
  const parsed = parseNightWatchTimestamp(tsString);
  if (!parsed.isValid) {
    throw new AppError({
      statusCode: 400,
      code: ERROR_CODES.INVALID_FIELD,
      message: `Invalid Night Watch timestamp for hold reservation: ${tsString}`,
    });
  }
  return parsed.toFormat("yyyy-MM-dd'T'HH");
}

/**
 * Financial Ledger Service.
 *
 * Responsibilities:
 * - Maintain exact per-session account balances (`balance` = available balance, `reserved_balance` = OPEN holds).
 * - Enforce atomic debit, credit, hold reservation, hold release, hold capture, internal transfers, and irreversible freezes.
 * - Record immutable `ledger_entries` for auditability and duplicate-mutation protection.
 * - Strictly obey the Single Outer Transaction Rule: never open a nested MongoDB transaction when `mongoSession` is provided.
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/accounts.repository.js').createAccountsRepository>} deps.accountsRepo
 * @param {ReturnType<import('../../repositories/holds.repository.js').createHoldsRepository>} deps.holdsRepo
 * @param {ReturnType<import('../../repositories/ledger.repository.js').createLedgerRepository>} deps.ledgerRepo
 * @param {ReturnType<import('../../repositories/transactionManager.js').createTransactionManager> | null} [deps.transactionManager]
 * @param {import('pino').Logger} [deps.logger]
 */
export function createLedgerService({
  accountsRepo,
  holdsRepo,
  ledgerRepo,
  transactionManager = null,
  logger,
}) {
  /**
   * Runs `work(txSession)` using the caller's outer `mongoSession` when supplied (zero nested transactions),
   * or wraps in `transactionManager.withTransaction()` for standalone multi-document calls.
   */
  async function runWithSession(mongoSession, work) {
    if (mongoSession) {
      return work(mongoSession);
    }
    if (transactionManager) {
      return transactionManager.withTransaction(work);
    }
    return work(undefined);
  }

  async function diagnoseDebitOrReserveFailure(sessionId, accountId, amount, txSession) {
    const account = await accountsRepo.findBySessionAndAccountId(sessionId, accountId, {
      session: txSession,
    });
    if (!account) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
        message: `Unknown account ${accountId} in session ${sessionId}`,
      });
    }
    if (account.frozen) {
      throw new AppError({
        statusCode: 409,
        code: 'ACCOUNT_FROZEN',
        message: `Account ${accountId} in session ${sessionId} is frozen`,
      });
    }
    throw new AppError({
      statusCode: 409,
      code: 'INSUFFICIENT_FUNDS',
      message: `Account ${accountId} in session ${sessionId} has insufficient available balance (${account.balance}) for amount ${amount}`,
    });
  }

  async function diagnoseReservedFailure(sessionId, accountId, amount, txSession) {
    const account = await accountsRepo.findBySessionAndAccountId(sessionId, accountId, {
      session: txSession,
    });
    if (!account) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
        message: `Unknown account ${accountId} in session ${sessionId}`,
      });
    }
    throw new AppError({
      statusCode: 409,
      code: ERROR_CODES.INTERNAL_ERROR,
      message: `Account ${accountId} in session ${sessionId} has insufficient reserved balance (${account.reserved_balance}) for amount ${amount}`,
    });
  }

  /**
   * Fetches the full account state document for `(sessionId, accountId)`.
   *
   * @param {string} sessionId
   * @param {string} accountId
   * @param {object} [options]
   * @returns {Promise<object | null>}
   */
  async function getAccountState(sessionId, accountId, options = {}) {
    return accountsRepo.findBySessionAndAccountId(
      sessionId,
      accountId,
      resolveSessionOptions(options)
    );
  }

  /**
   * Returns the current available balance of `(sessionId, accountId)`.
   *
   * @param {string} sessionId
   * @param {string} accountId
   * @param {object} [options]
   * @returns {Promise<number>}
   */
  async function getAvailableBalance(sessionId, accountId, options = {}) {
    const account = await getAccountState(sessionId, accountId, options);
    if (!account) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
        message: `Unknown account ${accountId} in session ${sessionId}`,
      });
    }
    return account.balance;
  }

  /**
   * Checks whether `(sessionId, accountId)` is frozen.
   *
   * @param {string} sessionId
   * @param {string} accountId
   * @param {object} [options]
   * @returns {Promise<boolean>}
   */
  async function isAccountFrozen(sessionId, accountId, options = {}) {
    const account = await getAccountState(sessionId, accountId, options);
    if (!account) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
        message: `Unknown account ${accountId} in session ${sessionId}`,
      });
    }
    return Boolean(account.frozen);
  }

  /**
   * Credits an account's available balance (allowed even on frozen accounts per §10.1)
   * and records an immutable ledger entry.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {string} params.accountId
   * @param {number} params.amount
   * @param {string} [params.entryType='CREDIT']
   * @param {number | null} [params.refSeq=null]
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ balanceAfter: number, reservedBalanceAfter: number }>}
   */
  async function credit({
    sessionId,
    seq,
    accountId,
    amount,
    entryType = LEDGER_ENTRY_TYPES.CREDIT,
    refSeq = null,
    mongoSession,
  }) {
    assertPositiveIntegerAmount(amount, 'credit');

    return runWithSession(mongoSession, async (txSession) => {
      const updated = await accountsRepo.creditBalance(sessionId, accountId, amount, {
        session: txSession,
      });

      if (!updated) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.UNKNOWN_ACCOUNT,
          message: `Unknown account ${accountId} in session ${sessionId}`,
        });
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: refSeq ?? null,
          account_id: accountId,
          entry_type: entryType,
          amount,
          balance_after: updated.balance,
          reserved_balance_after: updated.reserved_balance,
        },
        { session: txSession }
      );

      logger?.debug(
        {
          sessionId,
          seq,
          accountId,
          amount,
          entryType,
          balanceAfter: updated.balance,
        },
        'Account credited'
      );

      return {
        balanceAfter: updated.balance,
        reservedBalanceAfter: updated.reserved_balance,
      };
    });
  }

  /**
   * Atomically debits an unfrozen account with sufficient available balance
   * and records an immutable `DEBIT` ledger entry.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {string} params.accountId
   * @param {number} params.amount
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ balanceAfter: number, reservedBalanceAfter: number }>}
   */
  async function debit({ sessionId, seq, accountId, amount, mongoSession }) {
    assertPositiveIntegerAmount(amount, 'debit');

    return runWithSession(mongoSession, async (txSession) => {
      const updated = await accountsRepo.debitBalance(sessionId, accountId, amount, {
        session: txSession,
      });

      if (!updated) {
        await diagnoseDebitOrReserveFailure(sessionId, accountId, amount, txSession);
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: null,
          account_id: accountId,
          entry_type: LEDGER_ENTRY_TYPES.DEBIT,
          amount,
          balance_after: updated.balance,
          reserved_balance_after: updated.reserved_balance,
        },
        { session: txSession }
      );

      logger?.debug(
        {
          sessionId,
          seq,
          accountId,
          amount,
          balanceAfter: updated.balance,
        },
        'Account debited'
      );

      return {
        balanceAfter: updated.balance,
        reservedBalanceAfter: updated.reserved_balance,
      };
    });
  }

  /**
   * Atomically executes an approved `INTERNAL` transfer:
   * debits sender (`DEBIT`) and immediately credits receiver `A-` account (`INTERNAL_CREDIT`).
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {string} params.senderAccountId
   * @param {string} params.receiverAccountId
   * @param {number} params.amount
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ senderBalanceAfter: number, receiverBalanceAfter: number }>}
   */
  async function applyInternalTransferApproval({
    sessionId,
    seq,
    senderAccountId,
    receiverAccountId,
    amount,
    mongoSession,
  }) {
    assertPositiveIntegerAmount(amount, 'applyInternalTransferApproval');

    return runWithSession(mongoSession, async (txSession) => {
      const debitedSender = await accountsRepo.debitBalance(sessionId, senderAccountId, amount, {
        session: txSession,
      });

      if (!debitedSender) {
        await diagnoseDebitOrReserveFailure(sessionId, senderAccountId, amount, txSession);
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: null,
          account_id: senderAccountId,
          entry_type: LEDGER_ENTRY_TYPES.DEBIT,
          amount,
          balance_after: debitedSender.balance,
          reserved_balance_after: debitedSender.reserved_balance,
        },
        { session: txSession }
      );

      const creditedReceiver = await accountsRepo.creditBalance(
        sessionId,
        receiverAccountId,
        amount,
        { session: txSession }
      );

      if (!creditedReceiver) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.UNKNOWN_ACCOUNT,
          message: `Unknown receiver account ${receiverAccountId} in session ${sessionId}`,
        });
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: null,
          account_id: receiverAccountId,
          entry_type: LEDGER_ENTRY_TYPES.INTERNAL_CREDIT,
          amount,
          balance_after: creditedReceiver.balance,
          reserved_balance_after: creditedReceiver.reserved_balance,
        },
        { session: txSession }
      );

      const senderBalanceAfter =
        senderAccountId === receiverAccountId ? creditedReceiver.balance : debitedSender.balance;

      logger?.debug(
        {
          sessionId,
          seq,
          senderAccountId,
          receiverAccountId,
          amount,
          senderBalanceAfter,
          receiverBalanceAfter: creditedReceiver.balance,
        },
        'Internal transfer approved and settled'
      );

      return {
        senderBalanceAfter,
        receiverBalanceAfter: creditedReceiver.balance,
      };
    });
  }

  /**
   * Atomically reserves funds for a `HOLD` decision:
   * lowers sender available `balance`, raises `reserved_balance`, creates an `OPEN` hold record,
   * and records `HOLD_RESERVE`. Does NOT credit any receiver account.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {object} params.event
   * @param {string} [params.dhakaHourKey]
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ hold: object, balanceAfter: number, reservedBalanceAfter: number }>}
   */
  async function reserve({ sessionId, seq, event, dhakaHourKey, mongoSession }) {
    assertPositiveIntegerAmount(event?.amount, 'reserve');

    const accountId = event.account_id;
    const amount = event.amount;
    const isInternalTransfer = event.type === EVENT_TYPES.TRANSFER && event.rail === 'INTERNAL';
    const counterpartyAccountId = event.counterparty?.account_id ?? null;
    const receiverAccountId = isInternalTransfer ? counterpartyAccountId : null;
    const resolvedHourKey = dhakaHourKey || deriveDhakaHourKey(event.ts);

    return runWithSession(mongoSession, async (txSession) => {
      const updated = await accountsRepo.reserveBalance(sessionId, accountId, amount, {
        session: txSession,
      });

      if (!updated) {
        await diagnoseDebitOrReserveFailure(sessionId, accountId, amount, txSession);
      }

      const hold = await holdsRepo.create(
        {
          session_id: sessionId,
          event_seq: seq,
          event_type: event.type,
          account_id: accountId,
          receiver_account_id: receiverAccountId,
          counterparty_account_id: counterpartyAccountId,
          rail: event.rail ?? null,
          amount,
          dhaka_hour_key: resolvedHourKey,
        },
        { session: txSession }
      );

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: null,
          account_id: accountId,
          entry_type: LEDGER_ENTRY_TYPES.HOLD_RESERVE,
          amount,
          balance_after: updated.balance,
          reserved_balance_after: updated.reserved_balance,
        },
        { session: txSession }
      );

      logger?.debug(
        {
          sessionId,
          seq,
          accountId,
          amount,
          receiverAccountId,
          dhakaHourKey: resolvedHourKey,
          balanceAfter: updated.balance,
          reservedBalanceAfter: updated.reserved_balance,
        },
        'Funds reserved for HOLD'
      );

      return {
        hold,
        balanceAfter: updated.balance,
        reservedBalanceAfter: updated.reserved_balance,
      };
    });
  }

  /**
   * Releases a previously reserved hold back to the sender's available balance (on analyst `FRAUD` verdict).
   * Never credits any receiver account. Records `HOLD_RELEASE`.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.verdictSeq
   * @param {object} params.hold
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ balanceAfter: number, reservedBalanceAfter: number }>}
   */
  async function release({ sessionId, verdictSeq, hold, mongoSession }) {
    assertPositiveIntegerAmount(hold?.amount, 'release');

    return runWithSession(mongoSession, async (txSession) => {
      const updated = await accountsRepo.releaseReservedBalance(
        sessionId,
        hold.account_id,
        hold.amount,
        { session: txSession }
      );

      if (!updated) {
        await diagnoseReservedFailure(sessionId, hold.account_id, hold.amount, txSession);
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: verdictSeq,
          ref_seq: hold.event_seq,
          account_id: hold.account_id,
          entry_type: LEDGER_ENTRY_TYPES.HOLD_RELEASE,
          amount: hold.amount,
          balance_after: updated.balance,
          reserved_balance_after: updated.reserved_balance,
        },
        { session: txSession }
      );

      logger?.debug(
        {
          sessionId,
          verdictSeq,
          refSeq: hold.event_seq,
          accountId: hold.account_id,
          amount: hold.amount,
          balanceAfter: updated.balance,
          reservedBalanceAfter: updated.reserved_balance,
        },
        'Hold released back to sender'
      );

      return {
        balanceAfter: updated.balance,
        reservedBalanceAfter: updated.reserved_balance,
      };
    });
  }

  /**
   * Captures a previously reserved hold into a final debit (on analyst `LEGIT` verdict).
   * Decreases sender `reserved_balance` (available `balance` unchanged), records `HOLD_CAPTURE`,
   * and if `hold.receiver_account_id` is present (`INTERNAL` transfer), credits receiver and records `INTERNAL_CREDIT`.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.verdictSeq
   * @param {object} params.hold
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ senderBalanceAfter: number, receiverBalanceAfter: number | null }>}
   */
  async function capture({ sessionId, verdictSeq, hold, mongoSession }) {
    assertPositiveIntegerAmount(hold?.amount, 'capture');

    return runWithSession(mongoSession, async (txSession) => {
      const updatedSender = await accountsRepo.captureReservedBalance(
        sessionId,
        hold.account_id,
        hold.amount,
        { session: txSession }
      );

      if (!updatedSender) {
        await diagnoseReservedFailure(sessionId, hold.account_id, hold.amount, txSession);
      }

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: verdictSeq,
          ref_seq: hold.event_seq,
          account_id: hold.account_id,
          entry_type: LEDGER_ENTRY_TYPES.HOLD_CAPTURE,
          amount: hold.amount,
          balance_after: updatedSender.balance,
          reserved_balance_after: updatedSender.reserved_balance,
        },
        { session: txSession }
      );

      let receiverBalanceAfter = null;
      let senderBalanceAfter = updatedSender.balance;

      if (hold.receiver_account_id) {
        const updatedReceiver = await accountsRepo.creditBalance(
          sessionId,
          hold.receiver_account_id,
          hold.amount,
          { session: txSession }
        );

        if (!updatedReceiver) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.UNKNOWN_ACCOUNT,
            message: `Unknown receiver account ${hold.receiver_account_id} in session ${sessionId}`,
          });
        }

        await ledgerRepo.insert(
          {
            session_id: sessionId,
            event_seq: verdictSeq,
            ref_seq: hold.event_seq,
            account_id: hold.receiver_account_id,
            entry_type: LEDGER_ENTRY_TYPES.INTERNAL_CREDIT,
            amount: hold.amount,
            balance_after: updatedReceiver.balance,
            reserved_balance_after: updatedReceiver.reserved_balance,
          },
          { session: txSession }
        );

        receiverBalanceAfter = updatedReceiver.balance;
        if (hold.receiver_account_id === hold.account_id) {
          senderBalanceAfter = updatedReceiver.balance;
        }
      }

      logger?.debug(
        {
          sessionId,
          verdictSeq,
          refSeq: hold.event_seq,
          accountId: hold.account_id,
          receiverAccountId: hold.receiver_account_id ?? null,
          amount: hold.amount,
          senderBalanceAfter,
          receiverBalanceAfter,
        },
        'Hold captured into final settlement'
      );

      return {
        senderBalanceAfter,
        receiverBalanceAfter,
      };
    });
  }

  /**
   * Irreversibly freezes an account for the remainder of the session (§10.5)
   * and records a `FREEZE` audit ledger entry.
   *
   * @param {object} params
   * @param {string} params.sessionId
   * @param {number} params.seq
   * @param {string} params.accountId
   * @param {import('mongodb').ClientSession} [params.mongoSession]
   * @returns {Promise<{ account: object, action: { type: 'FREEZE', account_id: string } }>}
   */
  async function freezeAccount({ sessionId, seq, accountId, mongoSession }) {
    const action = { type: 'FREEZE', account_id: accountId };

    return runWithSession(mongoSession, async (txSession) => {
      const existing = await accountsRepo.findBySessionAndAccountId(sessionId, accountId, {
        session: txSession,
      });

      if (!existing) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.UNKNOWN_ACCOUNT,
          message: `Unknown account ${accountId} in session ${sessionId}`,
        });
      }

      if (existing.frozen) {
        return { account: existing, action };
      }

      const updated = await accountsRepo.freezeAccount(sessionId, accountId, seq, {
        session: txSession,
      });

      await ledgerRepo.insert(
        {
          session_id: sessionId,
          event_seq: seq,
          ref_seq: null,
          account_id: accountId,
          entry_type: LEDGER_ENTRY_TYPES.FREEZE,
          amount: 0,
          balance_after: updated.balance,
          reserved_balance_after: updated.reserved_balance,
        },
        { session: txSession }
      );

      logger?.info({ sessionId, seq, accountId }, 'Account frozen irreversibly for session');

      return { account: updated, action };
    });
  }

  return {
    getAvailableBalance,
    getAccountState,
    isAccountFrozen,
    credit,
    debit,
    reserve,
    release,
    capture,
    applyInternalTransferApproval,
    freezeAccount,
  };
}
