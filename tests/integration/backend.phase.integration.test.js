import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  buildSessionStart,
  buildSessionEnd,
  buildLogin,
  buildSimSwap,
  buildTransfer,
  buildInternalTransfer,
  buildSalaryCredit,
  buildAnalystVerdict,
  buildRulesUpdate,
  buildRuleset,
  createConfigurableRuleEngineAdapter,
} from '../fixtures/backendFixtures.js';
import {
  createRepositories,
  EVENT_STATUS,
  HOLD_STATUS,
  LEDGER_ENTRY_TYPES,
  SESSION_STATUS,
} from '../../src/repositories/index.js';
import { createCoreServices } from '../../src/services/index.js';
import { createApp } from '../../src/app.js';
import { createLedgerService, createDecisionPipeline } from '../../src/modules/ledger/index.js';
import { createAnalystService } from '../../src/modules/analysts/index.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Night Watch Backend Phase — End-to-End HTTP Integration (Offline In-Memory MongoDB)', () => {
  const silentLogger = createLogger({ level: 'silent' });
  const activeSequencers = [];

  afterEach(async () => {
    while (activeSequencers.length > 0) {
      const seq = activeSequencers.pop();
      await seq.shutdown();
    }
  });

  async function buildIntegratedApp({ ruleEngineOptions = {} } = {}) {
    const mongo = createInMemoryMongo();
    const domainRepos = createRepositories({
      db: mongo.db,
      client: mongo.client,
      logger: silentLogger,
    });

    const ledgerService = createLedgerService({
      accountsRepo: domainRepos.accounts,
      holdsRepo: domainRepos.holds,
      ledgerRepo: domainRepos.ledger,
      transactionManager: domainRepos.transactionManager,
      logger: silentLogger,
    });

    const analystService = createAnalystService({
      holdsRepo: domainRepos.holds,
      analystCapacitiesRepo: domainRepos.analystCapacities,
      confirmedFraudPayeesRepo: domainRepos.confirmedFraudPayees,
      eventsRepo: domainRepos.events,
      ledgerService,
      transactionManager: domainRepos.transactionManager,
      logger: silentLogger,
    });

    const ruleEngineAdapter = createConfigurableRuleEngineAdapter(ruleEngineOptions);

    const decisionPipeline = createDecisionPipeline({
      ledgerService,
      analystService,
      ruleEngineAdapter,
      logger: silentLogger,
    });

    const executionOrder = [];

    const services = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      ruleEngineAdapter,
      processOrderedEvent: async (event, context) => {
        executionOrder.push({ sessionId: event.session_id, seq: event.seq, type: event.type });
        const session =
          context.session ??
          (await context.sessionsRepo.findBySessionId(context.sessionId, {
            session: context.mongoSession,
          }));
        return decisionPipeline.processEvent(event, { ...context, session });
      },
      logger: silentLogger,
    });

    await services.repositories.ensureAllIndexes();
    activeSequencers.push(services.sequencer);

    const app = createApp({
      config: { jsonBodyLimit: '1mb' },
      logger: silentLogger,
      db: mongo.db,
      services,
    });

    return {
      mongo,
      app,
      services,
      ledgerService,
      analystService,
      ruleEngineAdapter,
      executionOrder,
    };
  }

  it('executes a full mini-night end-to-end: SESSION_START -> out-of-order LOGIN/SIM_SWAP -> HOLD -> FRAUD verdict -> DECLINE+FREEZE -> SALARY_CREDIT -> ACCOUNT_FROZEN -> SESSION_END', async () => {
    const sessionId = 'S-INT-MINI-01';

    const { app, services, ruleEngineAdapter, executionOrder } = await buildIntegratedApp({
      ruleEngineOptions: {
        evaluator: async ({ seq, confirmedFraudPayee }) => {
          if (seq === 4) {
            return {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-ATO-HOLD-01'],
              freeze: false,
              facts: { sim_swap_recent: true },
              explanation: 'Suspicious transfer after SIM swap; holding for analyst review',
            };
          }
          if (seq === 6 && confirmedFraudPayee) {
            return {
              decision: 'DECLINE',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-CONFIRMED-FRAUDSTER-FREEZE'],
              freeze: true,
              facts: { 'counterparty.confirmed_fraud': true },
              explanation: 'Transfer to confirmed fraudster declined and account frozen',
            };
          }
          return {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            freeze: false,
            facts: {},
            explanation: 'Default approve',
          };
        },
      },
    });

    // 0. Health check
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });

    // 1. SESSION_START (seq 1)
    const startRes = await request(app)
      .post('/decide')
      .send(
        buildSessionStart({
          session_id: sessionId,
          seq: 1,
          config: {
            hold_capacity_per_hour: 1,
            gap_timeout_ms: 1500,
            accounts: [
              { account_id: 'A-101', customer_id: 'C-101', balance: 80000 },
              { account_id: 'A-202', customer_id: 'C-202', balance: 45000 },
            ],
          },
        })
      );
    expect(startRes.status).toBe(200);
    expect(startRes.body).toEqual({
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    });

    // 2 & 3. Out-of-order security events: deliver seq 3 (SIM_SWAP) BEFORE seq 2 (LOGIN)
    const simSwapPromise = request(app)
      .post('/decide')
      .send(buildSimSwap({ session_id: sessionId, seq: 3 }));
    await new Promise((r) => setTimeout(r, 25));
    const loginPromise = request(app)
      .post('/decide')
      .send(buildLogin({ session_id: sessionId, seq: 2, success: false }));

    const [loginRes, simSwapRes] = await Promise.all([loginPromise, simSwapPromise]);
    expect(loginRes.status).toBe(200);
    expect(simSwapRes.status).toBe(200);
    expect(loginRes.body.decision).toBe('ACK');
    expect(simSwapRes.body.decision).toBe('ACK');
    expect(executionOrder.map((e) => e.seq)).toEqual([2, 3]);

    // 4. TRANSFER -> HOLD (reserves 25,000; balance 80,000 -> 55,000; capacity 1/1)
    const holdTransfer = buildTransfer({
      session_id: sessionId,
      seq: 4,
      ts: '2026-12-10T22:40:00+06:00',
      received_at: '2026-12-10T22:40:01+06:00',
      account_id: 'A-101',
      amount: 25000,
      counterparty: {
        account_id: 'X-CREW-77',
        bank: 'Eastern Bank',
        name: 'Crew Mule',
        first_seen: null,
      },
    });
    const r4 = await request(app).post('/decide').send(holdTransfer);
    expect(r4.status).toBe(200);
    expect(r4.body).toMatchObject({
      decision: 'HOLD',
      reason_codes: ['ACCOUNT_TAKEOVER'],
      matched_rules: ['R-ATO-HOLD-01'],
      actions: [],
      balance_after: 55000,
    });

    let acc101 = await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-101');
    expect(acc101.balance).toBe(55000);
    expect(acc101.reserved_balance).toBe(25000);

    // 5. ANALYST_VERDICT (FRAUD on seq 4) -> releases hold, restores balance to 80,000, confirms X-CREW-77
    const r5 = await request(app)
      .post('/decide')
      .send(
        buildAnalystVerdict({
          session_id: sessionId,
          seq: 5,
          ts: '2026-12-10T22:45:00+06:00',
          ref_seq: 4,
          verdict: 'FRAUD',
        })
      );
    expect(r5.status).toBe(200);
    expect(r5.body).toEqual({
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    });

    acc101 = await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-101');
    expect(acc101.balance).toBe(80000);
    expect(acc101.reserved_balance).toBe(0);
    const hold4 = await services.repositories.holds.findBySessionAndEventSeq(sessionId, 4);
    expect(hold4.status).toBe(HOLD_STATUS.RELEASED);
    expect(
      await services.repositories.confirmedFraudPayees.isConfirmedFraudPayee(sessionId, 'X-CREW-77')
    ).toBe(true);
    const capDoc = await services.repositories.analystCapacities.findBySessionAndHour(
      sessionId,
      '2026-12-10T22'
    );
    expect(capDoc.used_holds).toBe(1); // Capacity NOT restored on hold release!

    // 6. TRANSFER to X-CREW-77 -> Rule Engine sees confirmedFraudPayee === true -> DECLINE + FREEZE
    const freezeTransfer = buildTransfer({
      session_id: sessionId,
      seq: 6,
      ts: '2026-12-10T22:50:00+06:00',
      received_at: '2026-12-10T22:50:01+06:00',
      account_id: 'A-101',
      amount: 30000,
      counterparty: {
        account_id: 'X-CREW-77',
        bank: 'Eastern Bank',
        name: 'Crew Mule',
        first_seen: null,
      },
    });
    const r6 = await request(app).post('/decide').send(freezeTransfer);
    expect(r6.status).toBe(200);
    expect(r6.body).toMatchObject({
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_TAKEOVER'],
      matched_rules: ['R-CONFIRMED-FRAUDSTER-FREEZE'],
      actions: [{ type: 'FREEZE', account_id: 'A-101' }],
      balance_after: 80000,
    });

    acc101 = await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-101');
    expect(acc101.frozen).toBe(true);
    expect(acc101.frozen_at_seq).toBe(6);

    // 7. SALARY_CREDIT into FROZEN account -> APPROVE, balance_after = 100,000, still frozen
    const r7 = await request(app)
      .post('/decide')
      .send(
        buildSalaryCredit({
          session_id: sessionId,
          seq: 7,
          ts: '2026-12-10T22:55:00+06:00',
          account_id: 'A-101',
          amount: 20000,
        })
      );
    expect(r7.status).toBe(200);
    expect(r7.body).toMatchObject({
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: 100000,
    });

    // 8. INTERNAL TRANSFER from FROZEN account -> DECLINE ACCOUNT_FROZEN (Step 2), Rule Engine bypassed
    const evalCountBeforeSeq8 = ruleEngineAdapter.evaluateCalls.length;
    const r8 = await request(app)
      .post('/decide')
      .send(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 8,
          ts: '2026-12-10T22:58:00+06:00',
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 5000,
        })
      );
    expect(r8.status).toBe(200);
    expect(r8.body).toMatchObject({
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_FROZEN'],
      matched_rules: [],
      actions: [],
      balance_after: 100000,
    });
    expect(ruleEngineAdapter.evaluateCalls.length).toBe(evalCountBeforeSeq8);

    // Receiver A-202 untouched
    const acc202 = await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-202');
    expect(acc202.balance).toBe(45000);

    // Duplicate delivery of seq 6 replays exact stored response without re-invoking Rule Engine
    const r6Dup = await request(app).post('/decide').send(freezeTransfer);
    expect(r6Dup.status).toBe(200);
    expect(r6Dup.body).toEqual(r6.body);
    expect(ruleEngineAdapter.evaluateCalls.length).toBe(evalCountBeforeSeq8);

    // Conflicting payload for seq 6 returns 409 PAYLOAD_MISMATCH
    const r6Conflict = await request(app)
      .post('/decide')
      .send({ ...freezeTransfer, amount: 9999 });
    expect(r6Conflict.status).toBe(409);
    expect(r6Conflict.body).toEqual({ error: 'PAYLOAD_MISMATCH' });

    // Invalid event on seq 9 (400 MISSING_FIELD) MUST NOT consume seq 9
    const invalidSeq9 = { session_id: sessionId, seq: 9, type: 'TRANSFER', ts: '2026-12-10T23:05:00+06:00' };
    const rInvalid = await request(app).post('/decide').send(invalidSeq9);
    expect(rInvalid.status).toBe(400);
    expect(rInvalid.body).toEqual({ error: 'MISSING_FIELD' });

    // 9. SESSION_END (seq 9) succeeds and marks session ENDED
    const r9 = await request(app)
      .post('/decide')
      .send(
        buildSessionEnd({
          session_id: sessionId,
          seq: 9,
          ts: '2026-12-10T23:10:00+06:00',
        })
      );
    expect(r9.status).toBe(200);
    expect(r9.body).toEqual({
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    });

    // Verify complete final MongoDB state
    const sessionDoc = await services.repositories.sessions.findBySessionId(sessionId);
    expect(sessionDoc.status).toBe(SESSION_STATUS.ENDED);
    expect(sessionDoc.sequence_state.last_processed_seq).toBe(9);
    expect(sessionDoc.sequence_state.next_seq_to_process).toBe(10);

    const ledgerEntries = await services.repositories.ledger.findBySessionAndAccount(sessionId, 'A-101');
    expect(ledgerEntries.map((e) => e.entry_type)).toEqual([
      LEDGER_ENTRY_TYPES.HOLD_RESERVE,
      LEDGER_ENTRY_TYPES.HOLD_RELEASE,
      LEDGER_ENTRY_TYPES.FREEZE,
      LEDGER_ENTRY_TYPES.CREDIT,
    ]);

    const evt4 = await services.repositories.events.findBySessionAndSeq(sessionId, 4);
    expect(evt4.status).toBe(EVENT_STATUS.PROCESSED);
  });

  it('guarantees strict multi-session isolation with zero leakage of balances, freezes, holds, capacities, or confirmed fraudsters', async () => {
    const { app, services, ruleEngineAdapter } = await buildIntegratedApp({
      ruleEngineOptions: {
        evaluator: async ({ sessionId, seq }) => {
          if (sessionId === 'S-ISO-A' && seq === 2) {
            return {
              decision: 'HOLD',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-HOLD-A'],
              freeze: false,
            };
          }
          if (sessionId === 'S-ISO-A' && seq === 4) {
            return {
              decision: 'DECLINE',
              reason_codes: ['ACCOUNT_TAKEOVER'],
              matched_rules: ['R-FREEZE-A'],
              freeze: true,
            };
          }
          if (sessionId === 'S-ISO-B' && seq === 2) {
            return {
              decision: 'HOLD',
              reason_codes: ['MULE_ACTIVITY'],
              matched_rules: ['R-HOLD-B'],
              freeze: false,
            };
          }
          return {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            freeze: false,
          };
        },
      },
    });

    // Start two concurrent nights using IDENTICAL account_id (A-101), customer_id (C-101), and counterparty (X-SHARED)
    await Promise.all([
      request(app)
        .post('/decide')
        .send(
          buildSessionStart({
            session_id: 'S-ISO-A',
            config: {
              hold_capacity_per_hour: 1,
              accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
            },
          })
        ),
      request(app)
        .post('/decide')
        .send(
          buildSessionStart({
            session_id: 'S-ISO-B',
            config: {
              hold_capacity_per_hour: 1,
              accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
            },
          })
        ),
    ]);

    // In S-ISO-A: HOLD 20k (exhausting 1/1 capacity) -> FRAUD verdict (confirming X-SHARED) -> DECLINE + FREEZE A-101
    await request(app)
      .post('/decide')
      .send(
        buildTransfer({
          session_id: 'S-ISO-A',
          seq: 2,
          ts: '2026-12-10T22:35:00+06:00',
          account_id: 'A-101',
          amount: 20000,
          counterparty: { account_id: 'X-SHARED', bank: 'B', name: 'Shared', first_seen: null },
        })
      );
    await request(app)
      .post('/decide')
      .send(buildAnalystVerdict({ session_id: 'S-ISO-A', seq: 3, ref_seq: 2, verdict: 'FRAUD' }));
    await request(app)
      .post('/decide')
      .send(
        buildTransfer({
          session_id: 'S-ISO-A',
          seq: 4,
          ts: '2026-12-10T22:40:00+06:00',
          account_id: 'A-101',
          amount: 10000,
          counterparty: { account_id: 'X-SHARED', bank: 'B', name: 'Shared', first_seen: null },
        })
      );

    // In S-ISO-B: A-101 must NOT be frozen, X-SHARED must NOT be confirmed fraudster, and hold capacity (1/1) must be fresh!
    const bHoldRes = await request(app)
      .post('/decide')
      .send(
        buildTransfer({
          session_id: 'S-ISO-B',
          seq: 2,
          ts: '2026-12-10T22:42:00+06:00',
          account_id: 'A-101',
          amount: 15000,
          counterparty: { account_id: 'X-SHARED', bank: 'B', name: 'Shared', first_seen: null },
        })
      );

    expect(bHoldRes.status).toBe(200);
    expect(bHoldRes.body.decision).toBe('HOLD');
    expect(bHoldRes.body.balance_after).toBe(85000);

    const evalB = ruleEngineAdapter.evaluateCalls.find(
      (c) => c.sessionId === 'S-ISO-B' && c.seq === 2
    );
    expect(evalB.confirmedFraudPayee).toBe(false);
    expect(evalB.accountBalance).toBe(100000);

    const accA = await services.repositories.accounts.findBySessionAndAccountId('S-ISO-A', 'A-101');
    const accB = await services.repositories.accounts.findBySessionAndAccountId('S-ISO-B', 'A-101');
    expect(accA.frozen).toBe(true);
    expect(accB.frozen).toBe(false);
    expect(accA.balance).toBe(100000);
    expect(accB.balance).toBe(85000);
    expect(accB.reserved_balance).toBe(15000);
  });

  it('exercises RULES_UPDATE, INTERNAL HOLD -> LEGIT capture, and hold capacity overflow end-to-end over HTTP', async () => {
    const sessionId = 'S-INT-CAP-01';

    const { app, services } = await buildIntegratedApp({
      ruleEngineOptions: {
        byRuleVersion: {
          'R-100': {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            freeze: false,
          },
          'R-200': {
            decision: 'HOLD',
            reason_codes: ['MULE_ACTIVITY'],
            matched_rules: ['R-MULE-LIVE'],
            freeze: false,
          },
        },
      },
    });

    await request(app)
      .post('/decide')
      .send(
        buildSessionStart({
          session_id: sessionId,
          seq: 1,
          config: {
            hold_capacity_per_hour: 1,
            accounts: [
              { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
              { account_id: 'A-202', customer_id: 'C-202', balance: 20000 },
            ],
            rules: buildRuleset({ version: 'R-100' }),
          },
        })
      );

    // Seq 2: RULES_UPDATE activates R-200 (which returns HOLD)
    const rUpdate = await request(app)
      .post('/decide')
      .send(
        buildRulesUpdate({
          session_id: sessionId,
          seq: 2,
          ts: '2026-12-10T22:32:00+06:00',
          rules: buildRuleset({ version: 'R-200' }),
        })
      );
    expect(rUpdate.status).toBe(200);
    expect(rUpdate.body.decision).toBe('ACK');

    // Seq 3: INTERNAL transfer -> HOLD (consumes 1/1 capacity; A-202 NOT yet credited)
    const rHold = await request(app)
      .post('/decide')
      .send(
        buildInternalTransfer({
          session_id: sessionId,
          seq: 3,
          ts: '2026-12-10T22:35:00+06:00',
          account_id: 'A-101',
          receiverAccountId: 'A-202',
          amount: 25000,
        })
      );
    expect(rHold.status).toBe(200);
    expect(rHold.body.decision).toBe('HOLD');
    expect(rHold.body.balance_after).toBe(75000);
    expect(
      (await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-202')).balance
    ).toBe(20000);

    // Seq 4: LEGIT verdict -> captures hold and credits A-202 (20k -> 45k)
    const rLegit = await request(app)
      .post('/decide')
      .send(
        buildAnalystVerdict({
          session_id: sessionId,
          seq: 4,
          ts: '2026-12-10T22:38:00+06:00',
          ref_seq: 3,
          verdict: 'LEGIT',
        })
      );
    expect(rLegit.status).toBe(200);
    expect(
      (await services.repositories.accounts.findBySessionAndAccountId(sessionId, 'A-202')).balance
    ).toBe(45000);

    // Seq 5: Another transfer in SAME Dhaka hour -> rules say HOLD, but capacity 1/1 already exhausted -> APPROVE HOLD_CAPACITY_EXCEEDED
    const rOverflow = await request(app)
      .post('/decide')
      .send(
        buildTransfer({
          session_id: sessionId,
          seq: 5,
          ts: '2026-12-10T22:42:00+06:00',
          account_id: 'A-101',
          amount: 10000,
        })
      );
    expect(rOverflow.status).toBe(200);
    expect(rOverflow.body).toMatchObject({
      decision: 'APPROVE',
      reason_codes: ['HOLD_CAPACITY_EXCEEDED'],
      matched_rules: ['R-MULE-LIVE'],
      actions: [],
      balance_after: 65000,
    });
  });
});
