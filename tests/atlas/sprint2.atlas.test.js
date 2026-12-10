import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createMongoDatabase } from '../../src/db/mongo.js';
import { createCoreServices } from '../../src/services/index.js';
import { COLLECTIONS, isDuplicateKeyError } from '../../src/repositories/collections.js';
import { createLogger } from '../../src/utils/logger.js';
import { makeSessionStart, makeSessionEnd } from '../helpers/eventFixtures.js';

dotenv.config({ quiet: true });

const atlasTestsEnabled =
  process.env.RUN_ATLAS_TESTS === 'true' && Boolean(process.env.MONGODB_URI?.trim());

describe.skipIf(!atlasTestsEnabled)(
  'Sprint 2 MongoDB Atlas integration (requires RUN_ATLAS_TESTS=true)',
  () => {
    const logger = createLogger({ level: 'silent' });
    const runId = `atlas-s2-${crypto.randomBytes(4).toString('hex')}`;
    let database = null;
    let core = null;

    beforeAll(async () => {
      const config = loadConfig();
      database = createMongoDatabase({ config: config.mongo, logger });
      await database.connect();
      core = createCoreServices({
        db: database.getDb(),
        client: database.getClient(),
        logger,
      });
      await core.repositories.ensureAllIndexes();
    }, 20000);

    afterAll(async () => {
      if (database?.isConnected()) {
        const db = database.getDb();
        await Promise.all(
          Object.values(COLLECTIONS).map((name) =>
            db.collection(name).deleteMany({ session_id: { $regex: `^${runId}` } })
          )
        );
        await database.close();
      }
    });

    it('enforces unique indexes and completes transactional SESSION_START and SESSION_END on Atlas', async () => {
      const sessionId = `${runId}-main`;
      const startEvent = makeSessionStart({ session_id: sessionId });
      const endEvent = makeSessionEnd({ session_id: sessionId, seq: 2 });

      const startRes = await core.sessionService.startSession(startEvent);
      expect(startRes.statusCode).toBe(200);

      // Duplicate account insert in same session must trigger real Atlas E11000
      await expect(
        core.repositories.accounts.insertManyForSession(sessionId, [
          { account_id: 'A-113', customer_id: 'C-113', balance: 1000 },
        ])
      ).rejects.toSatisfy(isDuplicateKeyError);

      const endRes = await core.sessionService.endSession(endEvent);
      expect(endRes.statusCode).toBe(200);
      expect(await core.sessionService.getSessionStatus(sessionId)).toBe('ENDED');
    }, 20000);
  }
);
