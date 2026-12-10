import { AppError, ERROR_CODES } from '../utils/errors.js';

/**
 * Creates a MongoDB multi-document transaction manager backed by the official driver's ClientSession.
 *
 * Ensures atomic commit-or-rollback across multiple collections (e.g., creating a session,
 * initializing accounts, storing SESSION_START event and response together).
 *
 * @param {object} options
 * @param {import('mongodb').MongoClient} options.client
 * @param {import('pino').Logger} [options.logger]
 */
export function createTransactionManager({ client, logger } = {}) {
  if (!client || typeof client.startSession !== 'function') {
    throw new AppError({
      statusCode: 500,
      code: ERROR_CODES.DATABASE_ERROR,
      message: 'Transaction manager requires a connected MongoClient with startSession()',
    });
  }

  /**
   * Executes `work(mongoSession)` inside a MongoDB ACID transaction.
   * Commits on completion and explicitly aborts + ends the session if any step throws.
   *
   * @template T
   * @param {(session: import('mongodb').ClientSession) => Promise<T>} work
   * @param {import('mongodb').TransactionOptions} [transactionOptions]
   * @returns {Promise<T>}
   */
  async function withTransaction(work, transactionOptions = {}) {
    const mongoSession = client.startSession();

    try {
      mongoSession.startTransaction({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        ...transactionOptions,
      });

      const result = await work(mongoSession);
      await mongoSession.commitTransaction();
      return result;
    } catch (error) {
      try {
        const active =
          typeof mongoSession.inTransaction === 'function' ? mongoSession.inTransaction() : true;
        if (active) {
          await mongoSession.abortTransaction();
        }
      } catch (abortErr) {
        logger?.warn(
          { err: { name: abortErr.name, message: abortErr.message } },
          'Secondary error while aborting MongoDB transaction'
        );
      }
      throw error;
    } finally {
      await mongoSession.endSession();
    }
  }

  return {
    withTransaction,
  };
}
