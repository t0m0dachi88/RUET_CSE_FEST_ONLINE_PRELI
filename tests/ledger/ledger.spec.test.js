import { describe, it, expect } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  buildSessionStart,
  buildTransfer,
  buildInternalTransfer,
  buildMfsCashout,
  buildCardTxn,
  buildBillPay,
  buildSalaryCredit,
  buildRemittanceIn,
  buildAnalystVerdict,
  createConfigurableRuleEngineAdapter,
} from '../fixtures/backendFixtures.js';
import {
  createRepositories,
  EVENT_STATUS,
  HOLD_STATUS,
  LEDGER_ENTRY_TYPES,
  SESSION_STATUS,
} from '../../src/repositories/index.js';
import { createLedgerService, createDecisionPipeline } from '../../src/modules/ledger/index.js';
import { createAnalystService } from '../../src/modules/analysts/index.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Night Watch Backend Specification — Financial Ledger & Decision Pipeline (§8, §10)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  async function setupLedgerHarness({
    sessionId = 'S-LEDGER-01',
    accounts = [
      { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
      { account_id: 'A-202', customer_id: 'C-202', balance: 40000 },
    ],
    holdCapacityPerHour = 5,
    ruleEngineOptions = {},
  } = {}) {
    const mongo = createInMemoryMongo();
    const repos = createRepositories({
      db: mongo.db,
      client: mongo.client,
      logger: silentLogger,
    });
    await repos.ensureAllIndexes();

    const startEvt = buildSessionStart({
      session_id: sessionId,
      seq: 1,
      config: {
        hold_capacity_per_hour: holdCapacityPerHour,
        accounts,
      },
    });

    const sessionDoc = await repos.sessions.create({
      session_id: sessionId,
      status: SESSION_STATUS.ACTIVE,
      config: startEvt.config,
      sequence_state: {
        last_processed_seq: 1,
        next_expected_seq: 2,
        next_seq_to_process: 2,
        gap_deadline_at: null,
        skipped_seqs: [],
      },
    });
    await repos.accounts.insertManyForSession(sessionId, startEvt.config.accounts);

    const ledgerService = createLedgerService({
      accountsRepo: repos.accounts,
      holdsRepo: repos.holds,
      ledgerRepo: repos.ledger,
      transactionManager: repos.transactionManager,
      logger: silentLogger,
    });

    const analystService = createAnalystService({
      holdsRepo: repos.holds,
      analystCapacitiesRepo: repos.analystCapacities,
      confirmedFraudPayeesRepo: repos.confirmedFraudPayees,
      eventsRepo: repos.events,
      ledgerService,
      transactionManager: repos.transactionManager,
      logger: silentLogger,
    });

    const ruleEngineAdapter = createConfigurableRuleEngineAdapter(ruleEngineOptions);

    const decisionPipeline = createDecisionPipeline({
      ledgerService,
      analystService,
      ruleEngineAdapter,
      logger: silentLogger,
    });

    /**
     * Runs one event through `decisionPipeline.processEvent` inside a single outer transaction
     * (mirroring EventSequencer transaction ownership in docs/backend-phase-contracts.md §4)
     * and records the event as PROCESSED in `events`.
     */
    async function runPipelineEvent(event) {
      return repos.transactionManager.withTransaction(async (mongoSession) => {
        const currentSession = await repos.sessions.findBySessionId(event.session_id, {
          session: mongoSession,
        });

        await repos.events.insert(
          {
            session_id: event.session_id,
            seq: event.seq,
            type: event.type,
            ts: event.ts,
            ts_date: new Date(event.ts),
            received_at: event.received_at,
            status: EVENT_STATUS.PENDING,
            payload_hash: `hash-${event.session_id}-${event.seq}`,
            payload: event,
          },
          { session: mongoSession }
        );

        const res = await decisionPipeline.processEvent(event, {
          sessionId: event.session_id,
          seq: event.seq,
          payloadHash: `hash-${event.session_id}-${event.seq}`,
          session: currentSession,
          mongoSession,
          sessionsRepo: repos.sessions,
          accountsRepo: repos.accounts,
          eventsRepo: repos.events,
          responsesRepo: repos.responses,
        });

        await repos.events.markProcessed(event.session_id, event.seq, {
          session: mongoSession,
        });

        return res;
      });
    }

    return {
      mongo,
      repos,
      sessionId,
      sessionDoc,
      ledgerService,
      analystService,
      ruleEngineAdapter,
      decisionPipeline,
      runPipelineEvent,
    };
  }

  // =========================================================================
  // 1. SUCCESSFUL DEBITS & INSUFFICIENT FUNDS (§10.1, §10.2 Step 3)
  // =========================================================================
  describe('1. Money-Out Debits & Insufficient Funds', () => {
    it('debits available balance across all money-out event types (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) and writes DEBIT ledger entries', async () => {
      const { sessionId, repos, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 50000 }],
      });

      const rTransfer = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 15000 })
      );
      expect(rTransfer.statusCode).toBe(200);
      expect(rTransfer.body.decision).toBe('APPROVE');
      expect(rTransfer.body.reason_codes).toEqual(['NONE']);
      expect(rTransfer.body.actions).toEqual([]);
      expect(rTransfer.body.balance_after).toBe(35000);
      expect(typeof rTransfer.body.explanation).toBe('string');
      expect(rTransfer.body.explanation.length).toBeGreaterThan(0);

      const rMfs = await runPipelineEvent(
        buildMfsCashout({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 10000 })
      );
      expect(rMfs.body.decision).toBe('APPROVE');
      expect(rMfs.body.balance_after).toBe(25000);

      const rCard = await runPipelineEvent(
        buildCardTxn({ session_id: sessionId, seq: 4, account_id: 'A-101', amount: 5000 })
      );
      expect(rCard.body.decision).toBe('APPROVE');
      expect(rCard.body.balance_after).toBe(20000);

      const rBill = await runPipelineEvent(
        buildBillPay({ session_id: sessionId, seq: 5, account_id: 'A-101', amount: 20000 })
      );
      expect(rBill.body.decision).toBe('APPROVE');
      expect(rBill.body.balance_after).toBe(0);

      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(0);
      const entries = await repos.ledger.findBySessionAndAccount(sessionId, 'A-101');
      expect(entries.map((e) => e.entry_type)).toEqual([
        LEDGER_ENTRY_TYPES.DEBIT,
        LEDGER_ENTRY_TYPES.DEBIT,
        LEDGER_ENTRY_TYPES.DEBIT,
        LEDGER_ENTRY_TYPES.DEBIT,
      ]);
      expect(entries.map((e) => e.balance_after)).toEqual([35000, 25000, 20000, 0]);
    });

    it('declines with INSUFFICIENT_FUNDS at Step 3 without invoking Rule Engine or altering balance', async () => {
      const { sessionId, ledgerService, ruleEngineAdapter, runPipelineEvent } =
        await setupLedgerHarness({
          accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 10000 }],
        });

      const res = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 10001 })
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.decision).toBe('DECLINE');
      expect(res.body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
      expect(res.body.matched_rules).toEqual([]);
      expect(res.body.actions).toEqual([]);
      expect(res.body.balance_after).toBe(10000);
      expect(typeof res.body.explanation).toBe('string');
      expect(ruleEngineAdapter.evaluateCalls).toHaveLength(0);
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(10000);
    });
  });

  // =========================================================================
  // 2. MONEY-IN CREDITS (SALARY_CREDIT, REMITTANCE_IN) (§10.1, §10.2 Step 1)
  // =========================================================================
  describe('2. Money-In Credits (SALARY_CREDIT & REMITTANCE_IN)', () => {
    it('credits SALARY_CREDIT and REMITTANCE_IN unconditionally at Step 1 without calling Rule Engine', async () => {
      const { sessionId, repos, ruleEngineAdapter, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 25000 }],
        ruleEngineOptions: {
          // Even if rule engine would DECLINE everything, money-in skips Step 4
          defaultOutcome: {
            decision: 'DECLINE',
            reason_codes: ['ACCOUNT_TAKEOVER'],
            matched_rules: ['R-BLOCK-ALL'],
            freeze: true,
          },
        },
      });

      const rSalary = await runPipelineEvent(
        buildSalaryCredit({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 60000 })
      );
      expect(rSalary.statusCode).toBe(200);
      expect(rSalary.body.decision).toBe('APPROVE');
      expect(rSalary.body.reason_codes).toEqual(['NONE']);
      expect(rSalary.body.matched_rules).toEqual([]);
      expect(rSalary.body.actions).toEqual([]);
      expect(rSalary.body.balance_after).toBe(85000);

      const rRemit = await runPipelineEvent(
        buildRemittanceIn({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 15000 })
      );
      expect(rRemit.statusCode).toBe(200);
      expect(rRemit.body.decision).toBe('APPROVE');
      expect(rRemit.body.reason_codes).toEqual(['NONE']);
      expect(rRemit.body.matched_rules).toEqual([]);
      expect(rRemit.body.actions).toEqual([]);
      expect(rRemit.body.balance_after).toBe(100000);

      expect(ruleEngineAdapter.evaluateCalls).toHaveLength(0);
      const entries = await repos.ledger.findBySessionAndAccount(sessionId, 'A-101');
      expect(entries.map((e) => e.entry_type)).toEqual([
        LEDGER_ENTRY_TYPES.CREDIT,
        LEDGER_ENTRY_TYPES.CREDIT,
      ]);
    });

    it('credits incoming SALARY_CREDIT and REMITTANCE_IN even into a FROZEN account (§10.1, §10.5)', async () => {
      const { sessionId, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 30000 }],
      });

      await ledgerService.freezeAccount({ sessionId, seq: 2, accountId: 'A-101' });
      expect(await ledgerService.isAccountFrozen(sessionId, 'A-101')).toBe(true);

      const rSalary = await runPipelineEvent(
        buildSalaryCredit({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 45000 })
      );
      expect(rSalary.body.decision).toBe('APPROVE');
      expect(rSalary.body.reason_codes).toEqual(['NONE']);
      expect(rSalary.body.balance_after).toBe(75000);

      const rRemit = await runPipelineEvent(
        buildRemittanceIn({ session_id: sessionId, seq: 4, account_id: 'A-101', amount: 25000 })
      );
      expect(rRemit.body.decision).toBe('APPROVE');
      expect(rRemit.body.balance_after).toBe(100000);

      // Account MUST remain irreversibly frozen
      expect(await ledgerService.isAccountFrozen(sessionId, 'A-101')).toBe(true);
    });
  });

  // =========================================================================
  // 3. FREEZE SEMANTICS & FROZEN ACCOUNT DECLINES (§10.2 Step 2 & 6, §10.5)
  // =========================================================================
  describe('3. Account FREEZE & Frozen Account Handling', () => {
    it('freezes account ONLY on final DECLINE with freeze: true, sets FREEZE action, and declines all later money-out events as ACCOUNT_FROZEN', async () => {
      const { sessionId, ledgerService, ruleEngineAdapter, runPipelineEvent } =
        await setupLedgerHarness({
          accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 50000 }],
          ruleEngineOptions: {
            bySeq: {
              2: {
                decision: 'DECLINE',
                reason_codes: ['ACCOUNT_TAKEOVER'],
                matched_rules: ['R-ATO-FREEZE'],
                freeze: true,
                facts: { high_risk: true },
                explanation: 'ATO detected; freeze account',
              },
            },
          },
        });

      // Seq 2 triggers DECLINE + FREEZE
      const rFreeze = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 20000 })
      );
      expect(rFreeze.body.decision).toBe('DECLINE');
      expect(rFreeze.body.reason_codes).toEqual(['ACCOUNT_TAKEOVER']);
      expect(rFreeze.body.matched_rules).toEqual(['R-ATO-FREEZE']);
      expect(rFreeze.body.actions).toEqual([{ type: 'FREEZE', account_id: 'A-101' }]);
      expect(rFreeze.body.balance_after).toBe(50000); // DECLINE changes no balance

      const accState = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(accState.frozen).toBe(true);
      expect(accState.frozen_at_seq).toBe(2);

      // Seq 3: subsequent money-out even with amount > balance MUST decline at Step 2 as ACCOUNT_FROZEN (before Step 3!)
      ruleEngineAdapter.resetLogs();
      const rFrozenOut = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 999999 })
      );
      expect(rFrozenOut.body.decision).toBe('DECLINE');
      expect(rFrozenOut.body.reason_codes).toEqual(['ACCOUNT_FROZEN']);
      expect(rFrozenOut.body.matched_rules).toEqual([]);
      expect(rFrozenOut.body.actions).toEqual([]);
      expect(rFrozenOut.body.balance_after).toBe(50000);
      expect(ruleEngineAdapter.evaluateCalls).toHaveLength(0);
    });

    it('does NOT freeze account on DECLINE with freeze: false, nor on APPROVE/HOLD even if freeze: true is returned', async () => {
      const { sessionId, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'DECLINE',
              reason_codes: ['CARD_TESTING'],
              matched_rules: ['R-NO-FREEZE'],
              freeze: false,
            },
            3: {
              decision: 'APPROVE',
              reason_codes: ['NONE'],
              matched_rules: [],
              freeze: true, // Must be ignored because decision is NOT DECLINE
            },
            4: {
              decision: 'HOLD',
              reason_codes: ['SOCIAL_ENGINEERING_SCAM'],
              matched_rules: ['R-HOLD-01'],
              freeze: true, // Must be ignored because decision is NOT DECLINE
            },
          },
        },
      });

      const r2 = await runPipelineEvent(
        buildCardTxn({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 1000 })
      );
      expect(r2.body.decision).toBe('DECLINE');
      expect(r2.body.actions).toEqual([]);
      expect(await ledgerService.isAccountFrozen(sessionId, 'A-101')).toBe(false);

      const r3 = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 5000 })
      );
      expect(r3.body.decision).toBe('APPROVE');
      expect(r3.body.actions).toEqual([]);
      expect(await ledgerService.isAccountFrozen(sessionId, 'A-101')).toBe(false);

      const r4 = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 4, account_id: 'A-101', amount: 10000 })
      );
      expect(r4.body.decision).toBe('HOLD');
      expect(r4.body.actions).toEqual([]);
      expect(await ledgerService.isAccountFrozen(sessionId, 'A-101')).toBe(false);
    });
  });

  // =========================================================================
  // 4. HOLD RESERVATION, FRAUD RELEASE & LEGIT CAPTURE (§10.1, §10.4)
  // =========================================================================
  describe('4. HOLD Reservation, FRAUD Release & LEGIT Capture', () => {
    it('reserves funds on HOLD (lowering available balance & raising reserved_balance) and restores balance on FRAUD release', async () => {
      const { sessionId, repos, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 60000 }],
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-ATO-HOLD'],
              freeze: false,
            },
          },
        },
      });

      // Seq 2: HOLD 40,000 -> available = 20,000, reserved = 40,000
      const rHold = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 40000 })
      );
      expect(rHold.body.decision).toBe('HOLD');
      expect(rHold.body.balance_after).toBe(20000);

      let acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(20000);
      expect(acc.reserved_balance).toBe(40000);

      let holdDoc = await repos.holds.findBySessionAndEventSeq(sessionId, 2);
      expect(holdDoc.status).toBe(HOLD_STATUS.OPEN);
      expect(holdDoc.amount).toBe(40000);

      // Seq 3: Attempt to transfer 25,000 while only 20,000 available -> DECLINE INSUFFICIENT_FUNDS
      const rShort = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 25000 })
      );
      expect(rShort.body.decision).toBe('DECLINE');
      expect(rShort.body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
      expect(rShort.body.balance_after).toBe(20000);

      // Seq 4: Analyst verdict FRAUD -> releases 40,000 -> available = 60,000, reserved = 0
      const rVerdict = await runPipelineEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 4, ref_seq: 2, verdict: 'FRAUD' })
      );
      expect(rVerdict.body).toEqual({
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
      });

      acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(60000);
      expect(acc.reserved_balance).toBe(0);

      holdDoc = await repos.holds.findBySessionAndEventSeq(sessionId, 2);
      expect(holdDoc.status).toBe(HOLD_STATUS.RELEASED);
      expect(holdDoc.verdict).toBe('FRAUD');
      expect(holdDoc.resolved_by_seq).toBe(4);

      // Seq 5: Now 25,000 transfer succeeds using released funds -> balance_after = 35,000
      const rAfterRelease = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 5, account_id: 'A-101', amount: 25000 })
      );
      expect(rAfterRelease.body.decision).toBe('APPROVE');
      expect(rAfterRelease.body.balance_after).toBe(35000);
    });

    it('captures reserved HOLD on LEGIT verdict, keeping available balance debited and zeroing reserved_balance', async () => {
      const { sessionId, repos, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 80000 }],
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['SOCIAL_ENGINEERING_SCAM'],
              matched_rules: ['R-SCAM-01'],
              freeze: false,
            },
          },
        },
      });

      const rHold = await runPipelineEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 30000 })
      );
      expect(rHold.body.balance_after).toBe(50000);

      const rLegit = await runPipelineEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'LEGIT' })
      );
      expect(rLegit.body.decision).toBe('ACK');

      const acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(50000);
      expect(acc.reserved_balance).toBe(0);

      const holdDoc = await repos.holds.findBySessionAndEventSeq(sessionId, 2);
      expect(holdDoc.status).toBe(HOLD_STATUS.CAPTURED);
      expect(holdDoc.verdict).toBe('LEGIT');
      expect(holdDoc.resolved_by_seq).toBe(3);

      const entries = await repos.ledger.findBySessionAndAccount(sessionId, 'A-101');
      expect(entries.map((e) => e.entry_type)).toEqual([
        LEDGER_ENTRY_TYPES.HOLD_RESERVE,
        LEDGER_ENTRY_TYPES.HOLD_CAPTURE,
      ]);
    });
  });

  // =========================================================================
  // 5. INTERNAL TRANSFERS (APPROVED, HELD+LEGIT, HELD+FRAUD) (§10.1, §10.4)
  // =========================================================================
  describe('5. INTERNAL Transfers (Immediate Approval, Held Capture, Held Release)', () => {
    it('immediately debits sender and credits receiver on APPROVED INTERNAL transfer', async () => {
      const { sessionId, repos, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [
          { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
          { account_id: 'A-202', customer_id: 'C-202', balance: 40000 },
        ],
      });

      const res = await runPipelineEvent(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 25000,
        })
      );

      expect(res.body.decision).toBe('APPROVE');
      expect(res.body.balance_after).toBe(75000); // sender's balance_after

      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(75000);
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-202')).toBe(65000);

      const senderEntries = await repos.ledger.findBySessionAndAccount(sessionId, 'A-101');
      const receiverEntries = await repos.ledger.findBySessionAndAccount(sessionId, 'A-202');
      expect(senderEntries[0].entry_type).toBe(LEDGER_ENTRY_TYPES.DEBIT);
      expect(receiverEntries[0].entry_type).toBe(LEDGER_ENTRY_TYPES.INTERNAL_CREDIT);
      expect(receiverEntries[0].balance_after).toBe(65000);
    });

    it('holds INTERNAL transfer without crediting receiver until LEGIT verdict captures and credits receiver', async () => {
      const { sessionId, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [
          { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
          { account_id: 'A-202', customer_id: 'C-202', balance: 40000 },
        ],
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['MULE_ACTIVITY'],
              matched_rules: ['R-MULE-01'],
              freeze: false,
            },
          },
        },
      });

      const rHold = await runPipelineEvent(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 30000,
        })
      );
      expect(rHold.body.decision).toBe('HOLD');
      expect(rHold.body.balance_after).toBe(70000);

      // Receiver MUST NOT be credited while hold is open
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-202')).toBe(40000);
      expect((await ledgerService.getAccountState(sessionId, 'A-101')).reserved_balance).toBe(30000);

      // LEGIT verdict captures hold and credits receiver
      const rLegit = await runPipelineEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'LEGIT' })
      );
      expect(rLegit.body.decision).toBe('ACK');

      const sender = await ledgerService.getAccountState(sessionId, 'A-101');
      const receiver = await ledgerService.getAccountState(sessionId, 'A-202');
      expect(sender.balance).toBe(70000);
      expect(sender.reserved_balance).toBe(0);
      expect(receiver.balance).toBe(70000); // 40000 + 30000
    });

    it('restores sender balance and NEVER credits receiver when held INTERNAL transfer receives FRAUD verdict', async () => {
      const { sessionId, ledgerService, runPipelineEvent } = await setupLedgerHarness({
        accounts: [
          { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
          { account_id: 'A-202', customer_id: 'C-202', balance: 40000 },
        ],
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['MULE_ACTIVITY'],
              matched_rules: ['R-MULE-02'],
              freeze: false,
            },
          },
        },
      });

      await runPipelineEvent(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 30000,
        })
      );

      // FRAUD verdict releases funds to sender, receiver stays at 40,000
      await runPipelineEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'FRAUD' })
      );

      const sender = await ledgerService.getAccountState(sessionId, 'A-101');
      const receiver = await ledgerService.getAccountState(sessionId, 'A-202');
      expect(sender.balance).toBe(100000);
      expect(sender.reserved_balance).toBe(0);
      expect(receiver.balance).toBe(40000);
    });
  });

  // =========================================================================
  // 6. TRANSACTION ROLLBACK ON MID-OPERATION ERROR (docs/backend-phase-contracts.md §4)
  // =========================================================================
  describe('6. Atomic Transaction Rollback on Mid-Operation Failure', () => {
    it('rolls back sender debit when an error occurs mid-INTERNAL transfer approval', async () => {
      const { mongo, sessionId, repos, ledgerService } = await setupLedgerHarness({
        accounts: [
          { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
          { account_id: 'A-202', customer_id: 'C-202', balance: 40000 },
        ],
      });

      // Fail on the 2nd ledger_entries insert (after sender debit + receiver credit/1st ledger entry)
      let ledgerInserts = 0;
      mongo.injectFailure('ledger_entries', 'insertOne', () => {
        ledgerInserts += 1;
        if (ledgerInserts === 2) {
          throw new Error('Injected mid-transaction failure on second ledger entry');
        }
      });

      await expect(
        ledgerService.applyInternalTransferApproval({
          sessionId,
          seq: 2,
          senderAccountId: 'A-101',
          receiverAccountId: 'A-202',
          amount: 25000,
        })
      ).rejects.toThrow('Injected mid-transaction failure');

      mongo.clearFailures();

      // Both accounts and ledger_entries MUST be completely rolled back
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(100000);
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-202')).toBe(40000);
      expect(await repos.ledger.findBySessionAndEventSeq(sessionId, 2)).toEqual([]);
    });

    it('rolls back account reservation and hold document when ledger write fails mid-HOLD reserve', async () => {
      const { mongo, sessionId, repos, ledgerService } = await setupLedgerHarness({
        accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
      });

      mongo.injectFailure('ledger_entries', 'insertOne', () => {
        throw new Error('Injected ledger failure during HOLD reserve');
      });

      await expect(
        ledgerService.reserve({
          sessionId,
          seq: 2,
          event: buildTransfer({ session_id: sessionId, seq: 2, amount: 30000 }),
          dhakaHourKey: '2026-12-10T22',
        })
      ).rejects.toThrow('Injected ledger failure during HOLD reserve');

      mongo.clearFailures();

      const acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(100000);
      expect(acc.reserved_balance).toBe(0);
      expect(await repos.holds.findBySessionAndEventSeq(sessionId, 2)).toBeNull();
      expect(await repos.ledger.findBySessionAndEventSeq(sessionId, 2)).toEqual([]);
    });
  });
});
