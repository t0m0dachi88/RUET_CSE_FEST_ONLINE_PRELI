import { DateTime } from 'luxon';

export const DHAKA_ZONE = 'Asia/Dhaka';

/**
 * Exact Night Watch timestamp pattern per Problem Statement §7.2:
 * `YYYY-MM-DDTHH:MM:SS+06:00` (whole seconds, Bangladesh Standard Time).
 */
export const NIGHT_WATCH_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;

/**
 * Exact Night Watch calendar date pattern (`YYYY-MM-DD`, e.g., `counterparty.first_seen`).
 */
export const NIGHT_WATCH_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns the current time in Asia/Dhaka (UTC+06:00).
 *
 * @returns {DateTime}
 */
export function nowDhaka() {
  return DateTime.now().setZone(DHAKA_ZONE);
}

/**
 * Parses an ISO-8601 timestamp string using Luxon.
 * Preserved for Sprint 1 compatibility.
 *
 * @param {string} isoString
 * @returns {DateTime}
 */
export function parseIsoTimestamp(isoString) {
  if (typeof isoString !== 'string') {
    return DateTime.invalid('Timestamp must be a string');
  }
  return DateTime.fromISO(isoString, { setZone: true });
}

/**
 * Strictly parses a Night Watch competition timestamp (`YYYY-MM-DDTHH:MM:SS+06:00`).
 * Rejects missing timezone, non-+06:00 offsets, fractional seconds, date-only strings,
 * and impossible calendar dates (e.g. Feb 30 or hour 25).
 *
 * @param {unknown} value
 * @returns {DateTime}
 */
export function parseNightWatchTimestamp(value) {
  if (typeof value !== 'string' || !NIGHT_WATCH_TIMESTAMP_REGEX.test(value)) {
    return DateTime.invalid('Timestamp must match YYYY-MM-DDTHH:MM:SS+06:00');
  }

  const parsed = DateTime.fromISO(value, { setZone: true });
  if (!parsed.isValid || parsed.offset !== 360) {
    return DateTime.invalid('Timestamp is not a valid Asia/Dhaka calendar date/time');
  }

  // Confirm round-trip calendar components match input (guards against overflow edge cases)
  const expectedPrefix = parsed.toFormat("yyyy-MM-dd'T'HH:mm:ss");
  if (`${expectedPrefix}+06:00` !== value) {
    return DateTime.invalid('Timestamp calendar date/time is invalid');
  }

  return parsed;
}

/**
 * Checks whether a value is a valid Night Watch timestamp (`YYYY-MM-DDTHH:MM:SS+06:00`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidNightWatchTimestamp(value) {
  return parseNightWatchTimestamp(value).isValid;
}

/**
 * Converts a validated Night Watch timestamp string to a JavaScript Date (UTC epoch).
 *
 * @param {string} value
 * @returns {Date}
 */
export function toNightWatchDate(value) {
  const parsed = parseNightWatchTimestamp(value);
  if (!parsed.isValid) {
    throw new Error(`Invalid Night Watch timestamp: ${parsed.invalidReason}`);
  }
  return parsed.toJSDate();
}

/**
 * Strictly validates a Night Watch date string (`YYYY-MM-DD`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidNightWatchDate(value) {
  if (typeof value !== 'string' || !NIGHT_WATCH_DATE_REGEX.test(value)) {
    return false;
  }

  const parsed = DateTime.fromFormat(value, 'yyyy-MM-dd', { zone: DHAKA_ZONE });
  if (!parsed.isValid) {
    return false;
  }

  return parsed.toFormat('yyyy-MM-dd') === value;
}
