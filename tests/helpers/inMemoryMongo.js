/**
 * In-memory MongoDB driver test harness for offline unit and integration tests.
 *
 * Implements:
 * - Collection CRUD (`insertOne`, `insertMany`, `findOne`, `find().sort().toArray()`, `findOneAndUpdate`)
 * - Real unique index enforcement via `createIndexes()` throwing MongoDB E11000 duplicate key errors
 * - Real multi-document transaction snapshot/commit/abort rollback semantics via `client.startSession()`
 * - Optional fault injection hooks to verify atomic rollback on mid-transaction failures
 */

function getNestedValue(doc, dottedPath) {
  const parts = dottedPath.split('.');
  let cur = doc;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function setNestedValue(doc, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object') {
      cur[key] = {};
    }
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

function matchesFilter(doc, filter = {}) {
  for (const [key, condition] of Object.entries(filter)) {
    const actual = getNestedValue(doc, key);

    if (
      condition !== null &&
      typeof condition === 'object' &&
      !(condition instanceof Date) &&
      !Array.isArray(condition)
    ) {
      if ('$in' in condition && !condition.$in.includes(actual)) {
        return false;
      }
      if ('$lt' in condition && !(actual < condition.$lt)) {
        return false;
      }
      if ('$lte' in condition && !(actual <= condition.$lte)) {
        return false;
      }
      if ('$gt' in condition && !(actual > condition.$gt)) {
        return false;
      }
      if ('$gte' in condition && !(actual >= condition.$gte)) {
        return false;
      }
      continue;
    }

    if (actual instanceof Date && condition instanceof Date) {
      if (actual.getTime() !== condition.getTime()) {
        return false;
      }
      continue;
    }

    if (actual !== condition) {
      return false;
    }
  }
  return true;
}

function applyProjection(doc, projection) {
  if (!projection) {
    return structuredClone(doc);
  }
  const out = {};
  for (const [key, include] of Object.entries(projection)) {
    if (include) {
      out[key] = structuredClone(getNestedValue(doc, key));
    }
  }
  if (!('_id' in projection) && '_id' in doc) {
    out._id = doc._id;
  }
  return out;
}

function compareDocs(a, b, sortSpec = {}) {
  for (const [key, dir] of Object.entries(sortSpec)) {
    const va = getNestedValue(a, key);
    const vb = getNestedValue(b, key);
    if (va === vb) continue;
    const cmp = va < vb ? -1 : 1;
    return dir >= 0 ? cmp : -cmp;
  }
  return 0;
}

function makeDuplicateKeyError(collectionName, indexName, keyValues) {
  const err = new Error(
    `E11000 duplicate key error collection: ${collectionName} index: ${indexName} dup key: ${JSON.stringify(keyValues)}`
  );
  err.name = 'MongoServerError';
  err.code = 11000;
  err.keyPattern = keyValues;
  return err;
}

export function createInMemoryMongo() {
  /** @type {Map<string, object[]>} */
  let committedState = new Map();
  /** @type {Map<string, object[]>} */
  const indexRegistry = new Map();
  /** @type {Map<string, Function>} */
  const failureHooks = new Map();
  let idCounter = 1;

  function ensureCollectionArray(stateMap, name) {
    if (!stateMap.has(name)) {
      stateMap.set(name, []);
    }
    return stateMap.get(name);
  }

  function cloneState(stateMap) {
    const copy = new Map();
    for (const [name, docs] of stateMap.entries()) {
      copy.set(name, structuredClone(docs));
    }
    return copy;
  }

  function getActiveState(options) {
    const session = options?.session;
    if (session && session._activeTxState) {
      return session._activeTxState;
    }
    return committedState;
  }

  function checkUniqueIndexes(stateMap, collectionName, candidateDoc) {
    const indexes = indexRegistry.get(collectionName) || [];
    const existingDocs = ensureCollectionArray(stateMap, collectionName);

    for (const index of indexes) {
      if (!index.unique) continue;
      const keyFields = Object.keys(index.key);
      const candidateTuple = keyFields.map((field) => getNestedValue(candidateDoc, field));

      const collision = existingDocs.some((existing) => {
        if (existing._id === candidateDoc._id) return false;
        return keyFields.every(
          (field, idx) => getNestedValue(existing, field) === candidateTuple[idx]
        );
      });

      if (collision) {
        const keyMap = Object.fromEntries(keyFields.map((f, i) => [f, candidateTuple[i]]));
        throw makeDuplicateKeyError(collectionName, index.name || keyFields.join('_'), keyMap);
      }
    }
  }

  function maybeRunFailureHook(collectionName, op, payload) {
    const hook = failureHooks.get(`${collectionName}:${op}`);
    if (hook) {
      hook(payload);
    }
  }

  function createCollectionHandle(name) {
    ensureCollectionArray(committedState, name);
    if (!indexRegistry.has(name)) {
      indexRegistry.set(name, []);
    }

    return {
      collectionName: name,

      async createIndexes(specs) {
        const list = indexRegistry.get(name);
        for (const spec of specs) {
          const exists = list.some((idx) => idx.name === spec.name);
          if (!exists) {
            list.push(structuredClone(spec));
          }
        }
        return specs.map((s) => s.name);
      },

      async listIndexes() {
        return {
          toArray: async () => structuredClone(indexRegistry.get(name) || []),
        };
      },

      async insertOne(doc, options = {}) {
        maybeRunFailureHook(name, 'insertOne', doc);
        const stateMap = getActiveState(options);
        const docs = ensureCollectionArray(stateMap, name);
        const copy = { _id: `id-${idCounter++}`, ...structuredClone(doc) };
        checkUniqueIndexes(stateMap, name, copy);
        docs.push(copy);
        return { acknowledged: true, insertedId: copy._id };
      },

      async insertMany(inputDocs, options = {}) {
        maybeRunFailureHook(name, 'insertMany', inputDocs);
        const stateMap = getActiveState(options);
        const docs = ensureCollectionArray(stateMap, name);
        const insertedIds = {};

        for (let i = 0; i < inputDocs.length; i++) {
          const copy = { _id: `id-${idCounter++}`, ...structuredClone(inputDocs[i]) };
          checkUniqueIndexes(stateMap, name, copy);
          docs.push(copy);
          insertedIds[i] = copy._id;
        }

        return { acknowledged: true, insertedCount: inputDocs.length, insertedIds };
      },

      async findOne(filter = {}, options = {}) {
        const stateMap = getActiveState(options);
        const docs = ensureCollectionArray(stateMap, name);
        const found = docs.find((doc) => matchesFilter(doc, filter));
        if (!found) return null;
        return applyProjection(found, options.projection);
      },

      find(filter = {}, options = {}) {
        let sortSpec = null;
        return {
          sort(spec) {
            sortSpec = spec;
            return this;
          },
          async toArray() {
            const stateMap = getActiveState(options);
            const docs = ensureCollectionArray(stateMap, name);
            let matched = docs.filter((doc) => matchesFilter(doc, filter));
            if (sortSpec) {
              matched = [...matched].sort((a, b) => compareDocs(a, b, sortSpec));
            }
            return matched.map((doc) => applyProjection(doc, options.projection));
          },
        };
      },

      async findOneAndUpdate(filter, update, options = {}) {
        maybeRunFailureHook(name, 'findOneAndUpdate', { filter, update });
        const stateMap = getActiveState(options);
        const docs = ensureCollectionArray(stateMap, name);
        const idx = docs.findIndex((doc) => matchesFilter(doc, filter));

        if (idx === -1) {
          if (!options.upsert) {
            return null;
          }

          const created = { _id: `id-${idCounter++}` };
          for (const [k, v] of Object.entries(filter)) {
            if (v === null || typeof v !== 'object' || v instanceof Date) {
              setNestedValue(created, k, structuredClone(v));
            }
          }
          if (update.$setOnInsert) {
            for (const [k, v] of Object.entries(update.$setOnInsert)) {
              setNestedValue(created, k, structuredClone(v));
            }
          }
          if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
              setNestedValue(created, k, structuredClone(v));
            }
          }
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              const cur = getNestedValue(created, k) || 0;
              setNestedValue(created, k, cur + v);
            }
          }
          checkUniqueIndexes(stateMap, name, created);
          docs.push(created);
          return options.returnDocument === 'after' ? structuredClone(created) : null;
        }

        const before = structuredClone(docs[idx]);
        const updated = structuredClone(docs[idx]);

        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            const cur = getNestedValue(updated, k) || 0;
            setNestedValue(updated, k, cur + v);
          }
        }

        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            setNestedValue(updated, k, structuredClone(v));
          }
        }

        checkUniqueIndexes(stateMap, name, updated);
        docs[idx] = updated;
        return options.returnDocument === 'after' ? structuredClone(updated) : before;
      },
    };
  }

  const db = {
    databaseName: 'night_watch_memory',
    collection(name) {
      return createCollectionHandle(name);
    },
    async command(cmd) {
      if (cmd?.ping === 1) return { ok: 1 };
      return { ok: 1 };
    },
  };

  const client = {
    startSession() {
      let active = false;
      const session = {
        _activeTxState: null,
        startTransaction() {
          active = true;
          session._activeTxState = cloneState(committedState);
        },
        inTransaction() {
          return active;
        },
        async commitTransaction() {
          if (!active) return;
          // Re-verify unique constraints against latest committed state for concurrent transactions
          for (const [colName, docs] of session._activeTxState.entries()) {
            const committedDocs = ensureCollectionArray(committedState, colName);
            const committedIds = new Set(committedDocs.map((d) => d._id));
            const newDocs = docs.filter((d) => !committedIds.has(d._id));
            for (const newDoc of newDocs) {
              checkUniqueIndexes(committedState, colName, newDoc);
            }
          }
          // Merge cleanly: replace with transaction snapshot (safe for non-conflicting concurrent sessions)
          for (const [colName, docs] of session._activeTxState.entries()) {
            const committedDocs = ensureCollectionArray(committedState, colName);
            const txById = new Map(docs.map((d) => [d._id, d]));
            const merged = committedDocs.map((d) => (txById.has(d._id) ? txById.get(d._id) : d));
            const existingIds = new Set(committedDocs.map((d) => d._id));
            for (const d of docs) {
              if (!existingIds.has(d._id)) {
                merged.push(d);
              }
            }
            committedState.set(colName, merged);
          }
          active = false;
          session._activeTxState = null;
        },
        async abortTransaction() {
          active = false;
          session._activeTxState = null;
        },
        async endSession() {
          active = false;
          session._activeTxState = null;
        },
      };
      return session;
    },
  };

  return {
    db,
    client,
    getIndexes(collectionName) {
      return structuredClone(indexRegistry.get(collectionName) || []);
    },
    getAllDocuments(collectionName) {
      return structuredClone(committedState.get(collectionName) || []);
    },
    injectFailure(collectionName, op, hookFn) {
      failureHooks.set(`${collectionName}:${op}`, hookFn);
    },
    clearFailures() {
      failureHooks.clear();
    },
  };
}
