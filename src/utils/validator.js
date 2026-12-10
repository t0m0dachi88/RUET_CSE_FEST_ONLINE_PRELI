import Ajv from 'ajv';

/**
 * Creates a configured AJV JSON Schema validator instance.
 *
 * @param {import('ajv').Options} [options]
 * @returns {Ajv}
 */
export function createValidator(options = {}) {
  return new Ajv({
    allErrors: true,
    strict: true,
    ...options,
  });
}
