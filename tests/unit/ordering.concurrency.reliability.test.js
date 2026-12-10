import { describe, it, expect, vi, afterEach } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  makeSessionStart,
  makeLogin,
  makeTransfer,
  makeRulesUpdate,
  makeAnalystVerdict,
} from '../helpers/eventFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { createSessionQueue } from '../../src/modules/ordering/session-queue.js';
import { createLogger } from '../../src/utils/logger.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Concurrency Control & Reliability (Sprint 3)', () => {
  const silentLogger = createLogger({ level: 'silent' });
  const activeSequencers = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (activeSequencers.length > 0) {
      const seq = activeSequencers.pop();
      await seq.shutdown();
    }
  });

  it('serializes tasks within one session while running independent sessions concurrently (no global lock)', async () => {
    const queue = createSessionQueue({ logger: silentLogger });
    const timeline = [];

    let releaseSessionA;
    const sessionAGate = new Promise((resolve) => {
      releaseSessionA = resolve;
    });

    const pA1 = queue.enqueue('S-A', async () => {
      timeline.push('A1-start');
      await sessionAGate;
      timeline.push('A1-end');
      return 'A1';
    });

    const pA2 = queue.enqueue('S-A', async () => {
      timeline.push('A2-start');
      timeline.push('A2-end');
      return 'A2';
    });

    // Session B must complete immediately without waiting for blocked Session A
    const pB1 = queue.enqueue('S-B', async () => {
      timeline.push('B1-start');
      timeline.push('B1-end');
      return 'B1';
    });

    expect(await pB1).toBe('B1');
    expect(timeline).toEqual(['A1-start', 'B1-start', 'B1-end']);

    releaseSessionA();
    expect(await Promise.all([pA1, pA2])).toEqual(['A1', 'A2']);
    expect(timeline).toEqual(['A1-start', 'B1-start', 'B1-end', 'A1-end', 'A2-start', 'A2-end']);
    expect(queue.getActiveSessionCount()).toBe(0);
  });

  it('processes simultaneous transfers, RULES_UPDATE, and ANALYST_VERDICT in strict serial order without sequence corruption', async () => {
    const mongo = createInMemoryMongo();
    let inFlightForSession = 0;
    let maxConcurrencyObserved = 0;
    const processedOrder = [];

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => {
        inFlightForSession += 1;
        maxConcurrencyObserved = Math.max(maxConcurrencyObserved, inFlightForSession);
        await delay(10);
        processedOrder.push(`${event.seq}:${event.type}`);
        inFlightForSession -= 1;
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
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);

    await core.sessionService.startSession(makeSessionStart());

    // Fire 5 concurrent events out of order: two transfers, RULES_UPDATE, ANALYST_VERDICT, LOGIN
    const results = await Promise.all([
      core.sequencer.submitEvent(makeAnalystVerdict({ seq: 6, ref_seq: 4 })),
      core.sequencer.submitEvent(makeTransfer({ seq: 4, amount: 15000 })),
      core.sequencer.submitEvent(makeTransfer({ seq: 5, amount: 10000 })),
      core.sequencer.submitEvent(makeRulesUpdate({ seq: 3 })),
      core.sequencer.submitEvent(makeLogin({ seq: 2 })),
    ]);

    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(maxConcurrencyObserved).toBe(1);
    expect(processedOrder).toEqual([
      '2:LOGIN',
      '3:RULES_UPDATE',
      '4:TRANSFER',
      '5:TRANSFER',
      '6:ANALYST_VERDICT',
    ]);

    const session = await core.repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.next_seq_to_process).toBe(7);
  });

  it('handles concurrent duplicate requests for the same seq without double processing', async () => {
    const mongo = createInMemoryMongo();
    let execCount = 0;

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => {
        execCount += 1;
        await delay(15);
        return {
          statusCode: 200,
          body: {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
            run: execCount,
          },
        };
      },
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);
    await core.sessionService.startSession(makeSessionStart());

    const evt = makeTransfer({ seq: 2 });
    const responses = await Promise.all([
      core.sequencer.submitEvent(evt),
      core.sequencer.submitEvent(evt),
      core.sequencer.submitEvent(evt),
      core.sequencer.submitEvent(evt),
    ]);

    expect(execCount).toBe(1);
    for (const res of responses) {
      expect(res.statusCode).toBe(200);
      expect(res.body.run).toBe(1);
    }
  });

  it('runs multiple independent sessions concurrently without blocking one another', async () => {
    const mongo = createInMemoryMongo();
    let releaseSlow;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => {
        if (event.session_id === 'S-SLOW') {
          await slowGate;
        }
        return {
          statusCode: 200,
          body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
        };
      },
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);

    await core.sessionService.startSession(makeSessionStart({ session_id: 'S-SLOW' }));
    await core.sessionService.startSession(makeSessionStart({ session_id: 'S-FAST' }));

    const slowPromise = core.sequencer.submitEvent(makeLogin({ session_id: 'S-SLOW', seq: 2 }));
    const fastResult = await core.sequencer.submitEvent(
      makeLogin({ session_id: 'S-FAST', seq: 2 })
    );

    expect(fastResult.statusCode).toBe(200);

    releaseSlow();
    const slowResult = await slowPromise;
    expect(slowResult.statusCode).toBe(200);
  });

  it('isolates processor errors so earlier committed events succeed and session queue is never permanently blocked', async () => {
    const mongo = createInMemoryMongo();

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => {
        if (event.seq === 4) {
          throw new Error('Injected transient processor failure on seq 4');
        }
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
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);
    await core.sessionService.startSession(makeSessionStart());

    await core.sequencer.submitEvent(makeLogin({ seq: 2 }));

    // Buffer seq 4 (which will throw when drained), then deliver seq 3
    const p4 = core.sequencer.submitEvent(makeTransfer({ seq: 4 }));
    p4.catch(() => {}); // caller attaches handler

    await delay(10);
    const r3 = await core.sequencer.submitEvent(makeLogin({ seq: 3 }));

    // Seq 3 MUST succeed cleanly despite seq 4 throwing during the drain loop
    expect(r3.statusCode).toBe(200);
    expect(r3.body.seq).toBe(3);

    await expect(p4).rejects.toThrow(/Injected transient processor failure/);

    // Session queue remains healthy and not blocked
    expect(core.sessionQueue.isSessionBusy('S-014')).toBe(false);
  });

  it('times out waiting HTTP requests cleanly without fabricating 200/202 and cleans up timers on shutdown', async () => {
    vi.useFakeTimers();
    const mongo = createInMemoryMongo();

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async () => ({
        statusCode: 200,
        body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
      }),
      requestTimeoutMs: 500, // shorter than 1500ms gap timeout to test HTTP budget expiry
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);

    await core.sessionService.startSession(makeSessionStart());

    const bufferedPromise = core.sequencer.submitEvent(makeLogin({ seq: 3 }));
    const caughtPromise = bufferedPromise.catch((err) => err);

    await vi.advanceTimersByTimeAsync(550);
    const err = await caughtPromise;
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(503);

    // Shutdown must clear all active gap timers without unhandled rejections
    await core.sequencer.shutdown();
    expect(core.sequencer.getSessionState('S-014')).toBeNull();

    // Submitting to a shut-down sequencer fails fast with 503 without leaking timers/waiters
    await expect(core.sequencer.submitEvent(makeLogin({ seq: 4 }))).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it('allows clean retry after a transient processor error without hanging as an orphaned pending duplicate', async () => {
    const mongo = createInMemoryMongo();
    let failSeq3Once = true;

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => {
        if (event.seq === 3 && failSeq3Once) {
          failSeq3Once = false;
          throw new Error('Transient DB write conflict on seq 3');
        }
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
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);
    await core.sessionService.startSession(makeSessionStart());

    await core.sequencer.submitEvent(makeLogin({ seq: 2 }));

    const evt3 = makeTransfer({ seq: 3, amount: 7500 });
    await expect(core.sequencer.submitEvent(evt3)).rejects.toThrow(/Transient DB write conflict/);

    // Retrying seq 3 with identical payload re-executes cleanly and commits
    const retryRes = await core.sequencer.submitEvent(evt3);
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.body.seq).toBe(3);

    const session = await core.repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.next_seq_to_process).toBe(4);
    expect(core.sessionQueue.isSessionBusy('S-014')).toBe(false);
  });

  it('restores active sessions across restart recovery with context.session intact and chained gap expiration', async () => {
    vi.useFakeTimers();
    const mongo = createInMemoryMongo();
    const receivedHoldCapacities = [];

    const firstCore = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event) => ({
        statusCode: 200,
        body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
      }),
      logger: silentLogger,
    });
    await firstCore.repositories.ensureAllIndexes();
    await firstCore.sessionService.startSession(
      makeSessionStart({
        config: {
          hold_capacity_per_hour: 9,
          gap_timeout_ms: 1500,
        },
      })
    );

    await firstCore.sequencer.submitEvent(makeLogin({ seq: 2 }));

    // Buffer seq 4 and seq 6 behind missing seq 3 and seq 5
    const p4 = firstCore.sequencer.submitEvent(makeTransfer({ seq: 4 }));
    const p6 = firstCore.sequencer.submitEvent(makeTransfer({ seq: 6 }));
    p4.catch(() => {});
    p6.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);

    // Simulate process crash/restart (shut down first instance cleanly, then advance downtime past seq 3 deadline)
    await firstCore.sequencer.shutdown();
    await vi.advanceTimersByTimeAsync(2000);

    // Boot fresh instance against the same persisted MongoDB
    const recoveredLog = [];
    const secondCore = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: async (event, context) => {
        recoveredLog.push(event.seq);
        receivedHoldCapacities.push({
          seq: event.seq,
          holdCapacity: context.session?.config?.hold_capacity_per_hour,
          skippedSeqs: [...(context.session?.sequence_state?.skipped_seqs || [])],
        });
        return {
          statusCode: 200,
          body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
        };
      },
      logger: silentLogger,
    });
    activeSequencers.push(secondCore.sequencer);

    const summary = await secondCore.recoveryService.recoverActiveSessions();
    expect(summary.recoveredSessions).toBe(1);
    expect(summary.skippedSlots).toBe(1); // seq 3 expired during downtime
    expect(summary.drainedEvents).toBe(1); // seq 4 drained immediately
    expect(summary.bufferedEvents).toBe(1); // seq 6 remains buffered behind fresh gap timer for seq 5

    // Fresh 1500ms timer for seq 5 should now be active
    expect(secondCore.sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(true);
    expect(secondCore.sequencer.getSessionState('S-014').nextSeqToProcess).toBe(5);

    // Let seq 5 time out -> skips 5 and drains 6
    await vi.advanceTimersByTimeAsync(1505);
    expect(recoveredLog).toEqual([4, 6]);
    expect(receivedHoldCapacities).toEqual([
      { seq: 4, holdCapacity: 9, skippedSeqs: [3] },
      { seq: 6, holdCapacity: 9, skippedSeqs: [3, 5] },
    ]);

    const session = await secondCore.repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.skipped_seqs).toEqual([3, 5]);
    expect(session.sequence_state.next_seq_to_process).toBe(7);
  });

  it('drains dynamically chained sessionQueue tasks cleanly during drainAll with zero leaked entries', async () => {
    const queue = createSessionQueue({ logger: silentLogger });
    const events = [];

    queue.enqueue('S-CHAIN', async () => {
      events.push('first');
      queue.enqueue('S-CHAIN', async () => {
        await delay(10);
        events.push('nested-second');
      });
    });

    await queue.drainAll();
    expect(events).toEqual(['first', 'nested-second']);
    expect(queue.getActiveSessionCount()).toBe(0);
    expect(queue.getQueueDepth('S-CHAIN')).toBe(0);
  });
});
