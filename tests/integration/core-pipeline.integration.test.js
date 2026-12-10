import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import { buildCustomer, buildSessionStart, buildLogin, buildSalaryCredit, buildTransfer } from '../fixtures/backendFixtures.js';
import { createCoreServices } from '../../src/services/index.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';

const silentLogger = createLogger({ level: 'silent' });

describe('Default core backend composition', () => {
  const activeSequencers = [];

  afterEach(async () => {
    while (activeSequencers.length) {
      await activeSequencers.pop().shutdown();
    }
  });

  async function createRuntime() {
    const mongo = createInMemoryMongo();
    const services = createCoreServices({ db: mongo.db, client: mongo.client, logger: silentLogger });
    await services.repositories.ensureAllIndexes();
    activeSequencers.push(services.sequencer);
    const app = createApp({
      config: { jsonBodyLimit: '1mb' },
      logger: silentLogger,
      db: mongo.db,
      services,
    });
    return { mongo, services, app };
  }

  it('wires the default event processor to the ledger and analyst pipeline', async () => {
    const { app, services } = await createRuntime();
    const sessionId = 'S-CORE-PIPELINE-01';

    const start = buildSessionStart({
      session_id: sessionId,
      config: {
        hold_capacity_per_hour: 2,
        gap_timeout_ms: 1500,
        accounts: [{ account_id: 'A-CORE-1', customer_id: 'C-CORE-1', balance: 10000 }],
      },
    });

    const startResponse = await request(app).post('/decide').send(start);
    expect(startResponse.status).toBe(200);
    expect(startResponse.body.decision).toBe('ACK');

    const loginResponse = await request(app)
      .post('/decide')
      .send(buildLogin({ session_id: sessionId, seq: 2 }));
    expect(loginResponse.status).toBe(200);
    expect(loginResponse.body).toEqual({
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    });

    const salaryResponse = await request(app)
      .post('/decide')
      .send(buildSalaryCredit({
        session_id: sessionId,
        seq: 3,
        account_id: 'A-CORE-1',
        customer: buildCustomer({ id: 'C-CORE-1' }),
        amount: 2500,
      }));
    expect(salaryResponse.status).toBe(200);
    expect(salaryResponse.body).toMatchObject({
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: 12500,
    });

    const account = await services.repositories.accounts.findBySessionAndAccountId(
      sessionId,
      'A-CORE-1'
    );
    expect(account.balance).toBe(12500);
    expect(account.reserved_balance).toBe(0);

    const transferResponse = await request(app)
      .post('/decide')
      .send(buildTransfer({
        session_id: sessionId,
        seq: 4,
        account_id: 'A-CORE-1',
        customer: buildCustomer({ id: 'C-CORE-1' }),
        amount: 1000,
      }));
    expect(transferResponse.status).toBe(501);
    expect(transferResponse.body).toMatchObject({ error: 'NOT_IMPLEMENTED', placeholder: true });

    // A money-out event cannot be guessed without the separately implemented Rule Engine.
    // Its placeholder must not consume seq 4 or alter the available balance.
    const session = await services.repositories.sessions.findBySessionId(sessionId);
    expect(session.sequence_state.next_seq_to_process).toBe(4);
    const afterTransfer = await services.repositories.accounts.findBySessionAndAccountId(
      sessionId,
      'A-CORE-1'
    );
    expect(afterTransfer.balance).toBe(12500);
  });
});
