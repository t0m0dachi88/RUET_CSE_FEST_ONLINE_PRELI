import { describe, it, expect, vi, afterEach } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  makeSessionStart,
  makeSessionEnd,
  makeLogin,
  makeSimSwap,
  makeTransfer,
  makeRulesUpdate,
} from '../helpers/eventFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { SESSION_STATUS, COLLECTIONS } from '../../src/repositories/collections.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Event Sequencer, Gap Timeouts & Ordering Semantics (Sprint 3)', () => {
  const silentLogger = createLogger({ level: 'silent' });
  const activeSequencers = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (activeSequencers.length > 0) {
      const seq = activeSequencers.pop();
      await seq.shutdown();
    }
  });

  async function setup({ processOrderedEvent, requestTimeoutMs = 7500 } = {}) {
    const mongo = createInMemoryMongo();
    const executionLog = [];

    const handler =
      processOrderedEvent ||
      (async (event) => {
        executionLog.push({ sessionId: event.session_id, seq: event.seq, type: event.type });
        return {
          statusCode: 200,
          body: {
            decision: event.type === 'TRANSFER' ? 'APPROVE' : 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
            processed_seq: event.seq,
          },
        };
      });

    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      processOrderedEvent: handler,
      requestTimeoutMs,
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    activeSequencers.push(core.sequencer);

    await core.sessionService.startSession(makeSessionStart());
    return { mongo, executionLog, ...core };
  }

  it('processes sequential events (1 -> 2 -> 3 -> 4 -> 5) in exact sequence order', async () => {
    const { sequencer, executionLog, repositories } = await setup();

    const r2 = await sequencer.submitEvent(makeLogin({ seq: 2 }));
    const r3 = await sequencer.submitEvent(makeSimSwap({ seq: 3 }));
    const r4 = await sequencer.submitEvent(makeTransfer({ seq: 4 }));
    const r5 = await sequencer.submitEvent(makeSessionEnd({ seq: 5 }));

    expect([r2.statusCode, r3.statusCode, r4.statusCode, r5.statusCode]).toEqual([
      200, 200, 200, 200,
    ]);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4, 5]);

    const session = await repositories.sessions.findBySessionId('S-014');
    expect(session.status).toBe(SESSION_STATUS.ENDED);
    expect(session.sequence_state.next_seq_to_process).toBe(6);
    expect(session.sequence_state.last_processed_seq).toBe(5);
  });

  it('buffers event 4 arriving before event 3, cancels gap timer when 3 arrives within 1500ms, and processes 2 -> 3 -> 4 -> 5', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    // Deliver event 4 BEFORE event 3 (even if event 4 had an earlier received_at)
    const p4 = sequencer.submitEvent(
      makeTransfer({
        seq: 4,
        ts: '2026-12-10T23:05:00+06:00',
        received_at: '2026-12-10T23:05:01+06:00',
      })
    );

    // Let event 4 enter buffer & start gap timer
    await vi.advanceTimersByTimeAsync(100);
    expect(executionLog.map((e) => e.seq)).toEqual([2]);
    expect(sequencer.getSessionState('S-014').bufferedSeqs).toEqual([4]);
    expect(sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(true);

    // Advance 900ms (total 1000ms < 1500ms gap timeout), then deliver missing event 3
    await vi.advanceTimersByTimeAsync(900);
    const r3 = await sequencer.submitEvent(
      makeSimSwap({
        seq: 3,
        ts: '2026-12-10T23:03:00+06:00',
        received_at: '2026-12-10T23:06:10+06:00',
      })
    );
    const r4 = await p4;

    expect(r3.statusCode).toBe(200);
    expect(r4.statusCode).toBe(200);
    expect(r3.body.processed_seq).toBe(3);
    expect(r4.body.processed_seq).toBe(4);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(false);

    const r5 = await sequencer.submitEvent(makeSessionEnd({ seq: 5 }));
    expect(r5.statusCode).toBe(200);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
  });

  it('expires gap timeout at 1500ms when missing event never arrives, processes buffered event, and returns 409 STALE_SEQ for late event', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog, repositories } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    // Event 4 arrives while event 3 is permanently lost
    const p4 = sequencer.submitEvent(makeTransfer({ seq: 4 }));

    await vi.advanceTimersByTimeAsync(1499);
    expect(executionLog.map((e) => e.seq)).toEqual([2]);

    // At 1500ms, gap timeout expires -> slot 3 skipped -> event 4 processed
    await vi.advanceTimersByTimeAsync(2);
    const r4 = await p4;

    expect(r4.statusCode).toBe(200);
    expect(r4.body.processed_seq).toBe(4);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 4]);

    const session = await repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.next_seq_to_process).toBe(5);
    expect(session.sequence_state.skipped_seqs).toEqual([3]);

    // Late arrival of dropped seq 3 must return 409 STALE_SEQ and NOT be persisted
    await expect(sequencer.submitEvent(makeSimSwap({ seq: 3 }))).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.STALE_SEQ,
    });
    expect(await repositories.events.findBySessionAndSeq('S-014', 3)).toBeNull();
    expect(await repositories.responses.findBySessionAndSeq('S-014', 3)).toBeNull();
  });

  it('skips multiple missing slots (3, 4, 5) when seq 6 times out and rejects late copies of all skipped slots', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog, repositories } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));
    const p6 = sequencer.submitEvent(makeTransfer({ seq: 6 }));

    await vi.advanceTimersByTimeAsync(1505);
    const r6 = await p6;

    expect(r6.statusCode).toBe(200);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 6]);

    const session = await repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.skipped_seqs).toEqual([3, 4, 5]);
    expect(session.sequence_state.next_seq_to_process).toBe(7);

    for (const staleSeq of [3, 4, 5]) {
      await expect(sequencer.submitEvent(makeLogin({ seq: staleSeq }))).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.STALE_SEQ,
      });
    }
  });

  it('does not allow SESSION_END to bypass earlier missing events and marks ENDED only after earlier events complete', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog, repositories } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    // SESSION_END (seq 4) arrives before seq 3
    const endPromise = sequencer.submitEvent(makeSessionEnd({ seq: 4 }));
    await vi.advanceTimersByTimeAsync(50);

    // Session MUST still be ACTIVE while waiting for seq 3
    let session = await repositories.sessions.findBySessionId('S-014');
    expect(session.status).toBe(SESSION_STATUS.ACTIVE);
    expect(executionLog.map((e) => e.seq)).toEqual([2]);

    // Deliver seq 3 before timeout
    const r3 = await sequencer.submitEvent(makeTransfer({ seq: 3 }));
    const endRes = await endPromise;

    expect(r3.statusCode).toBe(200);
    expect(endRes.statusCode).toBe(200);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);

    session = await repositories.sessions.findBySessionId('S-014');
    expect(session.status).toBe(SESSION_STATUS.ENDED);
  });

  it('joins duplicate buffered event to existing operation and rejects payload mismatch on buffered event', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    const evt4 = makeTransfer({ seq: 4, amount: 15000 });
    const p4a = sequencer.submitEvent(evt4);
    await vi.advanceTimersByTimeAsync(50);

    // Duplicate buffered event with identical payload joins waiter
    const p4b = sequencer.submitEvent(makeTransfer({ seq: 4, amount: 15000 }));
    await vi.advanceTimersByTimeAsync(50);

    // Duplicate buffered event with DIFFERENT payload immediately gets 409 PAYLOAD_MISMATCH
    await expect(
      sequencer.submitEvent(makeTransfer({ seq: 4, amount: 99999 }))
    ).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.PAYLOAD_MISMATCH,
    });

    // Deliver seq 3 -> event 4 executes ONCE and both waiters receive exact response
    await sequencer.submitEvent(makeSimSwap({ seq: 3 }));
    const [r4a, r4b] = await Promise.all([p4a, p4b]);

    expect(r4a.body).toEqual(r4b.body);
    expect(executionLog.filter((e) => e.seq === 4)).toHaveLength(1);
  });

  it('replays duplicate processed events and rejects conflicting payloads with 409 PAYLOAD_MISMATCH', async () => {
    const { sequencer, executionLog } = await setup();

    const evt2 = makeTransfer({ seq: 2, amount: 12000 });
    const first = await sequencer.submitEvent(evt2);
    const replay = await sequencer.submitEvent(makeTransfer({ seq: 2, amount: 12000 }));

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.statusCode).toBe(first.statusCode);
    expect(replay.body).toEqual(first.body);
    expect(executionLog.filter((e) => e.seq === 2)).toHaveLength(1);

    await expect(
      sequencer.submitEvent(makeTransfer({ seq: 2, amount: 12001 }))
    ).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.PAYLOAD_MISMATCH,
    });
  });

  it('consumes sequence and replays 422 COMPILATION_FAILED on RULES_UPDATE, but never stores/consumes 501 placeholders', async () => {
    const { sequencer, repositories } = await setup({
      processOrderedEvent: async (event) => {
        if (event.type === 'RULES_UPDATE') {
          return {
            statusCode: 422,
            body: { error: ERROR_CODES.COMPILATION_FAILED },
          };
        }
        return {
          statusCode: 501,
          body: {
            error: ERROR_CODES.NOT_IMPLEMENTED,
            placeholder: true,
            message: 'Unimplemented placeholder',
          },
        };
      },
    });

    const rulesEvt = makeRulesUpdate({ seq: 2 });
    const r2 = await sequencer.submitEvent(rulesEvt);
    expect(r2.statusCode).toBe(422);
    expect(r2.body).toEqual({ error: 'COMPILATION_FAILED' });

    // Sequence 2 consumed; duplicate replays 422
    const sessionAfterRules = await repositories.sessions.findBySessionId('S-014');
    expect(sessionAfterRules.sequence_state.next_seq_to_process).toBe(3);

    const replay422 = await sequencer.submitEvent(rulesEvt);
    expect(replay422.replayed).toBe(true);
    expect(replay422.statusCode).toBe(422);

    // 501 placeholder must NOT store response or advance sequence
    const r3 = await sequencer.submitEvent(makeTransfer({ seq: 3 }));
    expect(r3.statusCode).toBe(501);
    expect(r3.body.placeholder).toBe(true);

    const sessionAfter501 = await repositories.sessions.findBySessionId('S-014');
    expect(sessionAfter501.sequence_state.next_seq_to_process).toBe(3);
    expect(await repositories.responses.findBySessionAndSeq('S-014', 3)).toBeNull();

    // Retrying the same 501 event must still return 501 cleanly without hanging
    const r3Retry = await sequencer.submitEvent(makeTransfer({ seq: 3 }));
    expect(r3Retry.statusCode).toBe(501);
    expect(r3Retry.body.placeholder).toBe(true);
  });

  it('passes authoritative context.session (config, status, sequence_state) to processOrderedEvent without redundant DB lookups', async () => {
    const observedContexts = [];

    const { sequencer, repositories } = await setup({
      processOrderedEvent: async (event, context) => {
        observedContexts.push({
          seq: event.seq,
          sessionId: context.sessionId,
          contextSeq: context.seq,
          hasPayloadHash: typeof context.payloadHash === 'string' && context.payloadHash.length > 0,
          session: structuredClone({
            session_id: context.session?.session_id,
            status: context.session?.status,
            config: context.session?.config,
            sequence_state: context.session?.sequence_state,
          }),
        });

        // Mutating context.session must not corrupt sequencer state
        if (context.session?.config) {
          context.session.config.hold_capacity_per_hour = 9999;
        }

        return {
          statusCode: 200,
          body: {
            decision: event.type === 'TRANSFER' ? 'APPROVE' : 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
          },
        };
      },
    });

    const findSpy = vi.spyOn(repositories.sessions, 'findBySessionId');

    await sequencer.submitEvent(makeLogin({ seq: 2 }));
    await sequencer.submitEvent(makeTransfer({ seq: 3 }));
    await sequencer.submitEvent(makeSessionEnd({ seq: 4 }));

    // Session document should be hydrated once on first event and NOT re-queried on every subsequent event
    expect(findSpy).toHaveBeenCalledTimes(1);

    expect(observedContexts).toHaveLength(3);
    expect(observedContexts[0]).toMatchObject({
      seq: 2,
      sessionId: 'S-014',
      contextSeq: 2,
      hasPayloadHash: true,
      session: {
        session_id: 'S-014',
        status: SESSION_STATUS.ACTIVE,
        config: {
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
        },
        sequence_state: {
          last_processed_seq: 1,
          next_seq_to_process: 2,
          skipped_seqs: [],
        },
      },
    });

    // Second event sees updated sequence_state and uncorrupted hold_capacity_per_hour
    expect(observedContexts[1].session.config.hold_capacity_per_hour).toBe(5);
    expect(observedContexts[1].session.sequence_state.last_processed_seq).toBe(2);
    expect(observedContexts[1].session.sequence_state.next_seq_to_process).toBe(3);

    // Third event (SESSION_END) sees seq 3 as last_processed_seq before ending
    expect(observedContexts[2].session.sequence_state.last_processed_seq).toBe(3);
    expect(observedContexts[2].session.sequence_state.next_seq_to_process).toBe(4);
  });

  it('handles chained gaps (4 and 6 buffered while 3 and 5 missing: 3 fills first gap, fresh 1500ms timer skips 5 and drains 6)', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog, repositories } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    // Seq 4 arrives first (missing 3) -> starts 1500ms gap timer for seq 3
    const p4 = sequencer.submitEvent(makeTransfer({ seq: 4, amount: 11000 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(sequencer.getSessionState('S-014').bufferedSeqs).toEqual([4]);
    expect(sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(true);

    // Seq 6 arrives while 3 and 5 are both missing -> buffered without resetting seq 3 timer
    const p6 = sequencer.submitEvent(makeTransfer({ seq: 6, amount: 12000 }));
    await vi.advanceTimersByTimeAsync(400);
    expect(sequencer.getSessionState('S-014').bufferedSeqs).toEqual([4, 6]);
    expect(executionLog.map((e) => e.seq)).toEqual([2]);

    // Seq 3 arrives at t=500ms -> drains 3 and 4, then starts a FRESH 1500ms timer for missing seq 5
    const r3 = await sequencer.submitEvent(makeSimSwap({ seq: 3 }));
    const r4 = await p4;

    expect(r3.statusCode).toBe(200);
    expect(r4.statusCode).toBe(200);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);

    const midState = sequencer.getSessionState('S-014');
    expect(midState.nextSeqToProcess).toBe(5);
    expect(midState.bufferedSeqs).toEqual([6]);
    expect(midState.hasActiveGapTimer).toBe(true);

    // Advancing 1400ms must NOT expire the fresh 1500ms timer for seq 5 yet
    await vi.advanceTimersByTimeAsync(1400);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4]);

    // Advancing another 105ms expires seq 5's timer -> skips 5 and drains 6
    await vi.advanceTimersByTimeAsync(105);
    const r6 = await p6;

    expect(r6.statusCode).toBe(200);
    expect(r6.body.processed_seq).toBe(6);
    expect(executionLog.map((e) => e.seq)).toEqual([2, 3, 4, 6]);

    const session = await repositories.sessions.findBySessionId('S-014');
    expect(session.sequence_state.next_seq_to_process).toBe(7);
    expect(session.sequence_state.skipped_seqs).toEqual([5]);
    expect(sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(false);

    // Late arrival of dropped seq 5 must return 409 STALE_SEQ
    await expect(sequencer.submitEvent(makeLogin({ seq: 5 }))).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.STALE_SEQ,
    });
  });

  it('holds SESSION_END until gap timeout expires when an earlier event never arrives, then skips missing seq and marks ENDED', async () => {
    vi.useFakeTimers();
    const { sequencer, executionLog, repositories } = await setup();

    await sequencer.submitEvent(makeLogin({ seq: 2 }));

    // SESSION_END (seq 4) arrives while seq 3 is permanently dropped
    const endPromise = sequencer.submitEvent(makeSessionEnd({ seq: 4 }));

    await vi.advanceTimersByTimeAsync(1499);
    let session = await repositories.sessions.findBySessionId('S-014');
    expect(session.status).toBe(SESSION_STATUS.ACTIVE);
    expect(executionLog.map((e) => e.seq)).toEqual([2]);

    // At 1500ms, seq 3 is skipped and SESSION_END (seq 4) executes and marks session ENDED
    await vi.advanceTimersByTimeAsync(2);
    const endRes = await endPromise;

    expect(endRes.statusCode).toBe(200);
    expect(endRes.body.decision).toBe('ACK');
    expect(executionLog.map((e) => e.seq)).toEqual([2, 4]);

    session = await repositories.sessions.findBySessionId('S-014');
    expect(session.status).toBe(SESSION_STATUS.ENDED);
    expect(session.sequence_state.skipped_seqs).toEqual([3]);
    expect(session.sequence_state.next_seq_to_process).toBe(5);
    expect(session.sequence_state.last_processed_seq).toBe(4);
    expect(sequencer.getSessionState('S-014').hasActiveGapTimer).toBe(false);

    // Late dropped seq 3 returns 409 STALE_SEQ
    await expect(sequencer.submitEvent(makeSimSwap({ seq: 3 }))).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.STALE_SEQ,
    });
  });
});
