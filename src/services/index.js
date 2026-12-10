import { createRepositories } from '../repositories/index.js';
import {
  createEventValidator,
  createEventPersistenceService,
} from '../modules/events/index.js';
import { createIdempotencyService } from '../modules/idempotency/index.js';
import { createSessionService } from '../modules/sessions/index.js';
import {
  createSessionQueue,
  createEventSequencer,
  createRecoveryService,
} from '../modules/ordering/index.js';
import { createDecideService } from './decide.service.js';

/**
 * Composes Sprint 2 & Sprint 3 repositories, validators, ordering engine, recovery service,
 * and domain services from a connected MongoDB handle.
 *
 * @param {object} options
 * @param {import('mongodb').Db} options.db
 * @param {import('mongodb').MongoClient} [options.client]
 * @param {object | null} [options.ruleEngineAdapter] - Optional injectable Rule Engine adapter (provisional boundary)
 * @param {(event: object, context: object) => Promise<{ statusCode: number, body: object }>} [options.processOrderedEvent] - Optional injectable event processor for ordered events
 * @param {number} [options.requestTimeoutMs] - HTTP wait timeout for buffered ordered events (default 7500 ms)
 * @param {import('pino').Logger} [options.logger]
 */
export function createCoreServices({
  db,
  client,
  ruleEngineAdapter = null,
  processOrderedEvent,
  requestTimeoutMs,
  logger,
}) {
  const repositories = createRepositories({ db, client, logger });
  const eventValidator = createEventValidator();

  const eventPersistenceService = createEventPersistenceService({
    eventsRepo: repositories.events,
    eventValidator,
    logger,
  });

  const idempotencyService = createIdempotencyService({
    eventsRepo: repositories.events,
    responsesRepo: repositories.responses,
    transactionManager: repositories.transactionManager,
    logger,
  });

  const sessionService = createSessionService({
    sessionsRepo: repositories.sessions,
    accountsRepo: repositories.accounts,
    eventsRepo: repositories.events,
    responsesRepo: repositories.responses,
    idempotencyService,
    transactionManager: repositories.transactionManager,
    ruleEngineAdapter,
    logger,
  });

  const sessionQueue = createSessionQueue({ logger });

  const sequencer = createEventSequencer({
    sessionsRepo: repositories.sessions,
    accountsRepo: repositories.accounts,
    eventsRepo: repositories.events,
    responsesRepo: repositories.responses,
    idempotencyService,
    transactionManager: repositories.transactionManager,
    sessionQueue,
    ...(processOrderedEvent ? { processOrderedEvent } : {}),
    ...(requestTimeoutMs !== undefined ? { defaultRequestTimeoutMs: requestTimeoutMs } : {}),
    logger,
  });

  const recoveryService = createRecoveryService({
    sessionsRepo: repositories.sessions,
    sequencer,
    logger,
  });

  const decideService = createDecideService({
    eventValidator,
    sessionService,
    idempotencyService,
    sequencer,
    hasDomainProcessor: typeof processOrderedEvent === 'function',
    sessionsRepo: repositories.sessions,
    accountsRepo: repositories.accounts,
    logger,
  });

  return {
    repositories,
    eventValidator,
    eventPersistenceService,
    idempotencyService,
    sessionService,
    sessionQueue,
    sequencer,
    recoveryService,
    decideService,
  };
}
