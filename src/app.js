import express from 'express';
import { createLogger } from './utils/logger.js';
import { createRequestLogger } from './middleware/requestLogger.js';
import { notFoundHandler } from './middleware/notFoundHandler.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { createRootRouter } from './routes/index.js';

/**
 * Creates and configures the Express 5 application instance without starting a listener.
 *
 * @param {object} [options]
 * @param {object} [options.config]
 * @param {import('pino').Logger} [options.logger]
 * @param {object} [options.db] - Optional database lifecycle handle for future DI
 * @returns {import('express').Express}
 */
export function createApp(options = {}) {
  const {
    config = { jsonBodyLimit: '1mb' },
    logger = createLogger({ level: 'silent' }),
    db = null,
    services = null,
  } = options;

  const app = express();

  app.disable('x-powered-by');
  app.locals.db = db;
  app.locals.logger = logger;
  app.locals.services = services;

  app.use(createRequestLogger(logger));

  // Track whether a non-empty JSON payload was parsed so empty bodies can be rejected cleanly
  app.use((req, _res, next) => {
    req.hasJsonBody = false;
    next();
  });

  app.use(
    express.json({
      limit: config.jsonBodyLimit || '1mb',
      strict: true,
      verify(req, _res, buf) {
        if (buf && buf.length > 0) {
          req.hasJsonBody = true;
        }
      },
    })
  );

  app.use('/', createRootRouter({ decideService: services?.decideService }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
