import { describe, it, expect, vi, afterEach } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  buildSessionStart,
  buildSessionEnd,
  buildLogin,
  buildSimSwap,
  buildDeviceChange,
  buildTransfer,
  buildAnalystVerdict,
  buildRulesUpdate,
  buildRuleset,
  dhakaTimestamp,
} from '../fixtures/backendFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import {
  EVENT_STATUS,
  HOLD_STATUS,
  SESSION_STATUS,
} from '../../src/repositories/collections.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Night Watch Backend Specification — Ordering, Concurrency & Recovery', () => {
  const silentLogger = createLogger({ level: 'silent' });
  const activeSequencers = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (activeSequencers.length > 0) {
      const seq = activeSequencers.pop();
      await seq.shutdown();
    }
  });

  async function bootstrapRuntime({
    mongo = createInMemoryMongo(),
    processOrderedEvent,
    sessionStartEvent = buildSessionStart(),
    autoStartSession = true,
    requestTimeoutMs = 7500,
  } = {}) {
    const executionLog = [];

    const processor =
      processOrderedEvent ||
      (async (event) => {
        executionLog.push({
          sessionId: event.session_id,
          seq: event.seq,
          type: event.type,
        });
        return {
          statusCode: 200,
          body: {
            decision: event.type === 'TRANSFER' ? 'APPROVE' : 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
            ...(event.type === 'TRANSFER'
              ? { balance_after: 100000, explanation: `Processed seq ${event.seq}` }
              : {}),
            _test_seq: event.seq,
          },
        };
      });

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: processor,
      requestTimeoutMs,
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);

    if (autoStartSession) {
      await core.sessionService.startSession(sessionStartEvent);
    }

    return { mongo, executionLog, ...core };
  }

  // =========================================================================
  // 1. ORDERING SPECIFICATION TESTS (§6, §7.2, §8.4)
  // =========================================================================
  describe('1. Ordering & Gap Timeout Semantics', () => {
    it('processes sequential events (1 -> 2 -> 3 -> 4 -> 5) strictly in order and advances session state', async () => {
      const { sequencer, executionLog, repositories } = await bootstrapRuntime();

      const r2 = await sequencer.submitEvent(buildLogin({ seq: 2 }));
      const r3 = await sequencer.submitEvent(buildSimSwap({ seq: 3 }));
      const r4 = await sequencer.submitEvent(buildTransfer({ seq: 4 }));
      const r5 = await sequencer.submitEvent(buildSessionEnd({ seq: 5 }));

      expect([r2.statusCode, r3.statusCode, r4.statusCode, r5.statusCode]).toEqual([
        200, 200, 200, 200,
      ]);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4, 5]);

      const session = await repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(session.status).toBe(SESSION_STATUS.ENDED);
      expect(session.sequence_state.last_processed_seq).toBe(5);
      expect(session.sequence_state.next_seq_to_process).toBe(6);
      expect(session.sequence_state.skipped_seqs).toEqual([]);
    });

    it('orders out-of-order events (4 before 3) by seq (ignoring received_at) and cancels gap timer on arrival', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Deliver seq 4 BEFORE seq 3, deliberately giving seq 4 an earlier received_at
      const p4 = sequencer.submitEvent(
        buildTransfer({
          seq: 4,
          ts: dhakaTimestamp(240),
          received_at: dhakaTimestamp(241),
        })
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(executionLog.map((e) => e.seq)).toEqual([2]);
      expect(sequencer.getSessionState('S-NIGHT-01').bufferedSeqs).toEqual([4]);
      expect(sequencer.getSessionState('S-NIGHT-01').hasActiveGapTimer).toBe(true);

      // Deliver missing seq 3 at 900ms (< 1500ms) with a LATER received_at
      await vi.advanceTimersByTimeAsync(800);
      const r3 = await sequencer.submitEvent(
        buildSimSwap({
          seq: 3,
          ts: dhakaTimestamp(180),
          received_at: dhakaTimestamp(360),
        })
      );
      const r4 = await p4;

      expect(r3.statusCode).toBe(200);
      expect(r4.statusCode).toBe(200);
      expect(r3.body._test_seq).toBe(3);
      expect(r4.body._test_seq).toBe(4);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);
      expect(sequencer.getSessionState('S-NIGHT-01').hasActiveGapTimer).toBe(false);
    });

    it('drains a multi-event out-of-order wave (5, 4, 3) in exact ascending sequence order', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      const p5 = sequencer.submitEvent(buildTransfer({ seq: 5 }));
      const p4 = sequencer.submitEvent(buildDeviceChange({ seq: 4 }));
      await vi.advanceTimersByTimeAsync(50);

      expect(executionLog.map((e) => e.seq)).toEqual([2]);
      expect(sequencer.getSessionState('S-NIGHT-01').bufferedSeqs).toEqual([4, 5]);

      const r3 = await sequencer.submitEvent(buildSimSwap({ seq: 3 }));
      const [r4, r5] = await Promise.all([p4, p5]);

      expect([r3.statusCode, r4.statusCode, r5.statusCode]).toEqual([200, 200, 200]);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
    });

    it('enforces the exact 1500 ms gap timeout when a sequence is missing and rejects late arrival with 409 STALE_SEQ', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog, repositories } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Seq 3 is dropped; seq 4 arrives
      const p4 = sequencer.submitEvent(buildTransfer({ seq: 4 }));

      // At 1499ms, seq 4 must STILL be buffered waiting for seq 3
      await vi.advanceTimersByTimeAsync(1499);
      expect(executionLog.map((e) => e.seq)).toEqual([2]);
      expect(sequencer.getSessionState('S-NIGHT-01').bufferedSeqs).toEqual([4]);

      // Crossing 1500ms skips seq 3 and processes seq 4
      await vi.advanceTimersByTimeAsync(2);
      const r4 = await p4;

      expect(r4.statusCode).toBe(200);
      expect(r4.body._test_seq).toBe(4);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 4]);

      const sessionDoc = await repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(sessionDoc.sequence_state.skipped_seqs).toEqual([3]);
      expect(sessionDoc.sequence_state.next_seq_to_process).toBe(5);

      // Late copy of dropped seq 3 arrives 4 seconds later (§6.2) -> 409 STALE_SEQ
      await vi.advanceTimersByTimeAsync(4000);
      await expect(sequencer.submitEvent(buildSimSwap({ seq: 3 }))).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.STALE_SEQ,
      });

      // Rejected late event must NOT be persisted in events or responses
      expect(await repositories.events.findBySessionAndSeq('S-NIGHT-01', 3)).toBeNull();
      expect(await repositories.responses.findBySessionAndSeq('S-NIGHT-01', 3)).toBeNull();
    });

    it('skips multiple consecutive missing slots (3, 4) and handles chained gaps (5 then 7)', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog, repositories } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Seq 5 and seq 7 arrive while 3, 4, and 6 are missing
      const p5 = sequencer.submitEvent(buildTransfer({ seq: 5 }));
      const p7 = sequencer.submitEvent(buildTransfer({ seq: 7 }));

      // First 1500ms timeout skips 3 & 4, drains 5, and starts a fresh 1500ms timer for missing 6
      await vi.advanceTimersByTimeAsync(1505);
      const r5 = await p5;
      expect(r5.statusCode).toBe(200);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 5]);
      expect(sequencer.getSessionState('S-NIGHT-01').bufferedSeqs).toEqual([7]);
      expect(sequencer.getSessionState('S-NIGHT-01').hasActiveGapTimer).toBe(true);

      // Second 1500ms timeout skips 6 and drains 7
      await vi.advanceTimersByTimeAsync(1505);
      const r7 = await p7;
      expect(r7.statusCode).toBe(200);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 5, 7]);

      const sessionDoc = await repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(sessionDoc.sequence_state.skipped_seqs).toEqual([3, 4, 6]);

      for (const skippedSeq of [3, 4, 6]) {
        await expect(
          sequencer.submitEvent(buildSimSwap({ seq: skippedSeq }))
        ).rejects.toMatchObject({
          statusCode: 409,
          code: ERROR_CODES.STALE_SEQ,
        });
      }
    });

    it('deduplicates a duplicate pending event (executes once, both callers get identical response) and rejects conflicting payload with 409 PAYLOAD_MISMATCH', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      const evt4 = buildTransfer({ seq: 4, amount: 18000 });
      const p4First = sequencer.submitEvent(evt4);
      await vi.advanceTimersByTimeAsync(50);

      // Identical duplicate arrives while seq 4 is still PENDING in buffer
      const p4Dup = sequencer.submitEvent(structuredClone(evt4));
      await vi.advanceTimersByTimeAsync(50);

      // Conflicting payload for pending seq 4 must reject immediately with 409 PAYLOAD_MISMATCH
      await expect(
        sequencer.submitEvent(buildTransfer({ seq: 4, amount: 99999 }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
      });

      // Deliver missing seq 3 -> drains seq 3 and seq 4 (once)
      await sequencer.submitEvent(buildSimSwap({ seq: 3 }));
      const [resFirst, resDup] = await Promise.all([p4First, p4Dup]);

      expect(resFirst.statusCode).toBe(200);
      expect(resDup.statusCode).toBe(200);
      expect(resDup.body).toEqual(resFirst.body);
      expect(resDup.replayed).toBe(true);
      expect(executionLog.filter((e) => e.seq === 4)).toHaveLength(1);
    });

    it('replays exact stored response for duplicate processed event even after downstream state changes, and rejects modified payload with 409 PAYLOAD_MISMATCH', async () => {
      let ruleGeneration = 1;
      const { sequencer, executionLog } = await bootstrapRuntime({
        processOrderedEvent: async (event) => {
          executionLog.push({ seq: event.seq, ruleGeneration });
          return {
            statusCode: 200,
            body: {
              decision: 'APPROVE',
              reason_codes: ['NONE'],
              matched_rules: [`R-GEN-${ruleGeneration}`],
              actions: [],
              balance_after: 80000,
              explanation: `Evaluated under generation ${ruleGeneration}`,
            },
          };
        },
      });

      const evt2 = buildTransfer({ seq: 2, amount: 20000 });
      const first = await sequencer.submitEvent(evt2);
      expect(first.body.matched_rules).toEqual(['R-GEN-1']);
      expect(first.replayed).toBe(false);

      // Mutate downstream rule generation
      ruleGeneration = 2;

      // Exact duplicate MUST return generation 1 response without invoking processor again (§6)
      const dup = await sequencer.submitEvent(structuredClone(evt2));
      expect(dup.statusCode).toBe(200);
      expect(dup.replayed).toBe(true);
      expect(dup.body).toEqual(first.body);
      expect(executionLog).toHaveLength(1);

      // Different payload with same seq -> 409 PAYLOAD_MISMATCH
      await expect(
        sequencer.submitEvent(buildTransfer({ seq: 2, amount: 25000 }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
      });
    });

    it('never allows SESSION_END to bypass ordering — buffers behind earlier missing seq until filled or timed out', async () => {
      vi.useFakeTimers();
      const { sequencer, executionLog, repositories } = await bootstrapRuntime();

      await sequencer.submitEvent(buildLogin({ seq: 2 }));

      // SESSION_END (seq 4) arrives before seq 3
      const pEnd = sequencer.submitEvent(buildSessionEnd({ seq: 4 }));
      await vi.advanceTimersByTimeAsync(200);

      // Session must STILL be ACTIVE while seq 3 is missing
      const midSession = await repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(midSession.status).toBe(SESSION_STATUS.ACTIVE);
      expect(executionLog.map((e) => e.seq)).toEqual([2]);

      // Deliver seq 3 -> seq 3 processes first, then seq 4 (SESSION_END) ends the session
      const r3 = await sequencer.submitEvent(buildTransfer({ seq: 3 }));
      const rEnd = await pEnd;

      expect(r3.statusCode).toBe(200);
      expect(rEnd.statusCode).toBe(200);
      expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);

      const finalSession = await repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(finalSession.status).toBe(SESSION_STATUS.ENDED);
      expect(finalSession.sequence_state.last_processed_seq).toBe(4);
    });
  });

  // =========================================================================
  // 2. CONCURRENCY SPECIFICATION TESTS (§3, §6, §10, §12)
  // =========================================================================
  describe('2. Concurrency & Race-Condition Safety', () => {
    it('serializes a burst of 15 concurrent out-of-order requests within one session with zero overlapping execution', async () => {
      let inFlight = 0;
      let maxConcurrent = 0;

      const { sequencer, executionLog } = await bootstrapRuntime({
        processOrderedEvent: async (event) => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 4));
          executionLog.push(event.seq);
          inFlight -= 1;
          return {
            statusCode: 200,
            body: {
              decision: 'ACK',
              reason_codes: ['NONE'],
              matched_rules: [],
              actions: [],
              seq: event.seq,
            },
          };
        },
      });

      const seqs = Array.from({ length: 15 }, (_, i) => i + 2); // 2..16
      // Permute arrival order deterministically
      const shuffled = [8, 2, 14, 5, 3, 16, 11, 4, 9, 6, 15, 7, 10, 13, 12];

      const responses = await Promise.all(
        shuffled.map((s) => sequencer.submitEvent(buildLogin({ seq: s })))
      );

      expect(maxConcurrent).toBe(1);
      expect(executionLog).toEqual(seqs);
      responses.forEach((res, idx) => {
        expect(res.statusCode).toBe(200);
        expect(res.body.seq).toBe(shuffled[idx]);
      });
    });

    it('processes independent sessions concurrently with NO global lock blocking unrelated nights', async () => {
      let releaseSessionA;
      const sessionAStarted = new Promise((resolve) => {
        // resolved inside processor
        releaseSessionA = resolve;
      });
      let unblockSessionA;
      const sessionAGate = new Promise((resolve) => {
        unblockSessionA = resolve;
      });

      const eventsCompleted = [];

      const { sequencer, sessionService } = await bootstrapRuntime({
        autoStartSession: false,
        processOrderedEvent: async (event) => {
          if (event.session_id === 'S-CONC-A' && event.seq === 2) {
            releaseSessionA();
            await sessionAGate;
          }
          eventsCompleted.push(`${event.session_id}:${event.seq}`);
          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
          };
        },
      });

      await sessionService.startSession(buildSessionStart({ session_id: 'S-CONC-A' }));
      await sessionService.startSession(buildSessionStart({ session_id: 'S-CONC-B' }));

      // Start slow event in Session A
      const pA2 = sequencer.submitEvent(buildLogin({ session_id: 'S-CONC-A', seq: 2 }));
      await sessionAStarted;

      // While Session A is completely blocked, Session B must finish all its events immediately
      const b2 = await sequencer.submitEvent(buildLogin({ session_id: 'S-CONC-B', seq: 2 }));
      const b3 = await sequencer.submitEvent(buildSimSwap({ session_id: 'S-CONC-B', seq: 3 }));
      const b4 = await sequencer.submitEvent(buildSessionEnd({ session_id: 'S-CONC-B', seq: 4 }));

      expect([b2.statusCode, b3.statusCode, b4.statusCode]).toEqual([200, 200, 200]);
      expect(eventsCompleted).toEqual(['S-CONC-B:2', 'S-CONC-B:3', 'S-CONC-B:4']);

      // Now unblock Session A
      unblockSessionA();
      const a2 = await pA2;
      expect(a2.statusCode).toBe(200);
      expect(eventsCompleted).toEqual(['S-CONC-B:2', 'S-CONC-B:3', 'S-CONC-B:4', 'S-CONC-A:2']);
    });

    it('executes concurrent duplicate submissions of the same seq exactly once and resolves all callers identically', async () => {
      let executions = 0;

      const { sequencer } = await bootstrapRuntime({
        processOrderedEvent: async (event) => {
          executions += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            statusCode: 200,
            body: {
              decision: 'APPROVE',
              reason_codes: ['NONE'],
              matched_rules: [],
              actions: [],
              balance_after: 85000,
              explanation: `exec-${executions}`,
            },
          };
        },
      });

      const evt = buildTransfer({ seq: 2, amount: 15000 });
      const results = await Promise.all(
        Array.from({ length: 5 }, () => sequencer.submitEvent(structuredClone(evt)))
      );

      expect(executions).toBe(1);
      for (const res of results) {
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(results[0].body);
      }
    });

    it('prevents overdraft under 10 simultaneous money-out events against a 50,000 Taka account', async () => {
      const { sequencer, repositories } = await bootstrapRuntime({
        sessionStartEvent: buildSessionStart({
          session_id: 'S-RACE-FUNDS',
          config: {
            accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 50000 }],
          },
        }),
        processOrderedEvent: async (event, ctx) => {
          const updated = await ctx.accountsRepo.debitBalance(
            ctx.sessionId,
            event.account_id,
            event.amount,
            { session: ctx.mongoSession }
          );
          if (!updated) {
            const acc = await ctx.accountsRepo.findBySessionAndAccountId(
              ctx.sessionId,
              event.account_id,
              { session: ctx.mongoSession }
            );
            return {
              statusCode: 200,
              body: {
                decision: 'DECLINE',
                reason_codes: ['INSUFFICIENT_FUNDS'],
                matched_rules: [],
                actions: [],
                balance_after: acc.balance,
                explanation: 'Insufficient funds',
              },
            };
          }
          return {
            statusCode: 200,
            body: {
              decision: 'APPROVE',
              reason_codes: ['NONE'],
              matched_rules: [],
              actions: [],
              balance_after: updated.balance,
              explanation: 'Approved debit',
            },
          };
        },
      });

      // Fire 10 simultaneous 15,000 Taka transfers (seq 2..11) in scrambled order
      const arrivalOrder = [5, 2, 9, 4, 11, 3, 7, 6, 10, 8];
      const results = await Promise.all(
        arrivalOrder.map((seq) =>
          sequencer.submitEvent(
            buildTransfer({
              session_id: 'S-RACE-FUNDS',
              seq,
              account_id: 'A-101',
              amount: 15000,
            })
          )
        )
      );

      // Map back to seq order 2..11
      const bySeq = new Map(arrivalOrder.map((seq, idx) => [seq, results[idx].body]));
      const approved = [...bySeq.values()].filter((b) => b.decision === 'APPROVE');
      const declined = [...bySeq.values()].filter((b) => b.decision === 'DECLINE');

      expect(approved).toHaveLength(3);
      expect(declined).toHaveLength(7);
      expect(bySeq.get(2).balance_after).toBe(35000);
      expect(bySeq.get(3).balance_after).toBe(20000);
      expect(bySeq.get(4).balance_after).toBe(5000);
      for (let s = 5; s <= 11; s += 1) {
        expect(bySeq.get(s).decision).toBe('DECLINE');
        expect(bySeq.get(s).reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
        expect(bySeq.get(s).balance_after).toBe(5000);
      }

      const finalAccount = await repositories.accounts.findBySessionAndAccountId(
        'S-RACE-FUNDS',
        'A-101'
      );
      expect(finalAccount.balance).toBe(5000);
      expect(finalAccount.balance).toBeGreaterThanOrEqual(0);
    });

    it('prevents double-release when simultaneous analyst verdicts target the same open hold', async () => {
      let releaseCount = 0;

      const { sequencer, repositories } = await bootstrapRuntime({
        sessionStartEvent: buildSessionStart({
          session_id: 'S-RACE-VERDICT',
          config: {
            accounts: [{ account_id: 'A-101', customer_id: 'C-101', balance: 100000 }],
          },
        }),
        processOrderedEvent: async (event, ctx) => {
          if (event.type === 'TRANSFER') {
            const acc = await ctx.accountsRepo.reserveBalance(
              ctx.sessionId,
              event.account_id,
              event.amount,
              { session: ctx.mongoSession }
            );
            await repositories.holds.create(
              {
                session_id: ctx.sessionId,
                event_seq: event.seq,
                event_type: event.type,
                account_id: event.account_id,
                counterparty_account_id: event.counterparty.account_id,
                rail: event.rail,
                amount: event.amount,
                dhaka_hour_key: '2026-12-10T22',
              },
              { session: ctx.mongoSession }
            );
            return {
              statusCode: 200,
              body: {
                decision: 'HOLD',
                reason_codes: ['ACCOUNT_TAKEOVER'],
                matched_rules: ['R-ATO-01'],
                actions: [],
                balance_after: acc.balance,
                explanation: 'Held for review',
              },
            };
          }

          if (event.type === 'ANALYST_VERDICT') {
            const resolved = await repositories.holds.resolveOpenHold(
              ctx.sessionId,
              event.ref_seq,
              {
                status: HOLD_STATUS.RELEASED,
                verdict: event.verdict,
                resolvedBySeq: event.seq,
              },
              { session: ctx.mongoSession }
            );
            if (resolved) {
              releaseCount += 1;
              await ctx.accountsRepo.releaseReservedBalance(
                ctx.sessionId,
                resolved.account_id,
                resolved.amount,
                { session: ctx.mongoSession }
              );
            }
            return {
              statusCode: 200,
              body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
            };
          }

          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
          };
        },
      });

      // Place hold on seq 2 (25,000 reserved -> 75,000 available)
      const holdRes = await sequencer.submitEvent(
        buildTransfer({ session_id: 'S-RACE-VERDICT', seq: 2, amount: 25000 })
      );
      expect(holdRes.body.balance_after).toBe(75000);

      // Fire two simultaneous FRAUD verdicts (seq 4 arriving before seq 3) targeting ref_seq 2
      const [v4, v3] = await Promise.all([
        sequencer.submitEvent(
          buildAnalystVerdict({
            session_id: 'S-RACE-VERDICT',
            seq: 4,
            ref_seq: 2,
            verdict: 'FRAUD',
          })
        ),
        sequencer.submitEvent(
          buildAnalystVerdict({
            session_id: 'S-RACE-VERDICT',
            seq: 3,
            ref_seq: 2,
            verdict: 'FRAUD',
          })
        ),
      ]);

      expect([v3.statusCode, v4.statusCode]).toEqual([200, 200]);
      expect(releaseCount).toBe(1);

      const finalAcc = await repositories.accounts.findBySessionAndAccountId(
        'S-RACE-VERDICT',
        'A-101'
      );
      expect(finalAcc.balance).toBe(100000);
      expect(finalAcc.reserved_balance).toBe(0);

      const holdDoc = await repositories.holds.findBySessionAndEventSeq('S-RACE-VERDICT', 2);
      expect(holdDoc.status).toBe(HOLD_STATUS.RELEASED);
      expect(holdDoc.resolved_by_seq).toBe(3);
    });

    it('eliminates RULES_UPDATE race conditions: concurrent seq 4 TRANSFER always evaluates against seq 3 RULES_UPDATE', async () => {
      const activeVersionBySession = new Map([['S-RACE-RULES', 'R-100']]);
      const observedTimeline = [];

      const { sequencer } = await bootstrapRuntime({
        sessionStartEvent: buildSessionStart({ session_id: 'S-RACE-RULES' }),
        processOrderedEvent: async (event) => {
          if (event.type === 'RULES_UPDATE') {
            // Simulate realistic async compilation delay
            await new Promise((r) => setTimeout(r, 20));
            activeVersionBySession.set(event.session_id, event.rules.version);
            observedTimeline.push({ seq: event.seq, type: 'RULES_UPDATE', version: event.rules.version });
            return {
              statusCode: 200,
              body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
            };
          }

          if (event.type === 'TRANSFER') {
            const ver = activeVersionBySession.get(event.session_id);
            observedTimeline.push({ seq: event.seq, type: 'TRANSFER', evaluatedWith: ver });
            return {
              statusCode: 200,
              body: {
                decision: ver === 'R-200' ? 'DECLINE' : 'APPROVE',
                reason_codes: ver === 'R-200' ? ['ACCOUNT_TAKEOVER'] : ['NONE'],
                matched_rules: ver === 'R-200' ? ['R-NEW-BLOCK'] : [],
                actions: [],
                balance_after: ver === 'R-200' ? 100000 : 80000,
                explanation: `Evaluated with ${ver}`,
              },
            };
          }

          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
          };
        },
      });

      await sequencer.submitEvent(buildLogin({ session_id: 'S-RACE-RULES', seq: 2 }));

      // Submit seq 4 TRANSFER *slightly before* seq 3 RULES_UPDATE concurrently
      const p4 = sequencer.submitEvent(
        buildTransfer({ session_id: 'S-RACE-RULES', seq: 4, amount: 20000 })
      );
      const p3 = sequencer.submitEvent(
        buildRulesUpdate({
          session_id: 'S-RACE-RULES',
          seq: 3,
          rules: buildRuleset({ version: 'R-200' }),
        })
      );

      const [r3, r4] = await Promise.all([p3, p4]);

      expect(r3.statusCode).toBe(200);
      expect(r4.statusCode).toBe(200);
      expect(r4.body.decision).toBe('DECLINE');
      expect(r4.body.matched_rules).toEqual(['R-NEW-BLOCK']);
      expect(observedTimeline).toEqual([
        { seq: 3, type: 'RULES_UPDATE', version: 'R-200' },
        { seq: 4, type: 'TRANSFER', evaluatedWith: 'R-200' },
      ]);
    });
  });

  // =========================================================================
  // 3. CRASH & RESTART RECOVERY SPECIFICATION TESTS (§6, §12)
  // =========================================================================
  describe('3. Restart & Crash Recovery Semantics', () => {
    it('recovers pending buffered events and remaining gap timer across a simulated process restart', async () => {
      vi.useFakeTimers();
      const mongo = createInMemoryMongo();
      const run1Log = [];
      const run2Log = [];

      // Process instance #1
      const run1 = await bootstrapRuntime({
        mongo,
        processOrderedEvent: async (event) => {
          run1Log.push(event.seq);
          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
          };
        },
      });

      await run1.sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Event 4 arrives out of order (missing seq 3), waits 700ms, then process #1 crashes/shuts down
      const p4 = run1.sequencer.submitEvent(buildTransfer({ seq: 4 }));
      p4.catch(() => {});
      await vi.advanceTimersByTimeAsync(700);
      await run1.sequencer.shutdown();

      // Confirm MongoDB holds seq 4 as PENDING with persisted gap_deadline_at
      const pendingEvt = await run1.repositories.events.findBySessionAndSeq('S-NIGHT-01', 4);
      expect(pendingEvt.status).toBe(EVENT_STATUS.PENDING);
      const sessionBeforeRestart = await run1.repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(sessionBeforeRestart.sequence_state.gap_deadline_at).toBeInstanceOf(Date);

      // Process instance #2 boots against the SAME MongoDB state
      const run2 = await bootstrapRuntime({
        mongo,
        autoStartSession: false,
        processOrderedEvent: async (event) => {
          run2Log.push(event.seq);
          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
          };
        },
      });

      const summary = await run2.recoveryService.recoverActiveSessions();
      expect(summary.recoveredSessions).toBe(1);
      expect(summary.bufferedEvents).toBe(1);
      expect(run2.sequencer.getSessionState('S-NIGHT-01').hasActiveGapTimer).toBe(true);

      // Advance past remaining ~800ms -> gap timer expires -> skips seq 3 and drains seq 4!
      await vi.advanceTimersByTimeAsync(850);
      expect(run1Log).toEqual([2]);
      expect(run2Log).toEqual([4]);

      const processedEvt4 = await run2.repositories.events.findBySessionAndSeq('S-NIGHT-01', 4);
      expect(processedEvt4.status).toBe(EVENT_STATUS.PROCESSED);
    });

    it('reconciles a processed event whose response was committed right before crash without re-executing business logic', async () => {
      const mongo = createInMemoryMongo();
      const run1 = await bootstrapRuntime({ mongo });

      await run1.sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Simulate torn crash window: seq 3 has PENDING event AND an already-committed response
      const evt3 = buildTransfer({ seq: 3, amount: 12000 });
      const payloadHash3 = run1.idempotencyService.computePayloadHash(evt3);
      await run1.repositories.events.insert({
        session_id: 'S-NIGHT-01',
        seq: 3,
        type: evt3.type,
        ts: evt3.ts,
        ts_date: new Date(evt3.ts),
        received_at: evt3.received_at,
        status: EVENT_STATUS.PENDING,
        payload_hash: payloadHash3,
        payload: evt3,
      });
      await run1.repositories.responses.insert({
        session_id: 'S-NIGHT-01',
        seq: 3,
        payload_hash: payloadHash3,
        status_code: 200,
        body: {
          decision: 'APPROVE',
          reason_codes: ['NONE'],
          matched_rules: [],
          actions: [],
          balance_after: 88000,
          explanation: 'Committed prior to crash',
        },
      });
      await run1.sequencer.shutdown();

      // Instance #2 recovers -> must reconcile seq 3 WITHOUT calling processor
      const run2Log = [];
      const run2 = await bootstrapRuntime({
        mongo,
        autoStartSession: false,
        processOrderedEvent: async (event) => {
          run2Log.push(event.seq);
          return {
            statusCode: 200,
            body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
          };
        },
      });

      const summary = await run2.recoveryService.recoverActiveSessions();
      expect(summary.reconciledCompleted).toBe(1);
      expect(run2Log).toEqual([]);

      const session = await run2.repositories.sessions.findBySessionId('S-NIGHT-01');
      expect(session.sequence_state.next_seq_to_process).toBe(4);
      const evt3After = await run2.repositories.events.findBySessionAndSeq('S-NIGHT-01', 3);
      expect(evt3After.status).toBe(EVENT_STATUS.PROCESSED);

      // Next event seq 4 proceeds cleanly
      const r4 = await run2.sequencer.submitEvent(buildSimSwap({ seq: 4 }));
      expect(r4.statusCode).toBe(200);
      expect(run2Log).toEqual([4]);
    });

    it('preserves skipped sequences across process restart and still rejects late arrivals with 409 STALE_SEQ', async () => {
      vi.useFakeTimers();
      const mongo = createInMemoryMongo();

      const run1 = await bootstrapRuntime({ mongo });
      await run1.sequencer.submitEvent(buildLogin({ seq: 2 }));

      // Buffer seq 4 while seq 3 is missing, let 1500ms expire so seq 3 is skipped
      const p4 = run1.sequencer.submitEvent(buildTransfer({ seq: 4 }));
      await vi.advanceTimersByTimeAsync(1505);
      await p4;
      await run1.sequencer.shutdown();

      // Restart instance #2 against same DB
      const run2 = await bootstrapRuntime({ mongo, autoStartSession: false });
      await run2.recoveryService.recoverActiveSessions();

      expect(run2.sequencer.getSessionState('S-NIGHT-01').skippedSeqs).toEqual([3]);
      expect(run2.sequencer.getSessionState('S-NIGHT-01').nextSeqToProcess).toBe(5);

      // Late seq 3 after restart MUST still fail with 409 STALE_SEQ
      await expect(
        run2.sequencer.submitEvent(buildSimSwap({ seq: 3 }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.STALE_SEQ,
      });
    });

    it('replays exact stored response on duplicate delivery after restart without reprocessing', async () => {
      const mongo = createInMemoryMongo();
      const run1 = await bootstrapRuntime({
        mongo,
        processOrderedEvent: async (event) => ({
          statusCode: 200,
          body: {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: ['R-PRE-CRASH'],
            actions: [],
            balance_after: 77000,
            explanation: `Pre-restart seq ${event.seq}`,
          },
        }),
      });

      const evt2 = buildTransfer({ seq: 2, amount: 23000 });
      const original = await run1.sequencer.submitEvent(evt2);
      await run1.sequencer.shutdown();

      // Restart instance #2 with a completely different processor (which MUST NOT be called)
      let run2Calls = 0;
      const run2 = await bootstrapRuntime({
        mongo,
        autoStartSession: false,
        processOrderedEvent: async () => {
          run2Calls += 1;
          return {
            statusCode: 200,
            body: { decision: 'DECLINE', reason_codes: ['ACCOUNT_TAKEOVER'], matched_rules: [], actions: [] },
          };
        },
      });
      await run2.recoveryService.recoverActiveSessions();

      const replayed = await run2.sequencer.submitEvent(structuredClone(evt2));
      expect(replayed.statusCode).toBe(200);
      expect(replayed.replayed).toBe(true);
      expect(replayed.body).toEqual(original.body);
      expect(run2Calls).toBe(0);
    });
  });
});
