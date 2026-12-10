import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  makeSessionStart,
  makeSessionEnd,
  makeLogin,
  makeSimSwap,
  makeTransfer,
} from '../helpers/eventFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { createApp } from '../../src/app.js';
import { EVENT_STATUS, SESSION_STATUS } from '../../src/repositories/collections.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Sprint 3 Restart Recovery & Synchronous HTTP /decide Integration (offline)', () => {
  const silentLogger = createLogger({ level: 'silent' });
  const activeSequencers = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (activeSequencers.length > 0) {
      const seq = activeSequencers.pop();
      await seq.shutdown();
    }
  });

  function createRuntime(mongo, processOrderedEvent) {
    const services = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent,
      logger: silentLogger,
    });
    activeSequencers.push(services.sequencer);

    const app = createApp({
      config: { jsonBodyLimit: '1mb' },
      logger: silentLogger,
      db: mongo.db,
      services,
    });

    return { services, app };
  }

  describe('Restart recovery across simulated process restarts', () => {
    it('recovers pending buffered events and remaining gap timer after process restart', async () => {
      vi.useFakeTimers();
      const mongo = createInMemoryMongo();
      const processedBeforeRestart = [];
      const processedAfterRestart = [];

      // Process instance #1
      const run1 = createRuntime(mongo, async (event) => {
        processedBeforeRestart.push(event.seq);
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
      });
      await run1.services.repositories.ensureAllIndexes();
      await run1.services.sessionService.startSession(makeSessionStart());
      await run1.services.sequencer.submitEvent(makeLogin({ seq: 2 }));

      // Buffer seq 4 (missing seq 3), advance 600ms, then crash/shutdown instance #1
      const p4 = run1.services.sequencer.submitEvent(makeTransfer({ seq: 4 }));
      p4.catch(() => {}); // expected rejection on shutdown
      await vi.advanceTimersByTimeAsync(600);
      await run1.services.sequencer.shutdown();

      // Verify seq 4 is still PENDING in MongoDB and gap_deadline_at was persisted
      const pendingDoc = await run1.services.repositories.events.findBySessionAndSeq('S-014', 4);
      expect(pendingDoc.status).toBe(EVENT_STATUS.PENDING);
      const sessionDoc = await run1.services.repositories.sessions.findBySessionId('S-014');
      expect(sessionDoc.sequence_state.gap_deadline_at).toBeInstanceOf(Date);

      // Process instance #2 starts up against the same MongoDB state
      const run2 = createRuntime(mongo, async (event) => {
        processedAfterRestart.push(event.seq);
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
      });

      const summary = await run2.services.recoveryService.recoverActiveSessions();
      expect(summary.recoveredSessions).toBe(1);
      expect(summary.bufferedEvents).toBe(1);
      expect(run2.services.sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(true);

      // Advance remaining ~900ms -> recovered gap timer expires -> seq 3 skipped, seq 4 processed!
      await vi.advanceTimersByTimeAsync(950);
      expect(processedBeforeRestart).toEqual([2]);
      expect(processedAfterRestart).toEqual([4]);

      // Retry of seq 4 after restart replays exact stored response without reprocessing
      const retry4 = await run2.services.sequencer.submitEvent(makeTransfer({ seq: 4 }));
      expect(retry4.replayed).toBe(true);
      expect(retry4.body.seq).toBe(4);
      expect(processedAfterRestart).toEqual([4]);
    });

    it('immediately skips already-expired gap deadline on restart and rejects late events with 409 STALE_SEQ', async () => {
      vi.useFakeTimers();
      const mongo = createInMemoryMongo();
      const processedAfterRestart = [];

      const run1 = createRuntime(mongo, async (event) => ({
        statusCode: 200,
        body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
      }));
      await run1.services.repositories.ensureAllIndexes();
      await run1.services.sessionService.startSession(makeSessionStart());

      // Buffer seq 3 (missing seq 2), then shut down instance #1
      const p3 = run1.services.sequencer.submitEvent(makeLogin({ seq: 3 }));
      p3.catch(() => {});
      await vi.advanceTimersByTimeAsync(100);
      await run1.services.sequencer.shutdown();

      // Simulate 3 seconds of downtime while process is offline (past the 1500ms gap deadline)
      await vi.advanceTimersByTimeAsync(3000);

      // Instance #2 boots and recovers
      const run2 = createRuntime(mongo, async (event) => {
        processedAfterRestart.push(event.seq);
        return {
          statusCode: 200,
          body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seq: event.seq },
        };
      });

      const summary = await run2.services.recoveryService.recoverActiveSessions();
      expect(summary.skippedSlots).toBe(1);
      expect(summary.drainedEvents).toBe(1);
      expect(processedAfterRestart).toEqual([3]);

      // Late arrival of skipped seq 2 after restart returns 409 STALE_SEQ
      await expect(run2.services.sequencer.submitEvent(makeLogin({ seq: 2 }))).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.STALE_SEQ,
      });
    });

    it('replays already-completed event after restart when response was persisted before HTTP delivery', async () => {
      const mongo = createInMemoryMongo();
      let instance2Executions = 0;

      // Instance #1 processes seq 2 and commits to MongoDB
      const run1 = createRuntime(mongo, async (event) => ({
        statusCode: 200,
        body: {
          decision: 'HOLD',
          reason_codes: ['ACCOUNT_TAKEOVER'],
          matched_rules: ['R-ATO-03'],
          actions: [],
          seq: event.seq,
        },
      }));
      await run1.services.repositories.ensureAllIndexes();
      await run1.services.sessionService.startSession(makeSessionStart());
      const evt2 = makeTransfer({ seq: 2 });
      const committed = await run1.services.sequencer.submitEvent(evt2);
      await run1.services.sequencer.shutdown();

      // Instance #2 boots (empty in-memory state)
      const run2 = createRuntime(mongo, async () => {
        instance2Executions += 1;
        return {
          statusCode: 200,
          body: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [] },
        };
      });
      await run2.services.recoveryService.recoverActiveSessions();

      // Grader retries seq 2 because HTTP response was lost during restart -> exact replay, 0 executions!
      const replayed = await run2.services.sequencer.submitEvent(evt2);
      expect(replayed.replayed).toBe(true);
      expect(replayed.statusCode).toBe(200);
      expect(replayed.body).toEqual(committed.body);
      expect(instance2Executions).toBe(0);
    });
  });

  describe('Express POST /decide synchronous HTTP coordination', () => {
    it('holds HTTP response for out-of-order seq 4 until seq 3 arrives, then returns both exact 200 responses', async () => {
      const mongo = createInMemoryMongo();
      const order = [];

      const { services, app } = createRuntime(mongo, async (event) => {
        order.push(event.seq);
        return {
          statusCode: 200,
          body: {
            decision: event.type === 'TRANSFER' ? 'APPROVE' : 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
            handled_seq: event.seq,
          },
        };
      });
      await services.repositories.ensureAllIndexes();

      await request(app).post('/decide').send(makeSessionStart()).expect(200);
      await request(app).post('/decide').send(makeLogin({ seq: 2 })).expect(200);

      // Start HTTP request for seq 4 first (will block waiting for seq 3 — NOT return 202!)
      const req4Promise = request(app).post('/decide').send(makeTransfer({ seq: 4 }));

      // Brief delay then send seq 3
      await new Promise((r) => setTimeout(r, 30));
      const res3 = await request(app).post('/decide').send(makeSimSwap({ seq: 3 }));
      const res4 = await req4Promise;

      expect(res3.status).toBe(200);
      expect(res3.body.handled_seq).toBe(3);
      expect(res4.status).toBe(200);
      expect(res4.body.handled_seq).toBe(4);
      expect(order).toEqual([2, 3, 4]);

      // Send SESSION_END as seq 5
      const res5 = await request(app).post('/decide').send(makeSessionEnd({ seq: 5 }));
      expect(res5.status).toBe(200);
      expect(await services.sessionService.getSessionStatus('S-014')).toBe(SESSION_STATUS.ENDED);
    });
  });
});
