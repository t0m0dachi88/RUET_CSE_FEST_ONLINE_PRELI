import { describe, it, expect, vi } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import { makeSessionStart, makeSessionEnd } from '../helpers/eventFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { SESSION_STATUS, COLLECTIONS } from '../../src/repositories/collections.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Session management module (Sprint 2)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  async function setup({ ruleEngineAdapter = null } = {}) {
    const mongo = createInMemoryMongo();
    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      ruleEngineAdapter,
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    return { mongo, ...core };
  }

  it('creates a session, persists config & ruleset metadata, and initializes opening balances', async () => {
    const { sessionService, repositories } = await setup();
    const startEvent = makeSessionStart();

    const result = await sessionService.startSession(startEvent);

    expect(result.statusCode).toBe(200);
    expect(result.replayed).toBe(false);
    expect(result.body).toEqual({
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    });

    const session = await sessionService.getSession('S-014');
    expect(session).not.toBeNull();
    expect(session.status).toBe(SESSION_STATUS.ACTIVE);
    expect(session.config.hold_capacity_per_hour).toBe(5);
    expect(session.config.gap_timeout_ms).toBe(1500);
    expect(session.ruleset_metadata.version).toBe('R-1');
    expect(session.ruleset_metadata.rule_count).toBe(1);
    expect(session.sequence_state).toEqual({
      last_processed_seq: 1,
      next_expected_seq: 2,
      next_seq_to_process: 2,
      gap_deadline_at: null,
      skipped_seqs: [],
    });

    const accounts = await sessionService.getSessionAccounts('S-014');
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({
      session_id: 'S-014',
      account_id: 'A-113',
      customer_id: 'C-113',
      opening_balance: 80000,
      balance: 80000,
    });
    expect(accounts[1]).toMatchObject({
      session_id: 'S-014',
      account_id: 'A-200',
      customer_id: 'C-200',
      opening_balance: 45000,
      balance: 45000,
    });

    const storedEvent = await repositories.events.findBySessionAndSeq('S-014', 1);
    expect(storedEvent.status).toBe('PROCESSED');
    expect(storedEvent.payload).toEqual(startEvent);
  });

  it('keeps multiple independent sessions completely isolated even with identical account IDs', async () => {
    const { sessionService } = await setup();

    await sessionService.startSession(
      makeSessionStart({
        session_id: 'S-ALPHA',
        config: {
          accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 10000 }],
        },
      })
    );
    await sessionService.startSession(
      makeSessionStart({
        session_id: 'S-BETA',
        config: {
          accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 95000 }],
        },
      })
    );

    await sessionService.endSession(makeSessionEnd({ session_id: 'S-ALPHA', seq: 2 }));

    expect(await sessionService.getSessionStatus('S-ALPHA')).toBe(SESSION_STATUS.ENDED);
    expect(await sessionService.getSessionStatus('S-BETA')).toBe(SESSION_STATUS.ACTIVE);

    const alphaAccount = await sessionService.getAccount('S-ALPHA', 'A-113');
    const betaAccount = await sessionService.getAccount('S-BETA', 'A-113');
    expect(alphaAccount.balance).toBe(10000);
    expect(betaAccount.balance).toBe(95000);
  });

  it('supports session lookup and throws 400 UNKNOWN_SESSION for missing sessions', async () => {
    const { sessionService } = await setup();

    expect(await sessionService.getSession('S-MISSING')).toBeNull();
    expect(await sessionService.getSessionStatus('S-MISSING')).toBeNull();

    await expect(sessionService.requireSession('S-MISSING')).rejects.toMatchObject({
      statusCode: 400,
      code: ERROR_CODES.UNKNOWN_SESSION,
    });

    await expect(
      sessionService.endSession(makeSessionEnd({ session_id: 'S-MISSING' }))
    ).rejects.toMatchObject({
      statusCode: 400,
      code: ERROR_CODES.UNKNOWN_SESSION,
    });
  });

  it('ends an active session cleanly and replays duplicate SESSION_END identically', async () => {
    const { sessionService } = await setup();
    await sessionService.startSession(makeSessionStart());

    const endEvent = makeSessionEnd({ seq: 7 });
    const first = await sessionService.endSession(endEvent);
    expect(first.statusCode).toBe(200);
    expect(first.replayed).toBe(false);
    expect(await sessionService.getSessionStatus('S-014')).toBe(SESSION_STATUS.ENDED);

    const replay = await sessionService.endSession(endEvent);
    expect(replay.statusCode).toBe(200);
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual(first.body);
  });

  it('handles duplicate SESSION_START with exact replay and rejects payload mismatch with 409', async () => {
    const { sessionService, mongo } = await setup();
    const startEvent = makeSessionStart();

    const first = await sessionService.startSession(startEvent);
    expect(first.replayed).toBe(false);

    // Same payload with reordered keys -> exact replay
    const reorderedDuplicate = {
      config: startEvent.config,
      type: startEvent.type,
      received_at: startEvent.received_at,
      ts: startEvent.ts,
      seq: startEvent.seq,
      session_id: startEvent.session_id,
    };
    const second = await sessionService.startSession(reorderedDuplicate);
    expect(second.replayed).toBe(true);
    expect(second.statusCode).toBe(200);
    expect(second.body).toEqual(first.body);

    // Still only 1 session and 2 accounts in DB
    expect(mongo.getAllDocuments(COLLECTIONS.SESSIONS)).toHaveLength(1);
    expect(mongo.getAllDocuments(COLLECTIONS.ACCOUNTS)).toHaveLength(2);

    // Different payload for same (session_id, seq=1) -> 409 PAYLOAD_MISMATCH
    const mismatched = makeSessionStart({
      config: { hold_capacity_per_hour: 99 },
    });
    await expect(sessionService.startSession(mismatched)).rejects.toMatchObject({
      statusCode: 409,
      code: ERROR_CODES.PAYLOAD_MISMATCH,
    });
  });

  it('handles concurrent duplicate SESSION_START safely without creating duplicate records', async () => {
    const { sessionService, mongo } = await setup();
    const startEvent = makeSessionStart();

    const [r1, r2] = await Promise.all([
      sessionService.startSession(startEvent),
      sessionService.startSession(startEvent),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r1.body).toEqual(r2.body);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    expect(mongo.getAllDocuments(COLLECTIONS.SESSIONS)).toHaveLength(1);
    expect(mongo.getAllDocuments(COLLECTIONS.ACCOUNTS)).toHaveLength(2);
    expect(mongo.getAllDocuments(COLLECTIONS.EVENTS)).toHaveLength(1);
    expect(mongo.getAllDocuments(COLLECTIONS.RESPONSES)).toHaveLength(1);
  });

  it('rolls back entire transaction when account initialization fails mid-SESSION_START', async () => {
    const { sessionService, mongo } = await setup();

    // Inject failure during accounts bulk insert (after session doc is written in the transaction)
    mongo.injectFailure(COLLECTIONS.ACCOUNTS, 'insertMany', () => {
      throw new Error('Simulated Atlas write failure during account init');
    });

    await expect(sessionService.startSession(makeSessionStart())).rejects.toThrow(
      /Simulated Atlas write failure/
    );

    // Atomic rollback: zero partial documents committed across all four collections
    expect(mongo.getAllDocuments(COLLECTIONS.SESSIONS)).toHaveLength(0);
    expect(mongo.getAllDocuments(COLLECTIONS.ACCOUNTS)).toHaveLength(0);
    expect(mongo.getAllDocuments(COLLECTIONS.EVENTS)).toHaveLength(0);
    expect(mongo.getAllDocuments(COLLECTIONS.RESPONSES)).toHaveLength(0);
  });

  it('uses an injected test-double Rule Engine adapter without hardcoding final AST contracts', async () => {
    const mockRuleAdapter = {
      activateRuleset: vi.fn().mockResolvedValue({ ok: false, error: 'COMPILATION_FAILED' }),
    };

    const { sessionService } = await setup({ ruleEngineAdapter: mockRuleAdapter });
    const startEvent = makeSessionStart();

    // Per Rule Language §1.8: failed compilation still creates session/accounts, stores 422 for replay
    const res = await sessionService.startSession(startEvent);
    expect(mockRuleAdapter.activateRuleset).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: ERROR_CODES.COMPILATION_FAILED });

    const session = await sessionService.getSession('S-014');
    expect(session).not.toBeNull();
    expect(session.ruleset_metadata.compiled).toBe(false);

    // Duplicate of failed SESSION_START replays exact 422
    const replay = await sessionService.startSession(startEvent);
    expect(replay.replayed).toBe(true);
    expect(replay.statusCode).toBe(422);
    expect(replay.body).toEqual({ error: ERROR_CODES.COMPILATION_FAILED });
  });
});
