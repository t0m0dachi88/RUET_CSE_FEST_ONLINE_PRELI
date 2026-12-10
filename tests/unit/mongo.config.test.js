import { describe, it, expect, vi } from 'vitest';
import { loadConfig, redactMongoUri } from '../../src/config/env.js';
import { buildMongoClientOptions, createMongoDatabase } from '../../src/db/mongo.js';
import { createLogger } from '../../src/utils/logger.js';
import { ERROR_CODES } from '../../src/utils/errors.js';

describe('MongoDB configuration & connection lifecycle (offline)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  describe('Environment configuration', () => {
    it('loads valid MongoDB Atlas configuration from environment variables', () => {
      const config = loadConfig({
        rawEnv: {
          NODE_ENV: 'production',
          HOST: '127.0.0.1',
          PORT: '8080',
          LOG_LEVEL: 'info',
          MONGODB_URI: 'mongodb+srv://user:secret@cluster0.example.mongodb.net/?retryWrites=true',
          MONGODB_DB_NAME: 'night_watch_prod',
          MONGODB_CONNECT_TIMEOUT_MS: '8000',
          MONGODB_SERVER_SELECTION_TIMEOUT_MS: '4000',
          MONGODB_MAX_POOL_SIZE: '30',
          MONGODB_MIN_POOL_SIZE: '5',
        },
      });

      expect(config.nodeEnv).toBe('production');
      expect(config.port).toBe(8080);
      expect(config.mongo.dbName).toBe('night_watch_prod');
      expect(config.mongo.connectTimeoutMS).toBe(8000);
      expect(config.mongo.serverSelectionTimeoutMS).toBe(4000);
      expect(config.mongo.maxPoolSize).toBe(30);
      expect(config.mongo.minPoolSize).toBe(5);
    });

    it('throws CONFIG_ERROR when MONGODB_URI is missing', () => {
      expect(() =>
        loadConfig({
          rawEnv: {
            NODE_ENV: 'development',
            PORT: '3000',
          },
        })
      ).toThrowError(/MONGODB_URI/);
    });

    it('throws CONFIG_ERROR on invalid MongoDB URI scheme without leaking credentials', () => {
      const badUri = 'https://admin:supersecretpassword@example.com/db';
      let caughtError;

      try {
        loadConfig({
          rawEnv: {
            MONGODB_URI: badUri,
          },
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeDefined();
      expect(caughtError.code).toBe(ERROR_CODES.CONFIG_ERROR);
      expect(caughtError.message).not.toContain('supersecretpassword');
    });

    it('rejects pool configuration where minPoolSize exceeds maxPoolSize', () => {
      expect(() =>
        loadConfig({
          rawEnv: {
            MONGODB_URI: 'mongodb+srv://user:pass@cluster0.example.mongodb.net/',
            MONGODB_MAX_POOL_SIZE: '5',
            MONGODB_MIN_POOL_SIZE: '10',
          },
        })
      ).toThrowError(/MONGODB_MIN_POOL_SIZE/);
    });

    it('redacts credentials from MongoDB URIs', () => {
      const redacted = redactMongoUri(
        'mongodb+srv://nightwatch_user:myP4ssw0rd@cluster0.abcde.mongodb.net/?retryWrites=true'
      );
      expect(redacted).toBe(
        'mongodb+srv://[REDACTED]:[REDACTED]@cluster0.abcde.mongodb.net/?retryWrites=true'
      );
      expect(redacted).not.toContain('myP4ssw0rd');
      expect(redacted).not.toContain('nightwatch_user');
    });
  });

  describe('MongoDB driver options & connection lifecycle', () => {
    const validMongoConfig = {
      uri: 'mongodb+srv://user:pass@cluster0.example.mongodb.net/?retryWrites=true',
      dbName: 'night_watch_test',
      connectTimeoutMS: 9000,
      serverSelectionTimeoutMS: 4500,
      maxPoolSize: 15,
      minPoolSize: 2,
    };

    it('builds official MongoDB Node.js Driver options with Stable API v1', () => {
      const options = buildMongoClientOptions(validMongoConfig);

      expect(options.connectTimeoutMS).toBe(9000);
      expect(options.serverSelectionTimeoutMS).toBe(4500);
      expect(options.maxPoolSize).toBe(15);
      expect(options.minPoolSize).toBe(2);
      expect(options.retryWrites).toBe(true);
      expect(options.serverApi).toEqual({
        version: '1',
        strict: true,
        deprecationErrors: true,
      });
    });

    it('connects, runs startup ping verification, exposes db/client, and closes cleanly', async () => {
      const mockDb = {
        command: vi.fn().mockResolvedValue({ ok: 1 }),
      };
      const mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        db: vi.fn().mockReturnValue(mockDb),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const clientFactory = vi.fn().mockReturnValue(mockClient);

      const database = createMongoDatabase({
        config: validMongoConfig,
        logger: silentLogger,
        clientFactory,
      });

      expect(database.isConnected()).toBe(false);
      expect(() => database.getDb()).toThrowError(/not connected/);

      const dbHandle = await database.connect();

      expect(clientFactory).toHaveBeenCalledTimes(1);
      expect(mockClient.connect).toHaveBeenCalledTimes(1);
      expect(mockClient.db).toHaveBeenCalledWith('night_watch_test');
      expect(mockDb.command).toHaveBeenCalledWith({ ping: 1 });
      expect(database.isConnected()).toBe(true);
      expect(dbHandle).toBe(mockDb);
      expect(database.getDb()).toBe(mockDb);
      expect(database.getClient()).toBe(mockClient);

      // Idempotent close
      await database.close();
      await database.close();

      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(database.isConnected()).toBe(false);
    });

    it('cleans up the client and throws DATABASE_ERROR if startup ping fails', async () => {
      const mockDb = {
        command: vi.fn().mockRejectedValue(new Error('Atlas ping timeout')),
      };
      const mockClient = {
        connect: vi.fn().mockResolvedValue(undefined),
        db: vi.fn().mockReturnValue(mockDb),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const database = createMongoDatabase({
        config: validMongoConfig,
        logger: silentLogger,
        clientFactory: () => mockClient,
      });

      await expect(database.connect()).rejects.toMatchObject({
        code: ERROR_CODES.DATABASE_ERROR,
      });

      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(database.isConnected()).toBe(false);
    });
  });
});
