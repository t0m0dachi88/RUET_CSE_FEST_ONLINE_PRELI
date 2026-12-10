import { MongoClient, ServerApiVersion } from 'mongodb';
import { redactMongoUri } from '../config/env.js';
import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Builds official MongoDB Node.js Driver client options from validated config.
 *
 * @param {object} mongoConfig
 * @returns {import('mongodb').MongoClientOptions}
 */
export function buildMongoClientOptions(mongoConfig) {
  return {
    connectTimeoutMS: mongoConfig.connectTimeoutMS,
    serverSelectionTimeoutMS: mongoConfig.serverSelectionTimeoutMS,
    maxPoolSize: mongoConfig.maxPoolSize,
    minPoolSize: mongoConfig.minPoolSize,
    retryWrites: true,
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  };
}

/**
 * Creates a MongoDB Atlas connection manager with explicit lifecycle methods:
 * connect (with startup ping verification), verifyConnection, getDb, getClient, and close.
 *
 * No schemas or speculative indexes are created in Sprint 1.
 *
 * @param {object} options
 * @param {object} options.config - Validated mongo configuration block (`config.mongo`)
 * @param {import('pino').Logger} options.logger
 * @param {(uri: string, clientOptions: object) => import('mongodb').MongoClient} [options.clientFactory]
 */
export function createMongoDatabase({ config, logger, clientFactory }) {
  if (!config || typeof config !== 'object') {
    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.CONFIG_ERROR,
      message: 'MongoDB database manager requires a valid config object',
    });
  }

  const createClient =
    clientFactory || ((uri, clientOptions) => new MongoClient(uri, clientOptions));

  let client = null;
  let db = null;
  let connected = false;

  async function verifyConnection() {
    if (!db) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.DATABASE_ERROR,
        message: 'Cannot verify MongoDB connection before connect() is called',
      });
    }

    const result = await db.command({ ping: 1 });
    if (!result || result.ok !== 1) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.DATABASE_ERROR,
        message: 'MongoDB startup ping verification returned an unexpected response',
      });
    }
    return true;
  }

  async function connect() {
    if (connected && client && db) {
      return db;
    }

    if (!config.uri) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.CONFIG_ERROR,
        message: 'Cannot connect to MongoDB: MONGODB_URI is not configured',
      });
    }

    const safeUri = redactMongoUri(config.uri);
    const clientOptions = buildMongoClientOptions(config);

    logger?.info(
      {
        mongoUri: safeUri,
        dbName: config.dbName,
        maxPoolSize: clientOptions.maxPoolSize,
        minPoolSize: clientOptions.minPoolSize,
      },
      'Connecting to MongoDB Atlas'
    );

    const candidateClient = createClient(config.uri, clientOptions);

    try {
      await candidateClient.connect();
      client = candidateClient;
      db = client.db(config.dbName);

      await verifyConnection();
      connected = true;

      logger?.info({ dbName: config.dbName }, 'MongoDB Atlas connection verified');
      return db;
    } catch (error) {
      connected = false;
      db = null;
      client = null;

      try {
        await candidateClient.close();
      } catch {
        // Ignore secondary close errors during failed startup
      }

      logger?.error(
        { err: { name: error.name, message: error.message }, dbName: config.dbName },
        'MongoDB Atlas connection failed'
      );

      if (error instanceof AppError) {
        throw error;
      }

      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.DATABASE_ERROR,
        message: `Failed to connect to MongoDB Atlas: ${error.message}`,
      });
    }
  }

  function getClient() {
    if (!connected || !client) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.DATABASE_ERROR,
        message: 'MongoDB client is not connected',
      });
    }
    return client;
  }

  function getDb() {
    if (!connected || !db) {
      throw new AppError({
        statusCode: 500,
        code: ERROR_CODES.DATABASE_ERROR,
        message: 'MongoDB database handle is not connected',
      });
    }
    return db;
  }

  function isConnected() {
    return connected;
  }

  async function close() {
    const activeClient = client;
    connected = false;
    db = null;
    client = null;

    if (!activeClient) {
      return;
    }

    try {
      await activeClient.close();
      logger?.info({ dbName: config.dbName }, 'MongoDB Atlas connection closed');
    } catch (error) {
      logger?.error(
        { err: { name: error.name, message: error.message }, dbName: config.dbName },
        'Error closing MongoDB Atlas connection'
      );
      throw error;
    }
  }

  return {
    connect,
    verifyConnection,
    getClient,
    getDb,
    isConnected,
    close,
  };
}
