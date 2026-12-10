/**
 * Creates the read-only per-session history interface consumed by the Rule Engine.
 *
 * The repository returns only PROCESSED, non-pending events in sequence order. The reader
 * converts persisted records back to their original event payloads and supplies normalized
 * timestamps for feature calculations. It never mutates history.
 *
 * @param {object} options
 * @param {ReturnType<import('../../repositories/events.repository.js').createEventsRepository>} options.eventsRepo
 * @param {string} options.sessionId
 * @param {import('mongodb').ClientSession} [options.mongoSession]
 */
export function createSessionHistoryReader({ eventsRepo, sessionId, mongoSession }) {
  const keyFilters = Object.freeze({
    account_id: 'accountId',
    'customer.id': 'customerId',
    card_id: 'cardId',
    device_id: 'deviceId',
    'counterparty.account_id': 'counterpartyAccountId',
  });

  function toHistoryEvent(document) {
    const payload = structuredClone(document.payload);
    return {
      ...payload,
      _seq: document.seq,
      _ts_ms: document.ts_date instanceof Date
        ? document.ts_date.getTime()
        : new Date(document.ts).getTime(),
    };
  }

  function getPath(value, path) {
    return String(path).split('.').reduce((current, key) => {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      return current[key];
    }, value);
  }

  async function queryWindow({ keyField, keyValue, eventTypes, fromTsMs, toTsMs }) {
    const mappedFilter = keyFilters[keyField];
    if (!mappedFilter || !Array.isArray(eventTypes) || eventTypes.length === 0) {
      return [];
    }

    const documents = await eventsRepo.findProcessedHistory(
      sessionId,
      {
        [mappedFilter]: keyValue,
        types: [...eventTypes],
        fromTs: new Date(fromTsMs),
        toTs: new Date(toTsMs),
      },
      { session: mongoSession }
    );

    return documents.map(toHistoryEvent);
  }

  async function queryLatest({ keyField, keyValue, eventTypes, filter = null }) {
    const mappedFilter = keyFilters[keyField];
    if (!mappedFilter || !Array.isArray(eventTypes) || eventTypes.length === 0) {
      return null;
    }

    const documents = await eventsRepo.findProcessedHistory(
      sessionId,
      {
        [mappedFilter]: keyValue,
        types: [...eventTypes],
      },
      { session: mongoSession }
    );

    for (let index = documents.length - 1; index >= 0; index -= 1) {
      const event = toHistoryEvent(documents[index]);
      if (filter) {
        const actual = getPath(event, filter.field);
        if (filter.op === 'is_missing') {
          if (actual !== undefined && actual !== null) continue;
        } else if (filter.op === 'eq') {
          if (actual === undefined || actual === null || typeof actual !== typeof filter.value || actual !== filter.value) continue;
        } else if (filter.op === 'gte' || filter.op === 'lte') {
          if (!Number.isSafeInteger(actual) || !Number.isSafeInteger(filter.value)) continue;
          if (filter.op === 'gte' ? actual < filter.value : actual > filter.value) continue;
        } else {
          continue;
        }
      }
      return event;
    }

    return null;
  }

  async function getLatestBeneficiaryAddTsMs(customerId, counterpartyAccountId) {
    const documents = await eventsRepo.findProcessedHistory(
      sessionId,
      {
        customerId,
        types: ['BENEFICIARY_ADD'],
      },
      { session: mongoSession }
    );

    for (let index = documents.length - 1; index >= 0; index -= 1) {
      const event = documents[index].payload;
      if (event?.beneficiary?.account_id === counterpartyAccountId) {
        const tsDate = documents[index].ts_date instanceof Date
          ? documents[index].ts_date
          : new Date(event.ts);
        return tsDate.getTime();
      }
    }

    return null;
  }

  return Object.freeze({
    queryWindow,
    queryLatest,
    getLatestBeneficiaryAddTsMs,
  });
}
