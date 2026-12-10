import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Centralized Express 5 error-handling middleware.
 * Normalizes malformed JSON errors to `400 {"error":"MALFORMED_JSON"}` and
 * prevents internal error details or secrets from leaking in HTTP responses.
 *
 * @param {import('pino').Logger} logger
 */
export function createErrorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return function errorHandler(err, req, res, _next) {
    const log = req.log || logger;

    if (res.headersSent) {
      return;
    }

    // Express / body-parser JSON syntax error
    if (
      err?.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && err.status === 400 && 'body' in err)
    ) {
      log?.warn({ err: { name: err.name, message: err.message } }, 'Malformed JSON request body');
      res.status(400).json({ error: ERROR_CODES.MALFORMED_JSON });
      return;
    }

    // Payload exceeds configured JSON_BODY_LIMIT
    if (err?.type === 'entity.too.large') {
      log?.warn({ limit: err.limit, length: err.length }, 'Request payload too large');
      res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
      return;
    }

    // Known operational application errors
    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        log?.error({ err, code: err.code }, err.message);
      } else {
        log?.warn({ code: err.code, statusCode: err.statusCode }, err.message);
      }

      const body = { error: err.code };
      if (err.exposeDetails && err.details) {
        body.details = err.details;
      }

      res.status(err.statusCode).json(body);
      return;
    }

    // Unexpected internal error
    log?.error({ err }, 'Unhandled application error');
    res.status(500).json({ error: ERROR_CODES.INTERNAL_ERROR });
  };
}
