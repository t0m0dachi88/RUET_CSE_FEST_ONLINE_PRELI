/** Internal sentinel for absent, null, inapplicable, and unknown facts. */
export const MISSING = Symbol('NIGHT_WATCH_MISSING');

export function getPath(value, path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('[') || path.includes(']')) {
    return MISSING;
  }
  let current = value;
  for (const key of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      return MISSING;
    }
    current = current[key];
  }
  return current === null || current === undefined ? MISSING : current;
}

export function jsonType(value) {
  if (value === MISSING) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'bigint') return 'integer';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return 'integer';
  if (Array.isArray(value)) return 'array';
  return 'other';
}

export function isStrictInteger(value) {
  return typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value));
}

export function toBigIntExact(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError('Value is not an exactly represented integer');
}

export function strictEqual(left, right) {
  const leftType = jsonType(left);
  const rightType = jsonType(right);
  if (leftType !== rightType || leftType === 'missing' || leftType === 'null') return false;
  if (leftType === 'integer') return toBigIntExact(left) === toBigIntExact(right);
  return left === right;
}

export function toJsonFact(value) {
  if (value === MISSING || value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
      return Number(value);
    }
    // The public response contract requires JSON numbers. Until a lossless HTTP/BSON
    // numeric transport is configured, do not silently emit an imprecise Number.
    throw new RangeError('A fact exceeds JavaScript safe-integer JSON serialization range');
  }
  return value;
}
