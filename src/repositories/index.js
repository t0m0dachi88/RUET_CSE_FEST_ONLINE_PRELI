import { createSessionsRepository, SESSIONS_INDEXES } from './sessions.repository.js';
import { createAccountsRepository, ACCOUNTS_INDEXES } from './accounts.repository.js';
import { createEventsRepository, EVENTS_INDEXES } from './events.repository.js';
import { createResponsesRepository, RESPONSES_INDEXES } from './responses.repository.js';
import { createHoldsRepository, HOLDS_INDEXES } from './holds.repository.js';
import { createLedgerRepository, LEDGER_INDEXES } from './ledger.repository.js';
import {
  createAnalystCapacitiesRepository,
  createConfirmedFraudPayeesRepository,
  ANALYST_CAPACITIES_INDEXES,
  CONFIRMED_FRAUD_PAYEES_INDEXES,
} from './analysts.repository.js';
import { createTransactionManager } from './transactionManager.js';
import {
  COLLECTIONS,
  SESSION_STATUS,
  EVENT_STATUS,
  HOLD_STATUS,
  LEDGER_ENTRY_TYPES,
  isDuplicateKeyError,
} from './collections.js';

export const REPOSITORIES_STATUS = 'implemented';

export {
  COLLECTIONS,
  SESSION_STATUS,
  EVENT_STATUS,
  HOLD_STATUS,
  LEDGER_ENTRY_TYPES,
  isDuplicateKeyError,
  SESSIONS_INDEXES,
  ACCOUNTS_INDEXES,
  EVENTS_INDEXES,
  RESPONSES_INDEXES,
  HOLDS_INDEXES,
  LEDGER_INDEXES,
  ANALYST_CAPACITIES_INDEXES,
  CONFIRMED_FRAUD_PAYEES_INDEXES,
  createSessionsRepository,
  createAccountsRepository,
  createEventsRepository,
  createResponsesRepository,
  createHoldsRepository,
  createLedgerRepository,
  createAnalystCapacitiesRepository,
  createConfirmedFraudPayeesRepository,
  createTransactionManager,
};

/**
 * Instantiates all core repositories and the transaction manager from a connected MongoDB handle.
 *
 * @param {object} options
 * @param {import('mongodb').Db} options.db
 * @param {import('mongodb').MongoClient} [options.client]
 * @param {import('pino').Logger} [options.logger]
 */
export function createRepositories({ db, client, logger }) {
  const sessions = createSessionsRepository(db);
  const accounts = createAccountsRepository(db);
  const events = createEventsRepository(db);
  const responses = createResponsesRepository(db);
  const holds = createHoldsRepository(db);
  const ledger = createLedgerRepository(db);
  const analystCapacities = createAnalystCapacitiesRepository(db);
  const confirmedFraudPayees = createConfirmedFraudPayeesRepository(db);
  const transactionManager = client ? createTransactionManager({ client, logger }) : null;

  async function ensureAllIndexes() {
    await Promise.all([
      sessions.ensureIndexes(),
      accounts.ensureIndexes(),
      events.ensureIndexes(),
      responses.ensureIndexes(),
      holds.ensureIndexes(),
      ledger.ensureIndexes(),
      analystCapacities.ensureIndexes(),
      confirmedFraudPayees.ensureIndexes(),
    ]);
    logger?.info(
      { collections: Object.values(COLLECTIONS) },
      'MongoDB core collection indexes verified'
    );
  }

  return {
    sessions,
    accounts,
    events,
    responses,
    holds,
    ledger,
    analystCapacities,
    confirmedFraudPayees,
    transactionManager,
    ensureAllIndexes,
  };
}
