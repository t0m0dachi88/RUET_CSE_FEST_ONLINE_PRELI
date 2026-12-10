/**
 * Startup Restart Recovery Engine (Sprint 3).
 *
 * On application startup:
 * 1. Finds all ACTIVE sessions in MongoDB.
 * 2. Reconstructs each session's sequence position (`next_seq_to_process`, `skipped_seqs`) and
 *    pending event buffers from persisted `events`.
 * 3. Reconciles any event that already has a persisted response (avoiding double processing).
 * 4. Restores remaining gap timers or immediately advances past already-expired `gap_deadline_at`.
 * 5. Safely resumes ordered draining without assuming in-memory promises or timers survived restart.
 *
 * @param {object} deps
 * @param {ReturnType<import('../../repositories/sessions.repository.js').createSessionsRepository>} deps.sessionsRepo
 * @param {ReturnType<import('./sequencer.js').createEventSequencer>} deps.sequencer
 * @param {import('pino').Logger} [deps.logger]
 */
export function createRecoveryService({ sessionsRepo, sequencer, logger }) {
  /**
   * Recovers all ACTIVE sessions in parallel across independent per-session queues.
   *
   * @returns {Promise<{
   *   recoveredSessions: number,
   *   reconciledCompleted: number,
   *   drainedEvents: number,
   *   bufferedEvents: number,
   *   skippedSlots: number,
   *   sessions: object[],
   * }>}
   */
  async function recoverActiveSessions() {
    const activeSessions = await sessionsRepo.findActiveSessions();

    if (activeSessions.length === 0) {
      logger?.info('Startup recovery complete: no active sessions found');
      return {
        recoveredSessions: 0,
        reconciledCompleted: 0,
        drainedEvents: 0,
        bufferedEvents: 0,
        skippedSlots: 0,
        sessions: [],
      };
    }

    const perSessionResults = await Promise.all(
      activeSessions.map((sessionDoc) => sequencer.recoverSession(sessionDoc))
    );

    const summary = {
      recoveredSessions: perSessionResults.length,
      reconciledCompleted: perSessionResults.reduce((acc, s) => acc + s.reconciledCompleted, 0),
      drainedEvents: perSessionResults.reduce((acc, s) => acc + s.drainedEvents, 0),
      bufferedEvents: perSessionResults.reduce((acc, s) => acc + s.bufferedEvents, 0),
      skippedSlots: perSessionResults.reduce((acc, s) => acc + s.skippedSlots.length, 0),
      sessions: perSessionResults,
    };

    logger?.info(
      {
        recoveredSessions: summary.recoveredSessions,
        reconciledCompleted: summary.reconciledCompleted,
        drainedEvents: summary.drainedEvents,
        bufferedEvents: summary.bufferedEvents,
        skippedSlots: summary.skippedSlots,
      },
      'Startup recovery completed for active sessions'
    );

    return summary;
  }

  return {
    recoverActiveSessions,
  };
}
