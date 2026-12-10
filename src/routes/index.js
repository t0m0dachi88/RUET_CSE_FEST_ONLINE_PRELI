import { Router } from 'express';
import { createHealthRouter } from './health.routes.js';
import { createDecideRouter } from './decide.routes.js';

/**
 * Creates the root Express router and injects service dependencies into sub-routers.
 *
 * @param {object} [options]
 * @param {object} [options.decideService]
 */
export function createRootRouter(options = {}) {
  const router = Router();

  router.use('/health', createHealthRouter());
  router.use('/decide', createDecideRouter({ decideService: options.decideService }));

  return router;
}
