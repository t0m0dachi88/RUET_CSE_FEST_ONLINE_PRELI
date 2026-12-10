/**
 * Standard error codes used across the HTTP API foundation.
 * Competition error codes follow Section 8.4 of the Night Watch Problem Statement.
 */
export const ERROR_CODES = Object.freeze({
  // Official Night Watch competition error codes (Problem Statement §8.4)
  MALFORMED_JSON: 'MALFORMED_JSON',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_FIELD: 'INVALID_FIELD',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  UNKNOWN_SESSION: 'UNKNOWN_SESSION',
  UNKNOWN_ACCOUNT: 'UNKNOWN_ACCOUNT',
  PAYLOAD_MISMATCH: 'PAYLOAD_MISMATCH',
  STALE_SEQ: 'STALE_SEQ',
  COMPILATION_FAILED: 'COMPILATION_FAILED',

  // Internal / Sprint foundation operational codes
  NOT_FOUND: 'NOT_FOUND',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  CONFIG_ERROR: 'CONFIG_ERROR',
  DATABASE_ERROR: 'DATABASE_ERROR',
});

/**
 * Operational HTTP/application error with explicit status code and machine-readable code.
 */
export class AppError extends Error {
  /**
   * @param {object} options
   * @param {number} options.statusCode
   * @param {string} options.code
   * @param {string} [options.message]
   * @param {object} [options.details]
   * @param {boolean} [options.exposeDetails=false]
   */
  constructor({ statusCode, code, message, details, exposeDetails = false }) {
    super(message || code);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.exposeDetails = exposeDetails;
    this.isOperational = true;
  }
}
