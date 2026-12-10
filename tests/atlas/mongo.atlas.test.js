import dotenv from 'dotenv';
import { describe, it, expect, afterAll } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createMongoDatabase } from '../../src/db/mongo.js';
import { createLogger } from '../../src/utils/logger.js';

dotenv.config({ quiet: true });

const atlasTestsEnabled =
  process.env.RUN_ATLAS_TESTS === 'true' && Boolean(process.env.MONGODB_URI?.trim());

describe.skipIf(!atlasTestsEnabled)('MongoDB Atlas live connectivity (requires live Atlas)', () => {
  const logger = createLogger({ level: 'silent' });
  let database = null;

  afterAll(async () => {
    if (database) {
      await database.close();
    }
  });

  it('connects to MongoDB Atlas, passes startup ping verification, and disconnects cleanly', async () => {
    const config = loadConfig();
    database = createMongoDatabase({ config: config.mongo, logger });

    const db = await database.connect();
    expect(database.isConnected()).toBe(true);
    expect(db.databaseName).toBe(config.mongo.dbName);

    const pingOk = await database.verifyConnection();
    expect(pingOk).toBe(true);

    await database.close();
    expect(database.isConnected()).toBe(false);
  }, 20000);
});
