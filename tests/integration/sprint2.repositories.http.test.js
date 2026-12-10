import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createCoreServices } from '../../src/services/index.js';
import { createLogger } from '../../src/utils/logger.js';
import {
  COLLECTIONS,
  EVENT_STATUS,
  SESSION_STATUS,
  isDuplicateKeyError,
} from '../../src/repositories/collections.js';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import {
  makeSessionStart,
  makeSessionEnd,
  makeLogin,
  makeTransfer,
  makeBillPay,
} from '../helpers/eventFixtures.js';

describe('Sprint 2 MongoDB unique indexes & Express /decide integration (offline)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  async function buildTestRuntime() {
    const mongo = createInMemoryMongo();
    const services = createCoreServices({
      db: mongo.db,
      client: mongo.client,
      logger: silentLogger,
    });
    await services.repositories.ensureAllIndexes();

    const app = createApp({
      config: { jsonBodyLimit: '1mb' },
      logger: silentLogger,
      db: mongo.db,
      services,
    });

    return { mongo, services, app };
  }

  describe('MongoDB unique index enforcement across all 4 collections', () => {
    it('creates required unique indexes and rejects duplicate keys with E11000', async () => {
      const { mongo, services } = await buildTestRuntime();
      const { sessions, accounts, events, responses } = services.repositories;

      // Verify unique index definitions registered on every collection
      expect(mongo.getIndexes(COLLECTIONS.SESSIONS)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: { session_id: 1 }, unique: true }),
        ])
      );
      expect(mongo.getIndexes(COLLECTIONS.ACCOUNTS)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: { session_id: 1, account_id: 1 }, unique: true }),
        ])
      );
      expect(mongo.getIndexes(COLLECTIONS.EVENTS)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: { session_id: 1, seq: 1 }, unique: true }),
        ])
      );
      expect(mongo.getIndexes(COLLECTIONS.RESPONSES)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: { session_id: 1, seq: 1 }, unique: true }),
        ])
      );

      // 1. Duplicate session_id rejected
      const baseSession = {
        session_id: 'S-UNIQ',
        status: SESSION_STATUS.ACTIVE,
        config: {
          night_start: '2026-12-10T22:30:00+06:00',
          night_end: '2026-12-11T04:00:00+06:00',
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
        },
        started_at: new Date('2026-12-10T16:30:00Z'),
      };
      await sessions.create(baseSession);
      await expect(sessions.create(baseSession)).rejects.toSatisfy(isDuplicateKeyError);

      // 2. Duplicate (session_id, account_id) rejected, but same account_id in another session allowed
      await accounts.insertManyForSession('S-UNIQ', [
        { account_id: 'A-113', customer_id: 'C-113', balance: 5000 },
      ]);
      await expect(
        accounts.insertManyForSession('S-UNIQ', [
          { account_id: 'A-113', customer_id: 'C-113', balance: 5000 },
        ])
      ).rejects.toSatisfy(isDuplicateKeyError);
      await expect(
        accounts.insertManyForSession('S-OTHER', [
          { account_id: 'A-113', customer_id: 'C-113', balance: 9000 },
        ])
      ).resolves.toHaveLength(1);

      // 3. Duplicate (session_id, seq) in events rejected
      const evt = makeLogin({ session_id: 'S-UNIQ', seq: 2 });
      const evtDoc = {
        session_id: 'S-UNIQ',
        seq: 2,
        type: 'LOGIN',
        ts: evt.ts,
        ts_date: new Date('2026-12-10T16:40:00Z'),
        received_at: evt.received_at,
        status: EVENT_STATUS.PENDING,
        payload_hash: 'hash-1',
        payload: evt,
      };
      await events.insert(evtDoc);
      await expect(events.insert(evtDoc)).rejects.toSatisfy(isDuplicateKeyError);

      // 4. Duplicate (session_id, seq) in responses rejected
      const respDoc = {
        session_id: 'S-UNIQ',
        seq: 2,
        payload_hash: 'hash-1',
        status_code: 200,
        body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
      };
      await responses.insert(respDoc);
      await expect(responses.insert(respDoc)).rejects.toSatisfy(isDuplicateKeyError);
    });
  });

  describe('POST /decide HTTP integration with Sprint 2 services', () => {
    it('executes SESSION_START and SESSION_END over HTTP, replays duplicates, and rejects payload mismatch', async () => {
      const { app } = await buildTestRuntime();
      const start = makeSessionStart();

      const startRes = await request(app).post('/decide').send(start);
      expect(startRes.status).toBe(200);
      expect(startRes.body).toEqual({
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
      });

      // Duplicate SESSION_START returns exact ACK
      const dupStartRes = await request(app).post('/decide').send(start);
      expect(dupStartRes.status).toBe(200);
      expect(dupStartRes.body).toEqual(startRes.body);

      // Conflicting SESSION_START returns 409 PAYLOAD_MISMATCH
      const mismatchRes = await request(app)
        .post('/decide')
        .send(makeSessionStart({ config: { gap_timeout_ms: 2500 } }));
      expect(mismatchRes.status).toBe(409);
      expect(mismatchRes.body).toEqual({ error: 'PAYLOAD_MISMATCH' });

      // SESSION_END returns 200 ACK (contiguous seq 2 after SESSION_START seq 1)
      const endRes = await request(app).post('/decide').send(makeSessionEnd({ seq: 2 }));
      expect(endRes.status).toBe(200);
      expect(endRes.body).toEqual({
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
      });
    });

    it('returns exact official 400 error codes over HTTP for invalid payloads, sessions, and accounts', async () => {
      const { app } = await buildTestRuntime();
      await request(app).post('/decide').send(makeSessionStart()).expect(200);

      // 400 MISSING_FIELD
      const missingFieldPayload = makeLogin();
      delete missingFieldPayload.device_id;
      const missingRes = await request(app).post('/decide').send(missingFieldPayload);
      expect(missingRes.status).toBe(400);
      expect(missingRes.body).toEqual({ error: 'MISSING_FIELD' });

      // 400 UNKNOWN_TYPE
      const unknownTypeRes = await request(app)
        .post('/decide')
        .send(makeLogin({ type: 'CRYPTO_WITHDRAW' }));
      expect(unknownTypeRes.status).toBe(400);
      expect(unknownTypeRes.body).toEqual({ error: 'UNKNOWN_TYPE' });

      // 400 INVALID_FIELD (negative amount)
      const invalidAmountRes = await request(app)
        .post('/decide')
        .send(makeTransfer({ amount: -10 }));
      expect(invalidAmountRes.status).toBe(400);
      expect(invalidAmountRes.body).toEqual({ error: 'INVALID_FIELD' });

      // 400 UNKNOWN_SESSION
      const unknownSessionRes = await request(app)
        .post('/decide')
        .send(makeLogin({ session_id: 'S-NO-SUCH-NIGHT' }));
      expect(unknownSessionRes.status).toBe(400);
      expect(unknownSessionRes.body).toEqual({ error: 'UNKNOWN_SESSION' });

      // 400 UNKNOWN_ACCOUNT (source account)
      const unknownAccountRes = await request(app)
        .post('/decide')
        .send(makeBillPay({ account_id: 'A-UNKNOWN' }));
      expect(unknownAccountRes.status).toBe(400);
      expect(unknownAccountRes.body).toEqual({ error: 'UNKNOWN_ACCOUNT' });

      // 400 UNKNOWN_ACCOUNT (INTERNAL transfer counterparty not in config.accounts)
      const unknownInternalDestRes = await request(app)
        .post('/decide')
        .send(
          makeTransfer({
            rail: 'INTERNAL',
            counterparty: {
              account_id: 'A-NOT-IN-NIGHT',
              bank: 'Byte City Bank',
              name: 'Other',
              first_seen: null,
            },
          })
        );
      expect(unknownInternalDestRes.status).toBe(400);
      expect(unknownInternalDestRes.body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
    });

    it('clearly returns 501 NOT_IMPLEMENTED placeholder for valid Sprint 3+ event execution', async () => {
      const { app } = await buildTestRuntime();
      await request(app).post('/decide').send(makeSessionStart()).expect(200);

      const transferRes = await request(app).post('/decide').send(makeTransfer());
      expect(transferRes.status).toBe(501);
      expect(transferRes.body).toMatchObject({
        error: 'NOT_IMPLEMENTED',
        placeholder: true,
      });
    });
  });
});
