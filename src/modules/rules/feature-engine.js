import registry from './feature-registry.json' with { type: 'json' };
import { MISSING, getPath, jsonType, strictEqual, toBigIntExact } from './value-semantics.js';

export const FEATURE_REGISTRY = Object.freeze(registry.features.map((spec) => Object.freeze({
  ...spec,
  event_types: Object.freeze([...spec.event_types]),
  filter: spec.filter ? Object.freeze({ ...spec.filter }) : null,
})));

export const FEATURE_NAMES = new Set(FEATURE_REGISTRY.map((spec) => spec.name));

function matchesFilter(event, filter) {
  if (!filter) return true;
  const value = getPath(event, filter.field);
  if (filter.op === 'is_missing') return value === MISSING;
  if (value === MISSING) return false;
  if (filter.op === 'eq') return strictEqual(value, filter.value);
  if (filter.op === 'gte') {
    if (jsonType(value) !== 'integer' || jsonType(filter.value) !== 'integer') return false;
    return toBigIntExact(value) >= toBigIntExact(filter.value);
  }
  if (filter.op === 'lte') {
    if (jsonType(value) !== 'integer' || jsonType(filter.value) !== 'integer') return false;
    return toBigIntExact(value) <= toBigIntExact(filter.value);
  }
  return false;
}

function keyMatches(candidate, current) {
  const value = getPath(candidate, current.path);
  return value !== MISSING && strictEqual(value, current.value);
}

function toFeatureNumber(value) {
  if (typeof value !== 'bigint') return value;
  if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
  return value;
}

function aggregate(spec, candidates) {
  if (spec.agg === 'count') return candidates.length;
  if (spec.agg === 'distinct_count') {
    const distinct = new Set();
    for (const event of candidates) {
      const value = getPath(event, spec.target);
      if (value === MISSING) continue;
      const type = jsonType(value);
      let identity;
      if (type === 'integer') identity = `${type}:${toBigIntExact(value).toString()}`;
      else identity = `${type}:${JSON.stringify(value)}`;
      distinct.add(identity);
    }
    return distinct.size;
  }
  if (spec.agg === 'sum') {
    let total = 0n;
    for (const event of candidates) {
      const value = getPath(event, spec.target);
      if (value === MISSING) continue;
      if (jsonType(value) !== 'integer') continue;
      total += toBigIntExact(value);
    }
    return toFeatureNumber(total);
  }
  if (spec.agg === 'max') {
    let maximum = null;
    for (const event of candidates) {
      const value = getPath(event, spec.target);
      if (value === MISSING || jsonType(value) !== 'integer') continue;
      const exact = toBigIntExact(value);
      if (maximum === null || exact > maximum) maximum = exact;
    }
    return maximum === null ? MISSING : toFeatureNumber(maximum);
  }
  if (spec.agg === 'latest_field') {
    if (candidates.length === 0) return MISSING;
    // Do not skip the latest event if its target field is missing/null.
    return getPath(candidates[candidates.length - 1], spec.target);
  }
  if (spec.agg === 'mins_since') {
    if (candidates.length === 0) return MISSING;
    const latest = candidates[candidates.length - 1];
    const latestTs = latest._ts_ms ?? Date.parse(latest.ts);
    const currentTs = candidates._currentTsMs;
    if (!Number.isFinite(latestTs) || !Number.isFinite(currentTs)) return MISSING;
    return Math.floor((currentTs - latestTs) / 60_000);
  }
  return MISSING;
}

/**
 * Declarative historical feature engine for all 49 official Night Watch features.
 * HistoryReader must return only previously processed, non-duplicate events in seq order.
 */
export function createFeatureEngine({ featureRegistry = FEATURE_REGISTRY } = {}) {
  const specs = new Map(featureRegistry.map((spec) => [spec.name, spec]));

  async function computeFeature(name, event, historyReader) {
    const spec = specs.get(name);
    if (!spec) return MISSING;

    const currentKey = getPath(event, spec.key);
    if (currentKey === MISSING) return MISSING;

    const eventTsMs = Date.parse(event.ts);
    if (!Number.isFinite(eventTsMs)) return MISSING;

    let candidates = [];
    if (spec.window_mins !== null) {
      const fromTsMs = eventTsMs - spec.window_mins * 60_000;
      candidates = await historyReader.queryWindow({
        keyField: spec.key,
        keyValue: currentKey,
        eventTypes: spec.event_types,
        fromTsMs,
        toTsMs: eventTsMs,
      });
      candidates = candidates.filter((candidate) =>
        spec.event_types.includes(candidate.type) &&
        keyMatches(candidate, { path: spec.key, value: currentKey }) &&
        matchesFilter(candidate, spec.filter)
      );
    } else {
      const latest = await historyReader.queryLatest({
        keyField: spec.key,
        keyValue: currentKey,
        eventTypes: spec.event_types,
        filter: spec.filter,
      });
      candidates = latest ? [latest] : [];
    }

    if (spec.include_current && spec.event_types.includes(event.type) && matchesFilter(event, spec.filter)) {
      candidates.push({ ...event, _ts_ms: eventTsMs, _seq: event.seq });
    }

    // HistoryReader returns seq order; current event is appended last when it qualifies.
    candidates._currentTsMs = eventTsMs;

    const result = aggregate(spec, candidates);
    return result === null && spec.empty_value === null ? MISSING : result;
  }

  async function computeMany(names, event, historyReader) {
    const output = new Map();
    await Promise.all([...names].map(async (name) => {
      output.set(name, await computeFeature(name, event, historyReader));
    }));
    return output;
  }

  return Object.freeze({
    registry: FEATURE_REGISTRY,
    featureNames: FEATURE_NAMES,
    computeFeature,
    computeMany,
  });
}
