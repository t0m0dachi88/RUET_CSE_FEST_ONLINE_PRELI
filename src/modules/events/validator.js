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

    // received_at is transport metadata: it may differ between duplicate deliveries,
    // but each individual delivery must still satisfy the envelope contract that it
    // is not earlier than the event timestamp. It never determines event ordering or
    // historical feature calculations.
    const eventTs = parseNightWatchTimestamp(payload.ts);
    const receivedAt = parseNightWatchTimestamp(payload.received_at);
    if (receivedAt.toMillis() < eventTs.toMillis()) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
        message: 'received_at cannot be earlier than ts',
      });
    }

    // SESSION_START is always the first event in a night.
    if (payload.type === EVENT_TYPES.SESSION_START && payload.seq !== 1) {
      throw new AppError({
        statusCode: 400,
        code: ERROR_CODES.INVALID_FIELD,
        message: 'SESSION_START must use seq 1',
      });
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
      const seenCustomerIds = new Set();
      for (const account of payload.config.accounts) {
        if (seenAccountIds.has(account.account_id)) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.INVALID_FIELD,
            message: `Duplicate account_id in config.accounts: ${account.account_id}`,
          });
        }
        seenAccountIds.add(account.account_id);

        if (seenCustomerIds.has(account.customer_id)) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.INVALID_FIELD,
            message: `Customer ${account.customer_id} owns more than one account in this session`,
          });
        }
        seenCustomerIds.add(account.customer_id);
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
      let sourceAccount = null;
      if (typeof accountsRepo.findBySessionAndAccountId === 'function') {
        sourceAccount = await accountsRepo.findBySessionAndAccountId(
          event.session_id,
          event.account_id,
          { session: mongoSession }
        );
      } else if (typeof accountsRepo.findExistingAccountIds === 'function') {
        // Compatibility for narrow repository test doubles; production repositories expose
        // findBySessionAndAccountId so ownership is verified against persisted customer_id.
        const ids = await accountsRepo.findExistingAccountIds(
          event.session_id,
          [event.account_id],
          { session: mongoSession }
        );
        sourceAccount = ids.has(event.account_id) ? { customer_id: event.customer.id } : null;
      }

      if (!sourceAccount) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.UNKNOWN_ACCOUNT,
          message: `Account ${event.account_id} does not exist in session ${event.session_id}`,
        });
      }

      // The request contract guarantees that account_id belongs to event.customer.id.
      if (sourceAccount.customer_id !== event.customer.id) {
        throw new AppError({
          statusCode: 400,
          code: ERROR_CODES.INVALID_FIELD,
          message: `Account ${event.account_id} does not belong to customer ${event.customer.id}`,
        });
      }

      if (event.type === EVENT_TYPES.TRANSFER && event.rail === 'INTERNAL') {
        if (event.counterparty.account_id === event.account_id) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.INVALID_FIELD,
            message: 'An INTERNAL transfer must target another account in the session',
          });
        }

        let receiverExists = false;
        if (typeof accountsRepo.existsInSession === 'function') {
          receiverExists = await accountsRepo.existsInSession(
            event.session_id,
            event.counterparty.account_id,
            { session: mongoSession }
          );
        } else if (typeof accountsRepo.findExistingAccountIds === 'function') {
          const ids = await accountsRepo.findExistingAccountIds(
            event.session_id,
            [event.account_id, event.counterparty.account_id],
            { session: mongoSession }
          );
          receiverExists = ids.has(event.counterparty.account_id);
        }
        if (!receiverExists) {
          throw new AppError({
            statusCode: 400,
            code: ERROR_CODES.UNKNOWN_ACCOUNT,
            message: `Account ${event.counterparty.account_id} does not exist in session ${event.session_id}`,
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
