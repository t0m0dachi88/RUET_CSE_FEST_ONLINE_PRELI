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
import { createLedgerService, createDecisionPipeline } from '../modules/ledger/index.js';
import { createAnalystService } from '../modules/analysts/index.js';
import { createDecideService } from './decide.service.js';

/**
 * Composes the complete core backend from a connected MongoDB handle.
 *
 * The Rule Engine remains injectable and deliberately separate. Without an adapter,
 * security events, incoming-money events and analyst verdicts are processed, while
 * money-out events and RULES_UPDATE return the explicit non-consuming 501 placeholder.
 *
 * @param {object} options
 * @param {import('mongodb').Db} options.db
 * @param {import('mongodb').MongoClient} [options.client]
 * @param {object | null} [options.ruleEngineAdapter]
 * @param {(event: object, context: object) => Promise<{ statusCode: number, body: object }>} [options.processOrderedEvent]
 *        Optional override for integration tests or specialized deployments.
 * @param {number} [options.requestTimeoutMs]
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

  const ledgerService = createLedgerService({
    accountsRepo: repositories.accounts,
    holdsRepo: repositories.holds,
    ledgerRepo: repositories.ledger,
    transactionManager: repositories.transactionManager,
    logger,
  });

  const analystService = createAnalystService({
    holdsRepo: repositories.holds,
    analystCapacitiesRepo: repositories.analystCapacities,
    confirmedFraudPayeesRepo: repositories.confirmedFraudPayees,
    eventsRepo: repositories.events,
    ledgerService,
    transactionManager: repositories.transactionManager,
    logger,
  });

  const decisionPipeline = createDecisionPipeline({
    ledgerService,
    analystService,
    eventsRepo: repositories.events,
    ruleEngineAdapter,
    logger,
  });

  // The core backend owns all non-rule-engine event behavior. A supplied processor
  // is an explicit override, not a requirement for the API to process core events.
  const orderedEventProcessor = processOrderedEvent ?? ((event, context) =>
    decisionPipeline.processEvent(event, context));

  const sessionQueue = createSessionQueue({ logger });

  const sequencer = createEventSequencer({
    sessionsRepo: repositories.sessions,
    accountsRepo: repositories.accounts,
    eventsRepo: repositories.events,
    responsesRepo: repositories.responses,
    idempotencyService,
    transactionManager: repositories.transactionManager,
    sessionQueue,
    processOrderedEvent: orderedEventProcessor,
    prepareOrderedEvent: (event, context) => decisionPipeline.prepareEvent(event, context),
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
    hasDomainProcessor: true,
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
    ledgerService,
    analystService,
    decisionPipeline,
    sessionQueue,
    sequencer,
    recoveryService,
    decideService,
  };
}
