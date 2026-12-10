import { AppError, ERROR_CODES } from '../../utils/errors.js';

/**
 * Coordinates concurrent duplicate requests targeting the same `(session_id, seq)`
 * while the primary request is still `PENDING`.
 *
 * This provides a clean handoff interface for the future Sprint 3 ordering processor
 * so duplicate callers can await the exact eventual response without inventing a premature
 * or incorrect HTTP response while the original request is in flight.
 */
export function createInFlightCoordinator() {
  /** @type {Map<string, { promise: Promise<object>, resolve: (val: object) => void, reject: (err: unknown) => void, settled: boolean }>} */
  const inFlight = new Map();

  function keyOf(sessionId, seq) {
    return `${sessionId}::${seq}`;
  }

  function track(sessionId, seq) {
    const key = keyOf(sessionId, seq);
    if (inFlight.has(key)) {
      return inFlight.get(key);
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    // Prevent unhandled rejection warnings if no duplicate waiter attaches before reject()
    promise.catch(() => {});

    const entry = {
      promise,
      resolve: resolveFn,
      reject: rejectFn,
      settled: false,
    };

    inFlight.set(key, entry);
    return entry;
  }

  function hasPending(sessionId, seq) {
    return inFlight.has(keyOf(sessionId, seq));
  }

  /**
   * Awaits resolution of an in-flight `(session_id, seq)` entry.
   * Returns `null` if no local in-flight entry is tracked (caller should re-check persisted responses).
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   */
  async function waitForResponse(sessionId, seq, options = {}) {
    const entry = inFlight.get(keyOf(sessionId, seq));
    if (!entry) {
      return null;
    }

    const { timeoutMs } = options;
    if (!timeoutMs || timeoutMs <= 0) {
      return entry.promise;
    }

    let timer;
    try {
      return await Promise.race([
        entry.promise,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new AppError({
                statusCode: 503,
                code: ERROR_CODES.INTERNAL_ERROR,
                message: `Timed out waiting for pending event (${sessionId}, seq=${seq})`,
              })
            );
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function resolve(sessionId, seq, response) {
    const key = keyOf(sessionId, seq);
    const entry = inFlight.get(key);
    if (!entry || entry.settled) {
      return;
    }
    entry.settled = true;
    inFlight.delete(key);
    entry.resolve(response);
  }

  function reject(sessionId, seq, error) {
    const key = keyOf(sessionId, seq);
    const entry = inFlight.get(key);
    if (!entry || entry.settled) {
      return;
    }
    entry.settled = true;
    inFlight.delete(key);
    entry.reject(error);
  }

  function clear() {
    inFlight.clear();
  }

  return {
    track,
    hasPending,
    waitForResponse,
    resolve,
    reject,
    clear,
  };
}
