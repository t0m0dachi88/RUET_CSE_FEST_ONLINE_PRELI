import { createValidator } from '../../utils/validator.js';
import { AppError, ERROR_CODES } from '../../utils/errors.js';
import {
  isValidNightWatchTimestamp,
  isValidNightWatchDate,
  parseNightWatchTimestamp,
} from '../../utils/time.js';
import {
  EVENT_TYPES,
  VALID_EVENT_TYPE_SET,
  MONEY_EVENT_TYPES,
} from './constants.js';
import { EVENT_SCHEMAS } from './schemas.js';

const ENVELOPE_REQUIRED_KEYS = ['session_id', 'seq', 'type', 'ts', 'received_at'];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves a JSON Pointer (from AJV `instancePath`) against an event object
 * and returns both the value and its immediate parent container.
 *
 * @param {object} root
 * @param {string} instancePath
 */
function resolvePointerWithParent(root, instancePath) {
  if (!instancePath) {
    return { parent: null, key: null, value: root };
  }

  const segments = instancePath
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

  let parent = null;
  let current = root;
  let lastKey = null;

  for (const segment of segments) {
    if (current === null || typeof current !== 'object') {
      return { parent: null, key: null, value: undefined };
    }
    parent = current;
    lastKey = segment;
    current = current[segment];
  }

  return { parent, key: lastKey, value: current };
}

/**
 * Classifies AJV validation errors into official Night Watch §8.4 error codes:
 * - `MISSING_FIELD`: a required field is absent, or a required non-nullable property has value `null`.
 * - `INVALID_FIELD`: wrong JSON type, impossible value, unknown enum, or malformed timestamp/date.
 *
 * @param {import('ajv').ErrorObject[]} errors
 * @param {object} payload
 */
function classifyAjvErrors(errors, payload) {
  for (const err of errors) {
    if (err.keyword === 'required') {
      const missingField = err.params?.missingProperty;
      const location = err.instancePath ? `${err.instancePath}/${missingField}` : `/${missingField}`;
      return new AppError({
        statusCode: 400,
        code: ERROR_CODES.MISSING_FIELD,
        message: `Missing required field: ${location}`,
      });
    }

    if (err.keyword === 'type' || err.keyword === 'enum' || err.keyword === 'format') {
      const { parent, value } = resolvePointerWithParent(payload, err.instancePath);
      // Required property set to `null` counts as MISSING_FIELD per §8.4
      // (Note: `memo` and `counterparty.first_seen` allow null in schema so they never trigger errors when null)
      if (value === null && parent !== null && !Array.isArray(parent)) {
        return new AppError({
          statusCode: 400,
          code: ERROR_CODES.MISSING_FIELD,
          message: `Required field cannot be null: ${err.instancePath}`,
        });
      }
    }
  }

  const first = errors[0];
  const path = first?.instancePath || '/';
  return new AppError({
    statusCode: 400,
    code: ERROR_CODES.INVALID_FIELD,
    message: `Invalid field at ${path}: ${first?.message || 'validation failed'}`,
  });
}

/**
 * Creates the Night Watch AJV event validator covering all 15 official event types
 * and session/account reference verification.
 */
export function createEventValidator() {
  const ajv = createValidator({ allErrors: true, strict: true });

  ajv.addFormat('night-watch-timestamp', {
    type: 'string',
    validate: isValidNightWatchTimestamp,
  });

  ajv.addFormat('night-watch-date', {
    type: 'string',
    validate: isValidNightWatchDate,
  });

  const compiledSchemas = new Map();
  for (const [eventType, schema] of Object.entries(EVENT_SCHEMAS)) {
    compiledSchemas.set(eventType, ajv.compile(schema));
  }

  /**
   * Validates the JSON structure, envelope, event type, data types, enums, amounts,
   * nested objects, and timestamps for an incoming event.
   *
   * Throws `AppError` with exact Night Watch §8.4 HTTP status and error code on failure.
   *
   * @param {unknown} payload
   * @returns {object}
   */
  function validateStructure(payload) {
    if (!isPlainObject(payload)) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.MALFORMED_JSON,
        message: 'Event payload must be a JSON object',
      });
    }

    // 1. Validate `type` presence and known event type before dispatching schema
    if (!Object.hasOwn(payload, 'type') || payload.type === undefined || payload.type === null) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.MISSING_FIELD,
        message: 'Missing required field: /type',
      });
    }

    if (typeof payload.type !== 'string') {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
        message: 'Field /type must be a string',
      });
    }

    if (!VALID_EVENT_TYPE_SET.has(payload.type)) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_TYPE,
        message: `Unknown event type: ${payload.type}`,
      });
    }

    // 2. Check other envelope required fields for absence/null so MISSING_FIELD is prioritized
    for (const key of ENVELOPE_REQUIRED_KEYS) {
      if (!Object.hasOwn(payload, key) || payload[key] === undefined || payload[key] === null) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.MISSING_FIELD,
          message: `Missing required field: /${key}`,
        });
      }
    }

    // 3. Validate type-specific AJV schema (additionalProperties: true on every object)
    const validate = compiledSchemas.get(payload.type);
    const valid = validate(payload);
    if (!valid) {
      throw classifyAjvErrors(validate.errors || [], payload);
    }

    // 4. Cross-field semantic checks for SESSION_START
    if (payload.type === EVENT_TYPES.SESSION_START) {
      const startDt = parseNightWatchTimestamp(payload.config.night_start);
      const endDt = parseNightWatchTimestamp(payload.config.night_end);
      if (endDt.toMillis() < startDt.toMillis()) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.INVALID_FIELD,
          message: 'config.night_end cannot be earlier than config.night_start',
        });
      }

      const seenAccountIds = new Set();
      for (const account of payload.config.accounts) {
        if (seenAccountIds.has(account.account_id)) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.INVALID_FIELD,
            message: `Duplicate account_id in config.accounts: ${account.account_id}`,
          });
        }
        seenAccountIds.add(account.account_id);
      }
    }

    return payload;
  }

  /**
   * Validates session and account references against persisted session state.
   *
   * - Non-`SESSION_START` events require an existing session (`400 UNKNOWN_SESSION`).
   * - Money events require `account_id` in session accounts (`400 UNKNOWN_ACCOUNT`).
   * - `INTERNAL` transfers additionally require `counterparty.account_id` in session accounts (`400 UNKNOWN_ACCOUNT`).
   *
   * @param {object} event - Structurally validated event
   * @param {object} deps
   * @param {object} deps.sessionsRepo
   * @param {object} deps.accountsRepo
   * @param {import('mongodb').ClientSession} [deps.mongoSession]
   * @returns {Promise<{ session: object | null }>}
   */
  async function validateReferences(event, { sessionsRepo, accountsRepo, mongoSession } = {}) {
    if (event.type === EVENT_TYPES.SESSION_START) {
      return { session: null };
    }

    const session = await sessionsRepo.findBySessionId(event.session_id, {
      session: mongoSession,
    });

    if (!session) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_SESSION,
        message: `Unknown session_id: ${event.session_id}`,
      });
    }

    if (MONEY_EVENT_TYPES.has(event.type)) {
      const requiredAccountIds = [event.account_id];
      if (event.type === EVENT_TYPES.TRANSFER && event.rail === 'INTERNAL') {
        requiredAccountIds.push(event.counterparty.account_id);
      }

      const existingIds = await accountsRepo.findExistingAccountIds(
        event.session_id,
        requiredAccountIds,
        { session: mongoSession }
      );

      for (const accountId of requiredAccountIds) {
        if (!existingIds.has(accountId)) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.UNKNOWN_ACCOUNT,
            message: `Account ${accountId} does not exist in session ${event.session_id}`,
          });
        }
      }
    }

    return { session };
  }

  /**
   * Runs full structural and reference validation for an event.
   *
   * @param {unknown} payload
   * @param {object} deps
   */
  async function validateEvent(payload, deps) {
    const validated = validateStructure(payload);
    const refResult = await validateReferences(validated, deps);
    return { event: validated, session: refResult.session };
  }

  return {
    validateStructure,
    validateReferences,
    validateEvent,
  };
}
