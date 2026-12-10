import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import { createRepositories, EVENT_STATUS, HOLD_STATUS, LEDGER_ENTRY_TYPES } from '../../src/repositories/index.js';
import {
  LEDGER_MODULE_STATUS,
  createLedgerService,
  createDecisionPipeline,
} from '../../src/modules/ledger/index.js';
import { createAnalystService } from '../../src/modules/analysts/index.js';
import { toNightWatchDate } from '../../src/utils/time.js';

function makeSessionDoc(sessionId, overrides = {}) {
  return {
    session_id: sessionId,
    status: 'ACTIVE',
    config: {
      night_start: '2026-12-10T22:00:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 2,
      gap_timeout_ms: 1500,
      ...(overrides.config || {}),
    },
    ruleset_metadata: {
      version: 'R-1',
      default_decision: 'APPROVE',
      default_reason: 'NONE',
      rule_count: 1,
      compiled: true,
      updated_at_seq: 1,
    },
    sequence_state: {
      last_processed_seq: 1,
      next_expected_seq: 2,
      next_seq_to_process: 2,
      gap_deadline_at: null,
      skipped_seqs: [],
    },
    started_at: toNightWatchDate('2026-12-10T22:00:00+06:00'),
    ended_at: null,
    ...overrides,
  };
}

function makeCustomer(id = 'C-1') {
  return {
    id,
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 365,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: 'Dhaka',
  };
}

function makeTransferEvent(overrides = {}) {
  return {
    session_id: 'S-1',
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T22:15:00+06:00',
    received_at: '2026-12-10T22:15:01+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 10000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: {
      account_id: 'X-900',
      bank: 'Other Bank',
      name: 'Payee One',
      first_seen: null,
    },
    ...overrides,
  };
}

describe('Financial Ledger & Decision Pipeline Unit Tests', () => {
  let mongo;
  let repos;
  let ledgerService;
  let analystService;

  beforeEach(async () => {
    mongo = createInMemoryMongo();
    repos = createRepositories({ db: mongo.db, client: mongo.client });
    await repos.ensureAllIndexes();

    ledgerService = createLedgerService({
      accountsRepo: repos.accounts,
      holdsRepo: repos.holds,
      ledgerRepo: repos.ledger,
      transactionManager: repos.transactionManager,
    });

    analystService = createAnalystService({
      holdsRepo: repos.holds,
      analystCapacitiesRepo: repos.analystCapacities,
      confirmedFraudPayeesRepo: repos.confirmedFraudPayees,
      eventsRepo: repos.events,
      ledgerService,
      transactionManager: repos.transactionManager,
    });

    await repos.sessions.create(makeSessionDoc('S-1'));
    await repos.accounts.insertManyForSession('S-1', [
      { account_id: 'A-1', customer_id: 'C-1', balance: 50000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 20000 },
    ]);
  });

  describe('Module exports & account reads', () => {
    it('exports implemented status and factories', () => {
      expect(LEDGER_MODULE_STATUS).toBe('implemented');
      expect(typeof createLedgerService).toBe('function');
      expect(typeof createDecisionPipeline).toBe('function');
    });

    it('reads account state, available balance, and frozen flag scoped by session_id', async () => {
      await repos.sessions.create(makeSessionDoc('S-2'));
      await repos.accounts.insertManyForSession('S-2', [
        { account_id: 'A-1', customer_id: 'C-1', balance: 999 },
      ]);

      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
      expect(await ledgerService.getAvailableBalance('S-2', 'A-1')).toBe(999);
      expect(await ledgerService.isAccountFrozen('S-1', 'A-1')).toBe(false);

      const state = await ledgerService.getAccountState('S-1', 'A-1');
      expect(state.opening_balance).toBe(50000);
      expect(state.reserved_balance).toBe(0);

      await expect(ledgerService.getAvailableBalance('S-1', 'A-MISSING')).rejects.toMatchObject({
        statusCode: 400,
        code: 'UNKNOWN_ACCOUNT',
      });
    });
  });

  describe('LedgerService atomic financial mutations', () => {
    it('credits available balance even on frozen accounts and records immutable CREDIT entry', async () => {
      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 2, accountId: 'A-1' });
      expect(await ledgerService.isAccountFrozen('S-1', 'A-1')).toBe(true);

      const res = await ledgerService.credit({
        sessionId: 'S-1',
        seq: 3,
        accountId: 'A-1',
        amount: 15000,
      });

      expect(res).toEqual({ balanceAfter: 65000, reservedBalanceAfter: 0 });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(65000);

      const entries = await repos.ledger.findBySessionAndAccount('S-1', 'A-1');
      expect(entries.map((e) => e.entry_type)).toEqual([
        LEDGER_ENTRY_TYPES.FREEZE,
        LEDGER_ENTRY_TYPES.CREDIT,
      ]);
      expect(entries[1].amount).toBe(15000);
      expect(entries[1].balance_after).toBe(65000);
    });

    it('prevents duplicate ledger mutation on same (session_id, event_seq, account_id, entry_type) and rolls back atomically', async () => {
      await ledgerService.debit({
        sessionId: 'S-1',
        seq: 2,
        accountId: 'A-1',
        amount: 10000,
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(40000);

      await expect(
        ledgerService.debit({
          sessionId: 'S-1',
          seq: 2,
          accountId: 'A-1',
          amount: 10000,
        })
      ).rejects.toMatchObject({ code: 11000 });

      // Transaction rolled back the duplicate balance decrement!
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(40000);
    });

    it('debits exact balance down to zero and rejects insufficient funds or frozen account', async () => {
      const ok = await ledgerService.debit({
        sessionId: 'S-1',
        seq: 2,
        accountId: 'A-1',
        amount: 50000,
      });
      expect(ok).toEqual({ balanceAfter: 0, reservedBalanceAfter: 0 });

      await expect(
        ledgerService.debit({
          sessionId: 'S-1',
          seq: 3,
          accountId: 'A-1',
          amount: 1,
        })
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });

      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 4, accountId: 'A-2' });
      await expect(
        ledgerService.debit({
          sessionId: 'S-1',
          seq: 5,
          accountId: 'A-2',
          amount: 100,
        })
      ).rejects.toMatchObject({ code: 'ACCOUNT_FROZEN' });
    });

    it('settles approved INTERNAL transfer atomically (even to frozen receiver) and rolls back on failure', async () => {
      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 2, accountId: 'A-2' });

      const result = await ledgerService.applyInternalTransferApproval({
        sessionId: 'S-1',
        seq: 3,
        senderAccountId: 'A-1',
        receiverAccountId: 'A-2',
        amount: 12000,
      });

      expect(result).toEqual({ senderBalanceAfter: 38000, receiverBalanceAfter: 32000 });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(38000);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(32000);

      const entries = await repos.ledger.findBySessionAndEventSeq('S-1', 3);
      expect(entries.map((e) => ({ acc: e.account_id, type: e.entry_type, amt: e.amount }))).toEqual([
        { acc: 'A-1', type: LEDGER_ENTRY_TYPES.DEBIT, amt: 12000 },
        { acc: 'A-2', type: LEDGER_ENTRY_TYPES.INTERNAL_CREDIT, amt: 12000 },
      ]);

      // Fault injection: failing receiver lookup rolls back sender debit atomically
      await expect(
        ledgerService.applyInternalTransferApproval({
          sessionId: 'S-1',
          seq: 4,
          senderAccountId: 'A-1',
          receiverAccountId: 'A-DOES-NOT-EXIST',
          amount: 5000,
        })
      ).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });

      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(38000);
    });

    it('handles self-transfer INTERNAL approval cleanly without ledger unique-key collision', async () => {
      const result = await ledgerService.applyInternalTransferApproval({
        sessionId: 'S-1',
        seq: 2,
        senderAccountId: 'A-1',
        receiverAccountId: 'A-1',
        amount: 10000,
      });

      expect(result).toEqual({ senderBalanceAfter: 50000, receiverBalanceAfter: 50000 });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
      const entries = await repos.ledger.findBySessionAndEventSeq('S-1', 2);
      expect(entries.map((e) => e.entry_type).sort()).toEqual([
        LEDGER_ENTRY_TYPES.DEBIT,
        LEDGER_ENTRY_TYPES.INTERNAL_CREDIT,
      ]);
    });

    it('reserves funds on HOLD without crediting INTERNAL receiver, then supports release and capture', async () => {
      const internalEvt = makeTransferEvent({
        seq: 2,
        rail: 'INTERNAL',
        amount: 15000,
        counterparty: {
          account_id: 'A-2',
          bank: 'Byte City Bank',
          name: 'Customer Two',
          first_seen: null,
        },
      });

      const reserved = await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: internalEvt,
        dhakaHourKey: '2026-12-10T22',
      });

      expect(reserved.balanceAfter).toBe(35000);
      expect(reserved.reservedBalanceAfter).toBe(15000);
      expect(reserved.hold.status).toBe(HOLD_STATUS.OPEN);
      expect(reserved.hold.receiver_account_id).toBe('A-2');
      expect(reserved.hold.counterparty_account_id).toBe('A-2');
      expect(reserved.hold.dhaka_hour_key).toBe('2026-12-10T22');
      // Receiver MUST NOT be credited while HOLD is OPEN
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(20000);

      // Capture on LEGIT: sender available balance unchanged, reserved drops to 0, receiver credited!
      const captured = await ledgerService.capture({
        sessionId: 'S-1',
        verdictSeq: 3,
        hold: reserved.hold,
      });

      expect(captured).toEqual({ senderBalanceAfter: 35000, receiverBalanceAfter: 35000 });
      const senderState = await ledgerService.getAccountState('S-1', 'A-1');
      expect(senderState.balance).toBe(35000);
      expect(senderState.reserved_balance).toBe(0);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(35000);

      // Second hold on INTERNAL transfer -> freeze sender -> release on FRAUD still works!
      const internalEvt2 = makeTransferEvent({
        seq: 4,
        rail: 'INTERNAL',
        amount: 10000,
        counterparty: {
          account_id: 'A-2',
          bank: 'Byte City Bank',
          name: 'Customer Two',
          first_seen: null,
        },
      });
      const reserved2 = await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 4,
        event: internalEvt2,
        dhakaHourKey: '2026-12-10T22',
      });
      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 5, accountId: 'A-1' });

      const released = await ledgerService.release({
        sessionId: 'S-1',
        verdictSeq: 6,
        hold: reserved2.hold,
      });

      expect(released).toEqual({ balanceAfter: 35000, reservedBalanceAfter: 0 });
      // Receiver was NOT credited on release
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(35000);
      expect(await ledgerService.isAccountFrozen('S-1', 'A-1')).toBe(true);
    });

    it('sets receiver_account_id to null on non-INTERNAL transfer holds and captures without receiver credit', async () => {
      const npsbEvt = makeTransferEvent({ seq: 2, rail: 'NPSB', amount: 8000 });
      const reserved = await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: npsbEvt,
        dhakaHourKey: '2026-12-10T22',
      });

      expect(reserved.hold.receiver_account_id).toBeNull();
      expect(reserved.hold.counterparty_account_id).toBe('X-900');

      const captured = await ledgerService.capture({
        sessionId: 'S-1',
        verdictSeq: 3,
        hold: reserved.hold,
      });
      expect(captured).toEqual({ senderBalanceAfter: 42000, receiverBalanceAfter: null });
    });

    it('rolls back reserve atomically if ledger entry insertion fails', async () => {
      mongo.injectFailure('ledger_entries', 'insertOne', () => {
        throw new Error('Simulated ledger write crash');
      });

      await expect(
        ledgerService.reserve({
          sessionId: 'S-1',
          seq: 2,
          event: makeTransferEvent({ seq: 2, amount: 5000 }),
          dhakaHourKey: '2026-12-10T22',
        })
      ).rejects.toThrow('Simulated ledger write crash');

      mongo.clearFailures();

      const account = await ledgerService.getAccountState('S-1', 'A-1');
      expect(account.balance).toBe(50000);
      expect(account.reserved_balance).toBe(0);
      expect(await repos.holds.findBySessionAndEventSeq('S-1', 2)).toBeNull();
    });

    it('preserves original frozen_at_seq if freezeAccount is called on an already-frozen account', async () => {
      const first = await ledgerService.freezeAccount({
        sessionId: 'S-1',
        seq: 2,
        accountId: 'A-1',
      });
      expect(first.account.frozen).toBe(true);
      expect(first.account.frozen_at_seq).toBe(2);
      expect(first.action).toEqual({ type: 'FREEZE', account_id: 'A-1' });

      const second = await ledgerService.freezeAccount({
        sessionId: 'S-1',
        seq: 9,
        accountId: 'A-1',
      });
      expect(second.account.frozen_at_seq).toBe(2);
    });

    it('NEVER opens nested MongoDB transactions when mongoSession is passed in', async () => {
      const withTxSpy = vi.spyOn(repos.transactionManager, 'withTransaction');

      await repos.transactionManager.withTransaction(async (outerSession) => {
        await ledgerService.credit({
          sessionId: 'S-1',
          seq: 2,
          accountId: 'A-1',
          amount: 1000,
          mongoSession: outerSession,
        });
        await ledgerService.debit({
          sessionId: 'S-1',
          seq: 3,
          accountId: 'A-1',
          amount: 500,
          mongoSession: outerSession,
        });
        const { hold } = await ledgerService.reserve({
          sessionId: 'S-1',
          seq: 4,
          event: makeTransferEvent({ seq: 4, amount: 1000 }),
          dhakaHourKey: '2026-12-10T22',
          mongoSession: outerSession,
        });
        await ledgerService.release({
          sessionId: 'S-1',
          verdictSeq: 5,
          hold,
          mongoSession: outerSession,
        });
      });

      // Only the single outer transaction was opened — zero nested calls!
      expect(withTxSpy).toHaveBeenCalledTimes(1);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50500);
    });
  });

  describe('DecisionPipeline exact §10.2 ordering and boundaries', () => {
    it('returns standard 200 ACK for non-money security events and SESSION_END', async () => {
      const pipeline = createDecisionPipeline({ ledgerService, analystService });

      for (const type of [
        'LOGIN',
        'SIM_SWAP',
        'DEVICE_CHANGE',
        'PASSWORD_RESET',
        'BENEFICIARY_ADD',
        'SESSION_END',
      ]) {
        const res = await pipeline.processEvent(
          { session_id: 'S-1', seq: 2, type, ts: '2026-12-10T22:10:00+06:00' },
          { sessionId: 'S-1', seq: 2, sessionsRepo: repos.sessions }
        );
        expect(res).toEqual({
          statusCode: 200,
          body: {
            decision: 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
          },
        });
      }
    });

    it('handles RULES_UPDATE placeholder (501), compilation failure (422), and success (200 + metadata update)', async () => {
      const rulesPayload = {
        version: 'R-2',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [{ id: 'R-1', priority: 10, enabled: true, text: 'mock rule' }],
      };
      const rulesEvent = {
        session_id: 'S-1',
        seq: 2,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T22:10:00+06:00',
        rules: rulesPayload,
      };

      // 1. No adapter -> 501 placeholder
      const noAdapterPipeline = createDecisionPipeline({ ledgerService, analystService });
      const res501 = await noAdapterPipeline.processEvent(rulesEvent, {
        sessionId: 'S-1',
        seq: 2,
        sessionsRepo: repos.sessions,
      });
      expect(res501.statusCode).toBe(501);
      expect(res501.body.placeholder).toBe(true);
      expect(res501.body.error).toBe('NOT_IMPLEMENTED');

      // 2. Failing compilation -> 422 COMPILATION_FAILED, previous ruleset metadata preserved
      const failAdapter = { activateRuleset: vi.fn().mockResolvedValue({ ok: false }) };
      const failPipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: failAdapter,
      });
      const res422 = await failPipeline.processEvent(rulesEvent, {
        sessionId: 'S-1',
        seq: 2,
        sessionsRepo: repos.sessions,
      });
      expect(res422).toEqual({ statusCode: 422, body: { error: 'COMPILATION_FAILED' } });
      expect((await repos.sessions.findBySessionId('S-1')).ruleset_metadata.version).toBe('R-1');

      // 3. Successful compilation -> 200 ACK + updates session ruleset_metadata
      const okAdapter = { activateRuleset: vi.fn().mockResolvedValue({ ok: true }) };
      const okPipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: okAdapter,
      });
      const res200 = await okPipeline.processEvent(rulesEvent, {
        sessionId: 'S-1',
        seq: 3,
        sessionsRepo: repos.sessions,
      });
      expect(res200.statusCode).toBe(200);
      expect(res200.body.decision).toBe('ACK');
      const updatedSession = await repos.sessions.findBySessionId('S-1');
      expect(updatedSession.ruleset_metadata.version).toBe('R-2');
      expect(updatedSession.ruleset_metadata.updated_at_seq).toBe(3);
      expect(updatedSession.ruleset_metadata.compiled).toBe(true);
    });

    it('Step 1: credits SALARY_CREDIT and REMITTANCE_IN even on frozen accounts without calling Rule Engine', async () => {
      const evaluateSpy = vi.fn();
      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: { evaluate: evaluateSpy },
      });

      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 2, accountId: 'A-1' });

      const salaryRes = await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 3,
          type: 'SALARY_CREDIT',
          ts: '2026-12-10T22:15:00+06:00',
          customer: makeCustomer('C-1'),
          account_id: 'A-1',
          amount: 25000,
          source: 'Employer',
        },
        { sessionId: 'S-1', seq: 3, sessionsRepo: repos.sessions }
      );

      expect(salaryRes.statusCode).toBe(200);
      expect(salaryRes.body).toMatchObject({
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: 75000,
      });
      expect(typeof salaryRes.body.explanation).toBe('string');

      const remitRes = await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 4,
          type: 'REMITTANCE_IN',
          ts: '2026-12-10T22:20:00+06:00',
          customer: makeCustomer('C-1'),
          account_id: 'A-1',
          amount: 5000,
          source_country: 'UAE',
        },
        { sessionId: 'S-1', seq: 4, sessionsRepo: repos.sessions }
      );

      expect(remitRes.statusCode).toBe(200);
      expect(remitRes.body.balance_after).toBe(80000);
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('Step 2 takes precedence over Step 3 (frozen + insufficient funds -> ACCOUNT_FROZEN) and skips Rule Engine', async () => {
      const evaluateSpy = vi.fn();
      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: { evaluate: evaluateSpy },
      });

      await ledgerService.freezeAccount({ sessionId: 'S-1', seq: 2, accountId: 'A-1' });

      const res = await pipeline.processEvent(
        makeTransferEvent({ seq: 3, amount: 999999 }),
        { sessionId: 'S-1', seq: 3, sessionsRepo: repos.sessions }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_FROZEN'],
        matched_rules: [],
        actions: [],
        balance_after: 50000,
      });
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('Step 3 declines INSUFFICIENT_FUNDS without mutating balance or calling Rule Engine', async () => {
      const evaluateSpy = vi.fn();
      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: { evaluate: evaluateSpy },
      });

      const res = await pipeline.processEvent(
        makeTransferEvent({ seq: 2, amount: 50001 }),
        { sessionId: 'S-1', seq: 2, sessionsRepo: repos.sessions }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({
        decision: 'DECLINE',
        reason_codes: ['INSUFFICIENT_FUNDS'],
        matched_rules: [],
        actions: [],
        balance_after: 50000,
      });
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('Step 4 returns 501 placeholder when Rule Engine adapter is not injected', async () => {
      const pipeline = createDecisionPipeline({ ledgerService, analystService });

      const res = await pipeline.processEvent(makeTransferEvent({ seq: 2, amount: 1000 }), {
        sessionId: 'S-1',
        seq: 2,
        sessionsRepo: repos.sessions,
      });

      expect(res.statusCode).toBe(501);
      expect(res.body.placeholder).toBe(true);
      expect(res.body.error).toBe('NOT_IMPLEMENTED');
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
    });

    it('Step 5 overrides HOLD to APPROVE with HOLD_CAPACITY_EXCEEDED while preserving matched_rules and settling INTERNAL transfer immediately', async () => {
      const mockRuleEngine = {
        evaluate: vi.fn().mockResolvedValue({
          decision: 'HOLD',
          reason_codes: ['SOCIAL_ENGINEERING_SCAM'],
          matched_rules: ['R-SCAM-01', 'R-SCAM-02'],
          freeze: false,
          facts: { 'counterparty.is_new': true },
          explanation: 'Held by R-SCAM-01, R-SCAM-02.',
        }),
      };

      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: mockRuleEngine,
      });

      const session = await repos.sessions.findBySessionId('S-1'); // hold_capacity_per_hour = 2

      // Hold 1 (slot 1/2) -> stays HOLD
      const h1 = await pipeline.processEvent(makeTransferEvent({ seq: 2, amount: 5000 }), {
        sessionId: 'S-1',
        seq: 2,
        session,
        sessionsRepo: repos.sessions,
      });
      expect(h1.body.decision).toBe('HOLD');
      expect(h1.body.balance_after).toBe(45000);

      // Hold 2 (slot 2/2) -> stays HOLD
      const h2 = await pipeline.processEvent(makeTransferEvent({ seq: 3, amount: 5000 }), {
        sessionId: 'S-1',
        seq: 3,
        session,
        sessionsRepo: repos.sessions,
      });
      expect(h2.body.decision).toBe('HOLD');
      expect(h2.body.balance_after).toBe(40000);

      // Hold 3 (capacity exhausted!) on INTERNAL transfer -> overridden to APPROVE ["HOLD_CAPACITY_EXCEEDED"]
      // matched_rules preserved, NO hold created, receiver A-2 credited immediately!
      const h3 = await pipeline.processEvent(
        makeTransferEvent({
          seq: 4,
          rail: 'INTERNAL',
          amount: 7000,
          counterparty: {
            account_id: 'A-2',
            bank: 'Byte City Bank',
            name: 'Customer Two',
            first_seen: null,
          },
        }),
        {
          sessionId: 'S-1',
          seq: 4,
          session,
          sessionsRepo: repos.sessions,
        }
      );

      expect(h3.statusCode).toBe(200);
      expect(h3.body).toMatchObject({
        decision: 'APPROVE',
        reason_codes: ['HOLD_CAPACITY_EXCEEDED'],
        matched_rules: ['R-SCAM-01', 'R-SCAM-02'],
        actions: [],
        balance_after: 33000,
        facts: { 'counterparty.is_new': true },
      });
      expect(await repos.holds.findBySessionAndEventSeq('S-1', 4)).toBeNull();
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(27000);
      expect(await analystService.getHourCapacityUsage('S-1', '2026-12-10T22')).toBe(2);
    });

    it('Step 6 freezes account ONLY when final decision is DECLINE and freeze === true', async () => {
      const mockRuleEngine = {
        evaluate: vi
          .fn()
          // Event 1: APPROVE with freeze=true (defensive check: MUST NOT freeze)
          .mockResolvedValueOnce({
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            freeze: true,
            facts: {},
            explanation: 'Approved',
          })
          // Event 2: DECLINE with freeze=true -> MUST freeze and emit action
          .mockResolvedValueOnce({
            decision: 'DECLINE',
            reason_codes: ['ACCOUNT_TAKEOVER'],
            matched_rules: ['R-ATO-01'],
            freeze: true,
            facts: { 'f.mins_since_sim_swap': 10 },
            explanation: 'Declined and frozen by R-ATO-01',
          }),
      };

      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: mockRuleEngine,
      });

      const session = await repos.sessions.findBySessionId('S-1');

      const approveRes = await pipeline.processEvent(makeTransferEvent({ seq: 2, amount: 1000 }), {
        sessionId: 'S-1',
        seq: 2,
        session,
        sessionsRepo: repos.sessions,
      });
      expect(approveRes.body.decision).toBe('APPROVE');
      expect(approveRes.body.actions).toEqual([]);
      expect(await ledgerService.isAccountFrozen('S-1', 'A-1')).toBe(false);

      const declineRes = await pipeline.processEvent(makeTransferEvent({ seq: 3, amount: 1000 }), {
        sessionId: 'S-1',
        seq: 3,
        session,
        sessionsRepo: repos.sessions,
      });
      expect(declineRes.body).toMatchObject({
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_TAKEOVER'],
        matched_rules: ['R-ATO-01'],
        actions: [{ type: 'FREEZE', account_id: 'A-1' }],
        balance_after: 49000,
      });
      expect(await ledgerService.isAccountFrozen('S-1', 'A-1')).toBe(true);

      // Next money-out event is declined at Step 2 without calling rule engine again
      const afterFreezeRes = await pipeline.processEvent(
        makeTransferEvent({ seq: 4, amount: 100 }),
        {
          sessionId: 'S-1',
          seq: 4,
          session,
          sessionsRepo: repos.sessions,
        }
      );
      expect(afterFreezeRes.body).toMatchObject({
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_FROZEN'],
        matched_rules: [],
        actions: [],
        balance_after: 49000,
      });
      expect(mockRuleEngine.evaluate).toHaveBeenCalledTimes(2);
    });

    it('passes confirmedFraudPayee=true to Rule Engine after ANALYST_VERDICT FRAUD on a TRANSFER', async () => {
      const evaluateSpy = vi.fn().mockResolvedValue({
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        freeze: false,
        facts: {},
        explanation: 'Approved',
      });

      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: { evaluate: evaluateSpy },
      });

      const session = await repos.sessions.findBySessionId('S-1');

      // Transfer 1 at seq 2 (stored as PROCESSED event)
      const t1 = makeTransferEvent({ seq: 2, amount: 5000 });
      await repos.events.insert({
        session_id: 'S-1',
        seq: 2,
        type: t1.type,
        ts: t1.ts,
        ts_date: toNightWatchDate(t1.ts),
        received_at: t1.received_at,
        status: EVENT_STATUS.PROCESSED,
        payload_hash: 'hash-2',
        payload: t1,
      });
      await pipeline.processEvent(t1, { sessionId: 'S-1', seq: 2, session, sessionsRepo: repos.sessions });
      expect(evaluateSpy.mock.calls[0][0].confirmedFraudPayee).toBe(false);

      // ANALYST_VERDICT FRAUD at seq 3 referencing seq 2
      const verdictRes = await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 3,
          type: 'ANALYST_VERDICT',
          ts: '2026-12-10T22:20:00+06:00',
          ref_seq: 2,
          verdict: 'FRAUD',
        },
        { sessionId: 'S-1', seq: 3, session, sessionsRepo: repos.sessions }
      );
      expect(verdictRes.statusCode).toBe(200);
      expect(verdictRes.body.decision).toBe('ACK');

      // Transfer 2 at seq 4 to same payee X-900 -> confirmedFraudPayee is now TRUE!
      await pipeline.processEvent(makeTransferEvent({ seq: 4, amount: 3000 }), {
        sessionId: 'S-1',
        seq: 4,
        session,
        sessionsRepo: repos.sessions,
      });
      expect(evaluateSpy.mock.calls[1][0].confirmedFraudPayee).toBe(true);
    });

    it('enforces Step 3 INSUFFICIENT_FUNDS against available balance reduced by OPEN hold, then succeeds after FRAUD release', async () => {
      const mockRuleEngine = {
        evaluate: vi
          .fn()
          .mockResolvedValueOnce({
            decision: 'HOLD',
            reason_codes: ['MULE_ACTIVITY'],
            matched_rules: ['R-MULE-01'],
            freeze: false,
            facts: {},
            explanation: 'Held by R-MULE-01',
          })
          .mockResolvedValueOnce({
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            freeze: false,
            facts: {},
            explanation: 'Approved after release',
          }),
      };

      const pipeline = createDecisionPipeline({
        ledgerService,
        analystService,
        ruleEngineAdapter: mockRuleEngine,
      });

      // Omit context.session intentionally to verify fallback loading via context.sessionsRepo
      const holdTransfer = makeTransferEvent({ seq: 2, amount: 40000 });
      await repos.events.insert({
        session_id: 'S-1',
        seq: 2,
        type: holdTransfer.type,
        ts: holdTransfer.ts,
        ts_date: toNightWatchDate(holdTransfer.ts),
        received_at: holdTransfer.received_at,
        status: EVENT_STATUS.PROCESSED,
        payload_hash: 'hash-hold-2',
        payload: holdTransfer,
      });
      const rHold = await pipeline.processEvent(holdTransfer, {
        sessionId: 'S-1',
        seq: 2,
        sessionsRepo: repos.sessions,
      });
      expect(rHold.body.decision).toBe('HOLD');
      expect(rHold.body.balance_after).toBe(10000);

      // Next money-out of 15000 fails at Step 3 because available balance is 10000
      const rInsuff = await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 3,
          type: 'BILL_PAY',
          ts: '2026-12-10T22:20:00+06:00',
          customer: makeCustomer('C-1'),
          account_id: 'A-1',
          amount: 15000,
          biller_category: 'ELECTRICITY',
        },
        { sessionId: 'S-1', seq: 3, sessionsRepo: repos.sessions }
      );
      expect(rInsuff.body).toMatchObject({
        decision: 'DECLINE',
        reason_codes: ['INSUFFICIENT_FUNDS'],
        matched_rules: [],
        actions: [],
        balance_after: 10000,
      });

      // Release hold via ANALYST_VERDICT FRAUD -> available balance returns to 50000
      await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 4,
          type: 'ANALYST_VERDICT',
          ts: '2026-12-10T22:25:00+06:00',
          ref_seq: 2,
          verdict: 'FRAUD',
        },
        { sessionId: 'S-1', seq: 4, sessionsRepo: repos.sessions }
      );

      // Now 15000 MFS_CASHOUT succeeds!
      const rCashout = await pipeline.processEvent(
        {
          session_id: 'S-1',
          seq: 5,
          type: 'MFS_CASHOUT',
          ts: '2026-12-10T22:30:00+06:00',
          customer: makeCustomer('C-1'),
          account_id: 'A-1',
          amount: 15000,
          agent_id: 'AG-1',
          geo: 'Dhaka',
        },
        { sessionId: 'S-1', seq: 5, sessionsRepo: repos.sessions }
      );
      expect(rCashout.body).toMatchObject({
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        balance_after: 35000,
      });
    });
  });
});
