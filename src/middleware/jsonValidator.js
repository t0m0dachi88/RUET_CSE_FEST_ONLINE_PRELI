import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Ensures the request carried a non-empty JSON body whose top-level value is a JSON object.
 * Per Night Watch API specification §8.4, non-JSON bodies, empty bodies, arrays, or primitives
 * return HTTP 400 with `{"error":"MALFORMED_JSON"}`.
 */
export function requireJsonObject(req, _res, next) {
  const isPlainJsonObject =
    req.hasJsonBody === true &&
    typeof req.body === 'object' &&
    req.body !== null &&
    !Array.isArray(req.body);

  if (!isPlainJsonObject) {
    return next(
      new AppError({
        statusCode: 400,
        code: ERROR_CODES.MALFORMED_JSON,
        message: 'Request body must be a valid JSON object',
      })
    );
  }

  return next();
}
