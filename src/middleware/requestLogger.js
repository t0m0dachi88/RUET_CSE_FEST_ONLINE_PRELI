import crypto from 'node:crypto';

/**
 * Structured HTTP request logging middleware backed by Pino.
 * Attaches `req.id` and `req.log` to each request without logging raw payloads or secrets.
 *
 * @param {import('pino').Logger} logger
 */
export function createRequestLogger(logger) {
  return function requestLoggerMiddleware(req, res, next) {
    const startTime = process.hrtime.bigint();
    const requestId = req.get('x-request-id') || crypto.randomUUID();

    req.id = requestId;
    req.log = logger.child({ requestId });
    res.setHeader('x-request-id', requestId);

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1e6;
      const logPayload = {
        method: req.method,
        path: req.originalUrl || req.url,
        statusCode: res.statusCode,
        durationMs: Number(durationMs.toFixed(2)),
      };

      if (res.statusCode >= 500) {
        req.log.error(logPayload, 'HTTP request failed');
      } else if (res.statusCode >= 400) {
        req.log.warn(logPayload, 'HTTP request rejected');
      } else {
        req.log.info(logPayload, 'HTTP request completed');
      }
    });

    next();
  };
}
