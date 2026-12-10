import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Handles requests to undefined routes with a structured JSON 404 response.
 */
export function notFoundHandler(_req, _res, next) {
  next(
    new AppError({
      statusCode: 404,
      code: ERROR_CODES.NOT_FOUND,
      message: 'Route not found',
    })
  );
}
