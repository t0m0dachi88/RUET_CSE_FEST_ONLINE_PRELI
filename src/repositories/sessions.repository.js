import { COLLECTIONS, SESSION_STATUS, withMongoSession } from './collections.js';

export const SESSIONS_INDEXES = Object.freeze([
  {
    key: { session_id: 1 },
    name: 'uniq_sessions_session_id',
    unique: true,
  },
  {
    key: { status: 1 },
    name: 'idx_sessions_status',
  },
]);

/**
 * Repository for the `sessions` collection.
 * All session lookups and lifecycle mutations are strictly scoped by `session_id`.
 *
 * @param {import('mongodb').Db} db
 */
export function createSessionsRepository(db) {
  const collection = db.collection(COLLECTIONS.SESSIONS);

  async function ensureIndexes() {
    await collection.createIndexes(SESSIONS_INDEXES.map((spec) => ({ ...spec })));
  }

  async function create(sessionDoc, options = {}) {
    const now = new Date();
    const initialNextSeq =
      sessionDoc.sequence_state?.next_seq_to_process ??
      sessionDoc.sequence_state?.next_expected_seq ??
      2;

    const document = {
      session_id: sessionDoc.session_id,
      status: sessionDoc.status || SESSION_STATUS.ACTIVE,
      config: {
        night_start: sessionDoc.config.night_start,
        night_end: sessionDoc.config.night_end,
        hold_capacity_per_hour: sessionDoc.config.hold_capacity_per_hour,
        gap_timeout_ms: sessionDoc.config.gap_timeout_ms,
      },
      ruleset_metadata: {
        version: sessionDoc.ruleset_metadata?.version ?? null,
        default_decision: sessionDoc.ruleset_metadata?.default_decision ?? null,
        default_reason: sessionDoc.ruleset_metadata?.default_reason ?? null,
        rule_count: sessionDoc.ruleset_metadata?.rule_count ?? 0,
        compiled: Boolean(sessionDoc.ruleset_metadata?.compiled),
        updated_at_seq: sessionDoc.ruleset_metadata?.updated_at_seq ?? 1,
      },
      // Persist the raw active ruleset and its compiled JSON representation so a process
      // restart can restore the exact rules in force for this simulated night.
      active_ruleset: sessionDoc.active_ruleset ? structuredClone(sessionDoc.active_ruleset) : null,
      compiled_ruleset: sessionDoc.compiled_ruleset
        ? structuredClone(sessionDoc.compiled_ruleset)
        : null,
      sequence_state: {
        last_processed_seq: sessionDoc.sequence_state?.last_processed_seq ?? 1,
        next_expected_seq: initialNextSeq,
        next_seq_to_process: initialNextSeq,
        gap_deadline_at: sessionDoc.sequence_state?.gap_deadline_at ?? null,
        skipped_seqs: Array.isArray(sessionDoc.sequence_state?.skipped_seqs)
          ? [...sessionDoc.sequence_state.skipped_seqs]
          : [],
      },
      started_at: sessionDoc.started_at,
      ended_at: sessionDoc.ended_at ?? null,
      created_at: sessionDoc.created_at || now,
      updated_at: sessionDoc.updated_at || now,
    };

    await collection.insertOne(document, withMongoSession(options));
    return document;
  }

  async function findBySessionId(sessionId, options = {}) {
    return collection.findOne({ session_id: sessionId }, withMongoSession(options));
  }

  async function findActiveSessions(options = {}) {
    return collection
      .find({ status: SESSION_STATUS.ACTIVE }, withMongoSession(options))
      .sort({ created_at: 1 })
      .toArray();
  }

  async function markEnded(sessionId, { endedAt, seq } = {}, options = {}) {
    const now = new Date();
    const updateDoc = {
      $set: {
        status: SESSION_STATUS.ENDED,
        ended_at: endedAt || now,
        'sequence_state.gap_deadline_at': null,
        updated_at: now,
      },
    };

    if (Number.isInteger(seq)) {
      updateDoc.$set['sequence_state.last_processed_seq'] = seq;
      updateDoc.$set['sequence_state.next_expected_seq'] = seq + 1;
      updateDoc.$set['sequence_state.next_seq_to_process'] = seq + 1;
    }

    const result = await collection.findOneAndUpdate(
      { session_id: sessionId },
      updateDoc,
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );

    return result && typeof result === 'object' && 'value' in result ? result.value : result;
  }

  async function updateSequenceState(
    sessionId,
    { lastProcessedSeq, nextExpectedSeq, nextSeqToProcess, gapDeadlineAt, skippedSeqs },
    options = {}
  ) {
    const now = new Date();
    const nextSeq = nextSeqToProcess ?? nextExpectedSeq;
    const setFields = {
      updated_at: now,
    };

    if (Number.isInteger(lastProcessedSeq)) {
      setFields['sequence_state.last_processed_seq'] = lastProcessedSeq;
    }
    if (Number.isInteger(nextSeq)) {
      setFields['sequence_state.next_expected_seq'] = nextSeq;
      setFields['sequence_state.next_seq_to_process'] = nextSeq;
    }
    if (gapDeadlineAt !== undefined) {
      setFields['sequence_state.gap_deadline_at'] = gapDeadlineAt;
    }
    if (Array.isArray(skippedSeqs)) {
      setFields['sequence_state.skipped_seqs'] = [...skippedSeqs].sort((a, b) => a - b);
    }

    const result = await collection.findOneAndUpdate(
      { session_id: sessionId },
      { $set: setFields },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );

    return result && typeof result === 'object' && 'value' in result ? result.value : result;
  }

  async function setGapDeadline(sessionId, gapDeadlineAt, options = {}) {
    return updateSequenceState(sessionId, { gapDeadlineAt }, options);
  }

  async function updateRulesetMetadata(sessionId, rulesetMetadata, options = {}) {
    const now = new Date();
    const setFields = {
      ruleset_metadata: {
        version: rulesetMetadata.version ?? null,
        default_decision: rulesetMetadata.default_decision ?? null,
        default_reason: rulesetMetadata.default_reason ?? null,
        rule_count: rulesetMetadata.rule_count ?? 0,
        compiled: Boolean(rulesetMetadata.compiled),
        updated_at_seq: rulesetMetadata.updated_at_seq,
      },
      updated_at: now,
    };

    // Only replace active rules when the caller explicitly supplies them. A failed
    // RULES_UPDATE must leave both active_ruleset and compiled_ruleset untouched.
    if (Object.hasOwn(rulesetMetadata, 'active_ruleset')) {
      setFields.active_ruleset = rulesetMetadata.active_ruleset
        ? structuredClone(rulesetMetadata.active_ruleset)
        : null;
    }
    if (Object.hasOwn(rulesetMetadata, 'compiled_ruleset')) {
      setFields.compiled_ruleset = rulesetMetadata.compiled_ruleset
        ? structuredClone(rulesetMetadata.compiled_ruleset)
        : null;
    }

    const result = await collection.findOneAndUpdate(
      { session_id: sessionId },
      { $set: setFields },
      {
        returnDocument: 'after',
        ...withMongoSession(options),
      }
    );

    return result && typeof result === 'object' && 'value' in result ? result.value : result;
  }

  return {
    collectionName: COLLECTIONS.SESSIONS,
    ensureIndexes,
    create,
    findBySessionId,
    findActiveSessions,
    markEnded,
    updateSequenceState,
    setGapDeadline,
    updateRulesetMetadata,
  };
}
