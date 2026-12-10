import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config/env.js';
import { createLogger } from './utils/logger.js';
import { createMongoDatabase } from './db/mongo.js';
import { createApp } from './app.js';
import { createCoreServices } from './services/index.js';
import { createRuleEngineAdapter } from './modules/rules/index.js';

/**
 * Starts the HTTP server after connecting and verifying MongoDB Atlas.
 * Ensures Sprint 2 MongoDB indexes and wires core services when a real DB handle is provided.
 * Returns a handle containing the running HTTP server and an idempotent `shutdown()` method.
 *
 * @param {object} options
 * @param {object} options.config
 * @param {import('pino').Logger} options.logger
 * @param {ReturnType<typeof createMongoDatabase>} options.db
 * @param {import('express').Express} [options.app]
 * @param {object} [options.services]
 */
export async function startServer({ config, logger, db, app, services }) {
  await db.connect();

  let coreServices = services || null;

  try {
    if (!coreServices && typeof db.getDb === 'function' && typeof db.getClient === 'function') {
      coreServices = createCoreServices({
        db: db.getDb(),
        client: db.getClient(),
        ruleEngineAdapter: createRuleEngineAdapter(),
        logger,
      });
    }

    // Supplied services and internally composed services must receive the same startup
    // guarantees: indexes verified before traffic and pending sessions recovered before listen.
    if (coreServices?.repositories?.ensureAllIndexes) {
      await coreServices.repositories.ensureAllIndexes();
    }
    if (coreServices?.recoveryService?.recoverActiveSessions) {
      await coreServices.recoveryService.recoverActiveSessions();
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to initialize repositories, indexes, or startup recovery');
    await coreServices?.sequencer?.shutdown?.();
    await db.close();
    throw error;
  }

  const expressApp = app || createApp({ config, logger, db, services: coreServices });
  const server = http.createServer(expressApp);

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    logger.error({ err: error }, 'Failed to bind HTTP server');
    await coreServices?.sequencer?.shutdown?.();
    await db.close();
    throw error;
  }

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : config.port;

  logger.info(
    {
      host: config.host,
      port: boundPort,
      nodeEnv: config.nodeEnv,
    },
    'Night Watch HTTP server listening'
  );

  let shutdownPromise = null;

  /**
   * Gracefully drains HTTP connections and closes the MongoDB client.
   *
   * @param {string} [reason='manual']
   * @returns {Promise<void>}
   */
  function shutdown(reason = 'manual') {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      logger.info({ reason }, 'Initiating graceful shutdown');

      const timeoutMs = config.shutdownTimeoutMs ?? 10000;
      let forceTimer;

      try {
        await new Promise((resolve, reject) => {
          forceTimer = setTimeout(() => {
            logger.warn({ timeoutMs }, 'Graceful HTTP drain timed out; closing active connections');
            server.closeAllConnections?.();
            resolve();
          }, timeoutMs);

          forceTimer.unref?.();

          server.close((closeErr) => {
            clearTimeout(forceTimer);
            if (closeErr && closeErr.code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(closeErr);
              return;
            }
            resolve();
          });

          server.closeIdleConnections?.();
        });

        logger.info('HTTP server closed');
      } finally {
        clearTimeout(forceTimer);
        await coreServices?.sequencer?.shutdown?.();
        await db.close();
      }

      logger.info({ reason }, 'Graceful shutdown complete');
    })();

    return shutdownPromise;
  }

  return {
    server,
    app: expressApp,
    port: boundPort,
    shutdown,
  };
}

/**
 * Registers OS process signal handlers (SIGINT, SIGTERM) for clean shutdown.
 *
 * @param {object} options
 * @param {(reason: string) => Promise<void>} options.shutdown
 * @param {import('pino').Logger} options.logger
 * @param {NodeJS.Process} [options.proc=process]
 * @param {(code: number) => void} [options.exit]
 */
export function registerShutdownHandlers({
  shutdown,
  logger,
  proc = process,
  exit = (code) => process.exit(code),
}) {
  const handleSignal = async (signal) => {
    try {
      await shutdown(signal);
      exit(0);
    } catch (error) {
      logger.error({ err: error, signal }, 'Error during graceful shutdown');
      exit(1);
    }
  };

  const onSigInt = () => handleSignal('SIGINT');
  const onSigTerm = () => handleSignal('SIGTERM');

  proc.once('SIGINT', onSigInt);
  proc.once('SIGTERM', onSigTerm);

  return () => {
    proc.off('SIGINT', onSigInt);
    proc.off('SIGTERM', onSigTerm);
  };
}

async function main() {
  let logger = createLogger({ level: process.env.LOG_LEVEL || 'info' });

  try {
    const config = loadConfig();
    logger = createLogger({ level: config.logLevel });
    const db = createMongoDatabase({ config: config.mongo, logger });

    const runtime = await startServer({ config, logger, db });
    registerShutdownHandlers({ shutdown: runtime.shutdown, logger });
  } catch (error) {
    logger.fatal(
      {
        err: {
          name: error.name,
          code: error.code,
          message: error.message,
        },
      },
      'Night Watch backend failed to start'
    );
    process.exit(1);
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  main();
}
