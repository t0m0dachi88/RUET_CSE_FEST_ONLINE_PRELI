import { describe, it, expect } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  buildSessionStart,
  buildLogin,
  buildTransfer,
  buildInternalTransfer,
  buildCardTxn,
  buildAnalystVerdict,
  createConfigurableRuleEngineAdapter,
} from '../fixtures/backendFixtures.js';
import {
  createRepositories,
  EVENT_STATUS,
  HOLD_STATUS,
  SESSION_STATUS,
} from '../../src/repositories/index.js';
import { createLedgerService, createDecisionPipeline } from '../../src/modules/ledger/index.js';
import { createAnalystService } from '../../src/modules/analysts/index.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Night Watch Backend Specification — Analyst Verdicts, Hold Capacity & Fraud Payees (§10.2, §10.3, §10.4)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  async function setupAnalystHarness({
    sessionId = 'S-ANALYST-01',
    holdCapacityPerHour = 2,
    accounts = [
      { account_id: 'A-101', customer_id: 'C-101', balance: 200000 },
      { account_id: 'A-202', customer_id: 'C-202', balance: 50000 },
    ],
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

    await repos.sessions.create({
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

    async function runEvent(event) {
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
      ledgerService,
      analystService,
      ruleEngineAdapter,
      decisionPipeline,
      runEvent,
    };
  }

  // =========================================================================
  // 1. VALID FRAUD & LEGIT VERDICTS (§10.4)
  // =========================================================================
  describe('1. Valid FRAUD and LEGIT Verdicts on Open HOLDs', () => {
    it('processes a valid FRAUD verdict: releases open hold, restores balance, confirms payee, and returns ACK', async () => {
      const { sessionId, repos, ledgerService, analystService, runEvent } =
        await setupAnalystHarness({
          ruleEngineOptions: {
            bySeq: {
              2: {
                decision: 'HOLD',
                reason_codes: ['ACCOUNT_TAKEOVER'],
                matched_rules: ['R-ATO-01'],
                freeze: false,
              },
            },
          },
        });

      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          amount: 30000,
          counterparty: {
            account_id: 'X-FRAUD-01',
            bank: 'Eastern Bank',
            name: 'Suspicious Trader',
            first_seen: null,
          },
        })
      );

      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(170000);

      const res = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'FRAUD' })
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
      });

      const acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(200000);
      expect(acc.reserved_balance).toBe(0);

      const hold = await repos.holds.findBySessionAndEventSeq(sessionId, 2);
      expect(hold.status).toBe(HOLD_STATUS.RELEASED);
      expect(hold.verdict).toBe('FRAUD');
      expect(hold.resolved_by_seq).toBe(3);

      expect(await analystService.isConfirmedFraudPayee(sessionId, 'X-FRAUD-01')).toBe(true);
    });

    it('processes a valid LEGIT verdict: captures open hold, does NOT confirm payee, and returns ACK', async () => {
      const { sessionId, repos, ledgerService, analystService, runEvent } =
        await setupAnalystHarness({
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

      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 2,
          account_id: 'A-101',
          amount: 25000,
          counterparty: {
            account_id: 'X-LEGIT-01',
            bank: 'City Bank',
            name: 'Trusted Vendor',
            first_seen: null,
          },
        })
      );

      const res = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'LEGIT' })
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
      });

      const acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(175000);
      expect(acc.reserved_balance).toBe(0);

      const hold = await repos.holds.findBySessionAndEventSeq(sessionId, 2);
      expect(hold.status).toBe(HOLD_STATUS.CAPTURED);
      expect(hold.verdict).toBe('LEGIT');

      expect(await analystService.isConfirmedFraudPayee(sessionId, 'X-LEGIT-01')).toBe(false);
    });
  });

  // =========================================================================
  // 2. NON-HOLD, REPEATED, AND NON-EXISTENT/UNPROCESSED VERDICTS (§10.4)
  // =========================================================================
  describe('2. Non-HOLD, Repeated, and Non-Existent/Unprocessed ref_seq Verdicts', () => {
    it('has NO money effect when verdict targets a non-HOLD event (APPROVE, DECLINE, or LOGIN)', async () => {
      const { sessionId, ledgerService, runEvent } = await setupAnalystHarness({
        ruleEngineOptions: {
          bySeq: {
            3: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], freeze: false },
            4: {
              decision: 'DECLINE',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-DEC'],
              freeze: false,
            },
          },
        },
      });

      await runEvent(buildLogin({ session_id: sessionId, seq: 2 }));
      await runEvent(
        buildTransfer({ session_id: sessionId, seq: 3, account_id: 'A-101', amount: 15000 })
      );
      await runEvent(
        buildTransfer({ session_id: sessionId, seq: 4, account_id: 'A-101', amount: 20000 })
      );
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(185000);

      // Verdict on LOGIN (non-money)
      const vLogin = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 5, ref_seq: 2, verdict: 'FRAUD' })
      );
      // Verdict on APPROVE transfer
      const vApprove = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 6, ref_seq: 3, verdict: 'FRAUD' })
      );
      // Verdict on DECLINE transfer
      const vDecline = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 7, ref_seq: 4, verdict: 'LEGIT' })
      );

      expect([vLogin.body.decision, vApprove.body.decision, vDecline.body.decision]).toEqual([
        'ACK',
        'ACK',
        'ACK',
      ]);
      // Balance must remain 185,000 (zero money effect)
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(185000);
    });

    it('is idempotent on repeated verdicts — never double-releases on repeated FRAUD or double-credits on repeated LEGIT', async () => {
      const { sessionId, ledgerService, runEvent } = await setupAnalystHarness({
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-H1'],
              freeze: false,
            },
            5: {
              decision: 'HOLD',
              reason_codes: ['MULE_ACTIVITY'],
              matched_rules: ['R-H2'],
              freeze: false,
            },
          },
        },
      });

      // Part A: Repeated FRAUD on external HOLD (200,000 -> reserve 40,000 -> release ONCE -> 200,000, NOT 240,000)
      await runEvent(
        buildTransfer({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 40000 })
      );
      await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'FRAUD' })
      );
      await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 4, ref_seq: 2, verdict: 'FRAUD' })
      );

      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(200000);
      expect((await ledgerService.getAccountState(sessionId, 'A-101')).reserved_balance).toBe(0);

      // Part B: Repeated LEGIT on INTERNAL HOLD (receiver A-202 credited ONCE: 50,000 -> 80,000, NOT 110,000)
      await runEvent(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 5,
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 30000,
        })
      );
      await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 6, ref_seq: 5, verdict: 'LEGIT' })
      );
      await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 7, ref_seq: 5, verdict: 'LEGIT' })
      );

      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(170000);
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-202')).toBe(80000);
    });

    it('treats verdicts on non-existent, future, or unprocessed (PENDING) ref_seq as safe no-ops', async () => {
      const { sessionId, repos, ledgerService, analystService, runEvent } =
        await setupAnalystHarness();

      // Insert an unprocessed PENDING transfer at seq 50 to simulate an unprocessed/future event
      const pendingTransfer = buildTransfer({
        session_id: sessionId,
        seq: 50,
        account_id: 'A-101',
        amount: 10000,
        counterparty: {
          account_id: 'X-PENDING-99',
          bank: 'Bank',
          name: 'Pending Payee',
          first_seen: null,
        },
      });
      await repos.events.insert({
        session_id: sessionId,
        seq: 50,
        type: pendingTransfer.type,
        ts: pendingTransfer.ts,
        ts_date: new Date(pendingTransfer.ts),
        received_at: pendingTransfer.received_at,
        status: EVENT_STATUS.PENDING,
        payload_hash: 'hash-pending-50',
        payload: pendingTransfer,
      });

      // Verdict referencing non-existent / skipped seq 99
      const rMissing = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 2, ref_seq: 99, verdict: 'FRAUD' })
      );
      expect(rMissing.statusCode).toBe(200);
      expect(rMissing.body.decision).toBe('ACK');

      // Direct service check for non-existent ref_seq
      const missingOutcome = await analystService.resolveVerdict({
        sessionId,
        seq: 3,
        refSeq: 999,
        verdict: 'LEGIT',
      });
      expect(missingOutcome.holdResolved).toBe(false);
      expect(missingOutcome.fraudPayeeConfirmed).toBe(false);

      // Verdict referencing unprocessed PENDING seq 50 -> must have no money effect & not confirm unprocessed payee
      const pendingOutcome = await analystService.resolveVerdict({
        sessionId,
        seq: 4,
        refSeq: 50,
        verdict: 'FRAUD',
      });
      expect(pendingOutcome.holdResolved).toBe(false);
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(200000);
    });
  });

  // =========================================================================
  // 3. FRAUDULENT PAYEE CONFIRMATION REGARDLESS OF ORIGINAL DECISION (§10.4)
  // =========================================================================
  describe('3. Confirmed Fraud Payee Tracking (§10.4)', () => {
    it('confirms TRANSFER payee as fraudulent on FRAUD verdict regardless of original APPROVE, HOLD, or DECLINE decision', async () => {
      const { sessionId, analystService, ruleEngineAdapter, runEvent } = await setupAnalystHarness({
        ruleEngineOptions: {
          bySeq: {
            2: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], freeze: false },
            3: {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-H'],
              freeze: false,
            },
            4: {
              decision: 'DECLINE',
              reason_codes: ['MULE_ACTIVITY'],
              matched_rules: ['R-D'],
              freeze: false,
            },
          },
        },
      });

      // Three transfers with three different original decisions
      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 2,
          amount: 5000,
          counterparty: { account_id: 'X-PAYEE-APP', bank: 'B1', name: 'P1', first_seen: null },
        })
      );
      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 3,
          amount: 5000,
          counterparty: { account_id: 'X-PAYEE-HOLD', bank: 'B2', name: 'P2', first_seen: null },
        })
      );
      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 4,
          amount: 5000,
          counterparty: { account_id: 'X-PAYEE-DEC', bank: 'B3', name: 'P3', first_seen: null },
        })
      );

      // Issue FRAUD verdict for each
      await runEvent(buildAnalystVerdict({ session_id: sessionId, seq: 5, ref_seq: 2, verdict: 'FRAUD' }));
      await runEvent(buildAnalystVerdict({ session_id: sessionId, seq: 6, ref_seq: 3, verdict: 'FRAUD' }));
      await runEvent(buildAnalystVerdict({ session_id: sessionId, seq: 7, ref_seq: 4, verdict: 'FRAUD' }));

      expect(await analystService.isConfirmedFraudPayee(sessionId, 'X-PAYEE-APP')).toBe(true);
      expect(await analystService.isConfirmedFraudPayee(sessionId, 'X-PAYEE-HOLD')).toBe(true);
      expect(await analystService.isConfirmedFraudPayee(sessionId, 'X-PAYEE-DEC')).toBe(true);

      // Verify subsequent TRANSFER to X-PAYEE-APP passes confirmedFraudPayee: true to Rule Engine
      ruleEngineAdapter.resetLogs();
      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 8,
          amount: 1000,
          counterparty: { account_id: 'X-PAYEE-APP', bank: 'B1', name: 'P1', first_seen: null },
        })
      );
      expect(ruleEngineAdapter.evaluateCalls).toHaveLength(1);
      expect(ruleEngineAdapter.evaluateCalls[0].confirmedFraudPayee).toBe(true);

      // Verify unrelated payee still has confirmedFraudPayee: false
      ruleEngineAdapter.resetLogs();
      await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 9,
          amount: 1000,
          counterparty: { account_id: 'X-CLEAN-99', bank: 'B4', name: 'Clean', first_seen: null },
        })
      );
      expect(ruleEngineAdapter.evaluateCalls[0].confirmedFraudPayee).toBe(false);
    });

    it('does not crash or register bogus fraud payees when FRAUD verdict targets a non-TRANSFER hold (CARD_TXN)', async () => {
      const { sessionId, repos, ledgerService, runEvent } = await setupAnalystHarness({
        ruleEngineOptions: {
          bySeq: {
            2: {
              decision: 'HOLD',
              reason_codes: ['CARD_TESTING'],
              matched_rules: ['R-CARD-01'],
              freeze: false,
            },
          },
        },
      });

      await runEvent(
        buildCardTxn({ session_id: sessionId, seq: 2, account_id: 'A-101', amount: 4000 })
      );
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(196000);

      const res = await runEvent(
        buildAnalystVerdict({ session_id: sessionId, seq: 3, ref_seq: 2, verdict: 'FRAUD' })
      );
      expect(res.body.decision).toBe('ACK');
      expect(await ledgerService.getAvailableBalance(sessionId, 'A-101')).toBe(200000);
      expect(await repos.confirmedFraudPayees.findBySessionId(sessionId)).toEqual([]);
    });
  });

  // =========================================================================
  // 4. HOLD CAPACITY EXHAUSTION, NON-RESTORATION & DHAKA HOUR BOUNDARIES (§10.2 Step 5, §10.3)
  // =========================================================================
  describe('4. Hold Capacity Exhaustion & Dhaka Hourly Boundaries (§10.3)', () => {
    it('overrides HOLD to APPROVE with HOLD_CAPACITY_EXCEEDED, preserves matched_rules, debits amount, and does NOT consume capacity on override', async () => {
      const { sessionId, repos, ledgerService, analystService, runEvent } =
        await setupAnalystHarness({
          holdCapacityPerHour: 2,
          ruleEngineOptions: {
            defaultOutcome: {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY'],
              matched_rules: ['R-ATO-10', 'R-MULE-20'],
              freeze: false,
              facts: { amount: 10000 },
              explanation: 'Matched hold rules',
            },
          },
        });

      const hourTs = '2026-12-10T22:15:00+06:00';

      // Hold #1 -> allowed (1/2)
      const r1 = await runEvent(
        buildTransfer({ session_id: sessionId, seq: 2, ts: hourTs, amount: 10000 })
      );
      expect(r1.body.decision).toBe('HOLD');
      expect(r1.body.reason_codes).toEqual(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY']);
      expect(r1.body.matched_rules).toEqual(['R-ATO-10', 'R-MULE-20']);

      // Hold #2 -> allowed (2/2)
      const r2 = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 3,
          ts: '2026-12-10T22:20:00+06:00',
          amount: 10000,
        })
      );
      expect(r2.body.decision).toBe('HOLD');

      // Hold #3 in same Dhaka hour -> OVERRIDDEN at Step 5 to APPROVE with HOLD_CAPACITY_EXCEEDED
      const r3 = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 4,
          ts: '2026-12-10T22:25:00+06:00',
          amount: 10000,
        })
      );
      expect(r3.statusCode).toBe(200);
      expect(r3.body.decision).toBe('APPROVE');
      expect(r3.body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
      expect(r3.body.matched_rules).toEqual(['R-ATO-10', 'R-MULE-20']); // Preserved!
      expect(r3.body.actions).toEqual([]);
      expect(r3.body.balance_after).toBe(170000); // 200k - 10k(hold) - 10k(hold) - 10k(approved debit)

      // Capacity usage must remain 2 (NOT incremented on override) and seq 4 must NOT create a hold record
      expect(await analystService.getHourCapacityUsage(sessionId, '2026-12-10T22')).toBe(2);
      expect(await repos.holds.findBySessionAndEventSeq(sessionId, 4)).toBeNull();

      const acc = await ledgerService.getAccountState(sessionId, 'A-101');
      expect(acc.balance).toBe(170000);
      expect(acc.reserved_balance).toBe(20000); // Only seq 2 and seq 3 are held
    });

    it('NEVER restores hourly capacity when an open hold is resolved by FRAUD or LEGIT (§10.3)', async () => {
      const { sessionId, analystService, runEvent } = await setupAnalystHarness({
        holdCapacityPerHour: 1,
        ruleEngineOptions: {
          defaultOutcome: {
            decision: 'HOLD',
            reason_codes: ['ACCOUNT_TAKEOVER'],
            matched_rules: ['R-CAP-TEST'],
            freeze: false,
          },
        },
      });

      // Seq 2 consumes the sole hold slot in hour 2026-12-10T22
      const rHold = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 2,
          ts: '2026-12-10T22:10:00+06:00',
          amount: 15000,
        })
      );
      expect(rHold.body.decision).toBe('HOLD');
      expect(await analystService.getHourCapacityUsage(sessionId, '2026-12-10T22')).toBe(1);

      // Seq 3 resolves seq 2 with FRAUD (releasing funds)
      await runEvent(
        buildAnalystVerdict({
          session_id: sessionId,
          seq: 3,
          ts: '2026-12-10T22:15:00+06:00',
          ref_seq: 2,
          verdict: 'FRAUD',
        })
      );

      // Capacity MUST STILL be 1/1
      expect(await analystService.getHourCapacityUsage(sessionId, '2026-12-10T22')).toBe(1);

      // Seq 4 in the SAME hour requesting HOLD MUST still be overridden to APPROVE
      const rOverflow = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 4,
          ts: '2026-12-10T22:45:00+06:00',
          amount: 15000,
        })
      );
      expect(rOverflow.body.decision).toBe('APPROVE');
      expect(rOverflow.body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
      expect(rOverflow.body.matched_rules).toEqual(['R-CAP-TEST']);
    });

    it('accurately computes Asia/Dhaka hour buckets across 22:59:59+06:00 -> 23:00:00+06:00 and midnight transitions', async () => {
      const { sessionId, analystService, runEvent } = await setupAnalystHarness({
        holdCapacityPerHour: 1,
        ruleEngineOptions: {
          defaultOutcome: {
            decision: 'HOLD',
            reason_codes: ['ACCOUNT_TAKEOVER'],
            matched_rules: ['R-BOUNDARY'],
            freeze: false,
          },
        },
      });

      // Direct bucket unit assertions
      expect(analystService.getDhakaHourBucket('2026-12-10T22:59:59+06:00')).toBe('2026-12-10T22');
      expect(analystService.getDhakaHourBucket('2026-12-10T23:00:00+06:00')).toBe('2026-12-10T23');
      expect(analystService.getDhakaHourBucket('2026-12-10T23:59:59+06:00')).toBe('2026-12-10T23');
      expect(analystService.getDhakaHourBucket('2026-12-11T00:00:00+06:00')).toBe('2026-12-11T00');

      // Exhaust hour 22 at 22:59:58+06:00 (even if received_at is in hour 23 — ts governs!)
      const rHour22Ok = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 2,
          ts: '2026-12-10T22:59:58+06:00',
          received_at: '2026-12-10T23:00:05+06:00',
          amount: 10000,
        })
      );
      expect(rHour22Ok.body.decision).toBe('HOLD');

      // Second event still at 22:59:59+06:00 -> overflows hour 22
      const rHour22Over = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 3,
          ts: '2026-12-10T22:59:59+06:00',
          received_at: '2026-12-10T23:00:06+06:00',
          amount: 10000,
        })
      );
      expect(rHour22Over.body.decision).toBe('APPROVE');
      expect(rHour22Over.body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);

      // First event at 23:00:00+06:00 -> brand-new Dhaka hour bucket -> HOLD succeeds!
      const rHour23Ok = await runEvent(
        buildTransfer({
          session_id: sessionId,
          seq: 4,
          ts: '2026-12-10T23:00:00+06:00',
          received_at: '2026-12-10T23:00:07+06:00',
          amount: 10000,
        })
      );
      expect(rHour23Ok.body.decision).toBe('HOLD');
      expect(await analystService.getHourCapacityUsage(sessionId, '2026-12-10T22')).toBe(1);
      expect(await analystService.getHourCapacityUsage(sessionId, '2026-12-10T23')).toBe(1);
    });
  });
});
