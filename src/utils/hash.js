import crypto from 'node:crypto';

/**
 * Produces a deterministic canonical JSON string with recursively sorted object keys.
 * Preserves array order, `null` values, and exact JSON primitive representations,
 * while omitting object properties whose value is `undefined` (matching JSON.stringify).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalizeJson(item)));
    return `[${items.join(',')}]`;
  }

  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();

  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Computes a stable SHA-256 hex digest of a complete JSON event payload.
 * Key order differences in nested objects produce the exact same hash.
 *
 * @param {unknown} payload
 * @returns {string}
 */
export function hashPayload(payload) {
  const canonical = canonicalizeJson(payload);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}
