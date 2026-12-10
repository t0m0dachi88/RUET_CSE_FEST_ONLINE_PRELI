import { ERROR_CODES } from '../utils/errors.js';

/**
 * Thin Sprint 1 development placeholder controller for POST /decide.
 *
 * Intentionally returns HTTP 501 Not Implemented so callers cannot mistake
 * the foundation scaffold for a competition-ready decision engine.
 */
export function postDecidePlaceholder(_req, res) {
  res.status(501).json({
    error: ERROR_CODES.NOT_IMPLEMENTED,
    placeholder: true,
    message:
      'POST /decide is a development placeholder. Core event processing and Rule Engine integration are not implemented yet.',
  });
}

/**
 * Thin HTTP controller for POST /decide backed by the Sprint 2 DecideService.
 * Contains no business logic — delegates validation, session lifecycle, idempotency,
 * and Sprint 2 placeholder boundaries entirely to `decideService`.
 *
 * @param {object} deps
 * @param {ReturnType<import('../services/decide.service.js').createDecideService>} deps.decideService
 */
export function createDecideController({ decideService }) {
  return async function postDecide(req, res) {
    const result = await decideService.handleEvent(req.body);
    res.status(result.statusCode).json(result.body);
  };
}
