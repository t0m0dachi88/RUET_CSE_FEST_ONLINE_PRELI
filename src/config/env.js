import dotenv from 'dotenv';
import { createValidator } from '../utils/validator.js';
import { AppError, ERROR_CODES } from '../utils/errors.js';

const VALID_NODE_ENVS = ['development', 'test', 'production'];
const VALID_LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const MONGO_URI_PATTERN = '^mongodb(\\+srv)?:\\/\\/.+';

const configSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'nodeEnv',
    'host',
    'port',
    'logLevel',
    'jsonBodyLimit',
    'shutdownTimeoutMs',
    'mongo',
  ],
  properties: {
    nodeEnv: { type: 'string', enum: VALID_NODE_ENVS },
    host: { type: 'string', minLength: 1 },
    port: { type: 'integer', minimum: 0, maximum: 65535 },
    logLevel: { type: 'string', enum: VALID_LOG_LEVELS },
    jsonBodyLimit: { type: 'string', minLength: 1 },
    shutdownTimeoutMs: { type: 'integer', minimum: 100 },
    mongo: {
      type: 'object',
      additionalProperties: false,
      required: [
        'uri',
        'dbName',
        'connectTimeoutMS',
        'serverSelectionTimeoutMS',
        'maxPoolSize',
        'minPoolSize',
      ],
      properties: {
        uri: { type: 'string', pattern: MONGO_URI_PATTERN },
        dbName: { type: 'string', minLength: 1 },
        connectTimeoutMS: { type: 'integer', minimum: 100 },
        serverSelectionTimeoutMS: { type: 'integer', minimum: 100 },
        maxPoolSize: { type: 'integer', minimum: 1 },
        minPoolSize: { type: 'integer', minimum: 0 },
      },
    },
  },
};

const ajv = createValidator();
const validateConfigSchema = ajv.compile(configSchema);

/**
 * Redacts credentials from a MongoDB connection URI for safe logging and error messages.
 *
 * @param {string | undefined} uri
 * @returns {string}
 */
export function redactMongoUri(uri) {
  if (typeof uri !== 'string' || uri.length === 0) {
    return '[UNSET]';
  }
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)([^:@/?#]+):([^@/?#]+)@/i, '$1[REDACTED]:[REDACTED]@');
}

function parseIntEnv(rawValue, defaultValue, fieldName) {
  if (rawValue === undefined || rawValue === '') {
    return defaultValue;
  }
  if (!/^-?\d+$/.test(String(rawValue).trim())) {
    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.CONFIG_ERROR,
      message: `Environment variable ${fieldName} must be an integer`,
    });
  }
  return Number.parseInt(String(rawValue).trim(), 10);
}

/**
 * Loads and validates runtime configuration from environment variables.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.rawEnv] - Explicit env object (skips dotenv file loading when provided)
 * @param {boolean} [options.requireMongoUri=true] - Whether MONGODB_URI must be present and valid
 * @returns {Readonly<object>}
 */
export function loadConfig(options = {}) {
  const { rawEnv, requireMongoUri = true } = options;

  let env = rawEnv;
  if (!env) {
    dotenv.config({ quiet: true });
    env = process.env;
  }

  const mongoUri = env.MONGODB_URI?.trim() || '';
  if (requireMongoUri && !mongoUri) {
    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.CONFIG_ERROR,
      message: 'Missing required environment variable: MONGODB_URI',
    });
  }

  const config = {
    nodeEnv: (env.NODE_ENV || 'development').trim(),
    host: (env.HOST || '0.0.0.0').trim(),
    port: parseIntEnv(env.PORT, 3000, 'PORT'),
    logLevel: (env.LOG_LEVEL || 'info').trim(),
    jsonBodyLimit: (env.JSON_BODY_LIMIT || '1mb').trim(),
    shutdownTimeoutMs: parseIntEnv(env.SHUTDOWN_TIMEOUT_MS, 10000, 'SHUTDOWN_TIMEOUT_MS'),
    mongo: {
      uri: mongoUri || 'mongodb+srv://placeholder.invalid/unset',
      dbName: (env.MONGODB_DB_NAME || 'night_watch').trim(),
      connectTimeoutMS: parseIntEnv(
        env.MONGODB_CONNECT_TIMEOUT_MS,
        10000,
        'MONGODB_CONNECT_TIMEOUT_MS'
      ),
      serverSelectionTimeoutMS: parseIntEnv(
        env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
        5000,
        'MONGODB_SERVER_SELECTION_TIMEOUT_MS'
      ),
      maxPoolSize: parseIntEnv(env.MONGODB_MAX_POOL_SIZE, 20, 'MONGODB_MAX_POOL_SIZE'),
      minPoolSize: parseIntEnv(env.MONGODB_MIN_POOL_SIZE, 0, 'MONGODB_MIN_POOL_SIZE'),
    },
  };

  if (config.mongo.minPoolSize > config.mongo.maxPoolSize) {
    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.CONFIG_ERROR,
      message: 'MONGODB_MIN_POOL_SIZE cannot exceed MONGODB_MAX_POOL_SIZE',
    });
  }

  const valid = validateConfigSchema(config);
  if (!valid) {
    const errorSummary = (validateConfigSchema.errors || [])
      .map((err) => {
        const path = err.instancePath || 'config';
        // Never echo raw URI value in error messages
        if (path === '/mongo/uri') {
          return '/mongo/uri must be a valid mongodb:// or mongodb+srv:// URI';
        }
        return `${path} ${err.message}`;
      })
      .join('; ');

    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.CONFIG_ERROR,
      message: `Invalid configuration: ${errorSummary}`,
    });
  }

  if (!requireMongoUri && !mongoUri) {
    config.mongo.uri = '';
  }

  return Object.freeze({
    ...config,
    mongo: Object.freeze(config.mongo),
  });
}
