import { describe, it, expect } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import { makeLogin, makeTransfer } from '../helpers/eventFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { hashPayload, canonicalizeJson } from '../../src/utils/hash.js';
import { EVENT_STATUS, COLLECTIONS } from '../../src/repositories/collections.js';
import { IDEMPOTENCY_OUTCOMES } from '../../src/modules/idempotency/index.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

describe('Event persistence & Idempotency foundation (Sprint 2)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  async function setup() {
    const mongo = createInMemoryMongo();
    const core = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      logger: silentLogger,
    });
    await core.repositories.ensureAllIndexes();
    return { mongo, ...core };
  }

  describe('Canonical payload hashing', () => {
    it('produces identical SHA-256 digests regardless of nested JSON key order', () => {
      const a = {
        session_id: 'S-014',
        seq: 6,
        customer: { id: 'C-113', segment: 'SALARIED' },
        memo: null,
      };
      const b = {
        memo: null,
        customer: { segment: 'SALARIED', id: 'C-113' },
        seq: 6,
        session_id: 'S-014',
      };

      expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
      expect(hashPayload(a)).toBe(hashPayload(b));
      expect(hashPayload(a)).toHaveLength(64);
    });

    it('produces different hashes when any field or value differs', () => {
      const e1 = makeTransfer({ amount: 15000 });
      const e2 = makeTransfer({ amount: 15001 });
      expect(hashPayload(e1)).not.toBe(hashPayload(e2));
    });
  });

  describe('Event persistence & Feature-Engine-ready history boundary', () => {
    it('distinguishes PENDING and PROCESSED events and excludes PENDING from processed history', async () => {
      const { eventPersistenceService } = await setup();

      const login1 = makeLogin({ seq: 2, ts: '2026-12-10T22:40:00+06:00' });
      const login2 = makeLogin({ seq: 3, ts: '2026-12-10T22:45:00+06:00' });
      const transfer = makeTransfer({ seq: 4, ts: '2026-12-10T22:50:00+06:00' });

      await eventPersistenceService.persistProcessedEvent(login1);
      await eventPersistenceService.persistPendingEvent(login2);
      await eventPersistenceService.persistProcessedEvent(transfer);

      const processedHistory = await eventPersistenceService.getProcessedHistory('S-014');
      expect(processedHistory.map((e) => e.seq)).toEqual([2, 4]);
      expect(processedHistory.every((e) => e.status === EVENT_STATUS.PROCESSED)).toBe(true);
      // Original payload preserved verbatim
      expect(processedHistory[1].payload).toEqual(transfer);

      const pending = await eventPersistenceService.getPendingEvents('S-014');
      expect(pending.map((e) => e.seq)).toEqual([3]);

      // Once marked processed, seq 3 appears in processed history in seq order
      await eventPersistenceService.markEventProcessed('S-014', 3);
      const updatedHistory = await eventPersistenceService.getProcessedHistory('S-014');
      expect(updatedHistory.map((e) => e.seq)).toEqual([2, 3, 4]);
    });

    it('rejects invalid events before persistence so invalid data never enters history', async () => {
      const { eventPersistenceService, mongo } = await setup();
      const invalidTransfer = makeTransfer({ amount: -50 });

      await expect(
        eventPersistenceService.persistPendingEvent(invalidTransfer)
      ).rejects.toMatchObject({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
      });

      expect(mongo.getAllDocuments(COLLECTIONS.EVENTS)).toHaveLength(0);
    });
  });

  describe('Idempotency reservation, replay, mismatch, and concurrency', () => {
    it('reserves once, stores exact response, replays identical duplicates, and rejects payload mismatch', async () => {
      const { idempotencyService } = await setup();
      const event = makeTransfer({ seq: 6 });

      const reservation = await idempotencyService.reserveSlot(event);
      expect(reservation.outcome).toBe(IDEMPOTENCY_OUTCOMES.RESERVED);

      const exactResponseBody = {
        decision: 'HOLD',
        reason_codes: ['ACCOUNT_TAKEOVER'],
        matched_rules: ['R-ATO-03'],
        actions: [],
        balance_after: 65000,
        facts: { 'counterparty.is_new': true },
        explanation: 'Stored exact test response',
      };

      await idempotencyService.completeSlot({
        sessionId: event.session_id,
        seq: event.seq,
        payloadHash: reservation.payloadHash,
        statusCode: 200,
        body: exactResponseBody,
      });

      // Exact stored-response retrieval
      const stored = await idempotencyService.getStoredResponse('S-014', 6);
      expect(stored).toMatchObject({
        statusCode: 200,
        body: exactResponseBody,
      });

      // Duplicate delivery with same payload -> REPLAY
      const duplicate = await idempotencyService.reserveSlot(makeTransfer({ seq: 6 }));
      expect(duplicate.outcome).toBe(IDEMPOTENCY_OUTCOMES.REPLAY);
      expect(duplicate.response).toEqual({
        statusCode: 200,
        body: exactResponseBody,
      });

      // Same (session_id, seq) with different payload -> 409 PAYLOAD_MISMATCH
      await expect(
        idempotencyService.reserveSlot(makeTransfer({ seq: 6, amount: 99999 }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
      });
    });

    it('detects payload mismatch even while the original event is still PENDING', async () => {
      const { idempotencyService } = await setup();
      await idempotencyService.reserveSlot(makeTransfer({ seq: 6, amount: 15000 }));

      await expect(
        idempotencyService.reserveSlot(makeTransfer({ seq: 6, amount: 25000 }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: ERROR_CODES.PAYLOAD_MISMATCH,
      });
    });

    it('allows only ONE concurrent duplicate reservation to win and coordinates waiters cleanly', async () => {
      const { idempotencyService, mongo } = await setup();
      const event = makeTransfer({ seq: 6 });

      // Fire 5 concurrent duplicate reservation attempts for the exact same (session_id, seq)
      const results = await Promise.all([
        idempotencyService.reserveSlot(event),
        idempotencyService.reserveSlot(event),
        idempotencyService.reserveSlot(event),
        idempotencyService.reserveSlot(event),
        idempotencyService.reserveSlot(event),
      ]);

      const winners = results.filter((r) => r.outcome === IDEMPOTENCY_OUTCOMES.RESERVED);
      const pendingDuplicates = results.filter(
        (r) => r.outcome === IDEMPOTENCY_OUTCOMES.PENDING_DUPLICATE
      );

      // Strictly 1 reservation winner; financial effects can never run twice
      expect(winners).toHaveLength(1);
      expect(pendingDuplicates).toHaveLength(4);
      expect(mongo.getAllDocuments(COLLECTIONS.EVENTS)).toHaveLength(1);

      // Pending duplicates wait via coordinator interface without inventing a fake HTTP response
      const waiterPromises = pendingDuplicates.map((dup) => dup.waitForResponse({ timeoutMs: 2000 }));

      const finalBody = {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: 65000,
        explanation: 'Approved once',
      };

      await idempotencyService.completeSlot({
        sessionId: 'S-014',
        seq: 6,
        payloadHash: winners[0].payloadHash,
        statusCode: 200,
        body: finalBody,
      });

      const awaitedResponses = await Promise.all(waiterPromises);
      for (const resp of awaitedResponses) {
        expect(resp).toEqual({ statusCode: 200, body: finalBody });
      }
    });
  });
});
