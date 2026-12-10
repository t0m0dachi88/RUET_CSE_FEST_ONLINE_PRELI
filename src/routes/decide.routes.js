import { Router } from 'express';
import { requireJsonObject } from '../middleware/jsonValidator.js';
import {
  postDecidePlaceholder,
  createDecideController,
} from '../controllers/decide.controller.js';

/**
 * Creates the `/decide` router.
 * Uses the Sprint 2 DecideController when `decideService` is injected;
 * otherwise preserves the Sprint 1 placeholder controller.
 *
 * @param {object} [options]
 * @param {object} [options.decideService]
 */
export function createDecideRouter(options = {}) {
  const router = Router();
  const handler = options.decideService
    ? createDecideController({ decideService: options.decideService })
    : postDecidePlaceholder;

  router.post('/', requireJsonObject, handler);
  return router;
}
