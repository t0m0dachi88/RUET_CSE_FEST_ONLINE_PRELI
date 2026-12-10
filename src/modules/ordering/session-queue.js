/**
 * Per-Session Serial Processing Queue (Sprint 3).
 *
 * Guarantees:
 * - Events and gap-timeout transitions belonging to the same `session_id` execute strictly serially
 *   in FIFO order, preventing concurrent sequence-pointer corruption and duplicate execution.
 * - Independent `session_id` queues execute concurrently with NO global application lock.
 * - A rejected task rejects only its caller's promise and never poisons or blocks subsequent tasks
 *   for that session.
 * - Completed idle session entries are automatically removed from memory.
 *
 * DEPLOYMENT NOTE:
 * This queue coordinates concurrency within a single Node.js application process.
 * It does NOT provide distributed locking across multiple horizontal application instances.
 *
 * @param {object} [options]
 * @param {import('pino').Logger} [options.logger]
 */
export function createSessionQueue({ logger } = {}) {
  /** @type {Map<string, { tail: Promise<void>, pendingCount: number }>} */
  const queues = new Map();

  /**
   * Enqueues an async unit of work onto the serial queue for `sessionId`.
   *
   * @template T
   * @param {string} sessionId
   * @param {() => Promise<T> | T} taskFn
   * @returns {Promise<T>}
   */
  function enqueue(sessionId, taskFn) {
    let entry = queues.get(sessionId);
    if (!entry) {
      entry = {
        tail: Promise.resolve(),
        pendingCount: 0,
      };
      queues.set(sessionId, entry);
    }

    entry.pendingCount += 1;

    const resultPromise = entry.tail.then(() => taskFn());

    // Advance the chain regardless of whether taskFn resolved or rejected
    const nextTail = resultPromise
      .then(
        () => undefined,
        (err) => {
          logger?.debug(
            { sessionId, err: { name: err?.name, code: err?.code, message: err?.message } },
            'Session queue task rejected; queue remains healthy for subsequent tasks'
          );
        }
      )
      .finally(() => {
        const current = queues.get(sessionId);
        if (!current) return;
        current.pendingCount -= 1;
        if (current.pendingCount <= 0 && current.tail === nextTail) {
          queues.delete(sessionId);
        }
      });

    entry.tail = nextTail;
    return resultPromise;
  }

  function getQueueDepth(sessionId) {
    return queues.get(sessionId)?.pendingCount ?? 0;
  }

  function isSessionBusy(sessionId) {
    return getQueueDepth(sessionId) > 0;
  }

  function getActiveSessionCount() {
    return queues.size;
  }

  async function drainAll() {
    while (queues.size > 0) {
      const tails = [...queues.values()].map((entry) => entry.tail);
      await Promise.all(tails);
    }
  }

  return {
    enqueue,
    getQueueDepth,
    isSessionBusy,
    getActiveSessionCount,
    drainAll,
  };
}
