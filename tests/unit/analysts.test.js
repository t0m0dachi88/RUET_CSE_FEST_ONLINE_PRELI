import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createInMemoryMongo } from '../helpers/inMemoryMongo.js';
import { createRepositories, EVENT_STATUS, HOLD_STATUS } from '../../src/repositories/index.js';
import { createLedgerService } from '../../src/modules/ledger/index.js';
import { ANALYSTS_MODULE_STATUS, createAnalystService } from '../../src/modules/analysts/index.js';
import { toNightWatchDate } from '../../src/utils/time.js';

function makeTransferPayload(overrides = {}) {
  return {
    session_id: 'S-1',
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:01+06:00',
    customer: {
      id: 'C-1',
      segment: 'SALARIED',
      age_band: '26-35',
      account_age_days: 365,
      last_active_days: 1,
      avg_monthly_out: 30000,
      home_geo: 'Dhaka',
    },
    account_id: 'A-1',
    amount: 10000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: {
      account_id: 'X-777',
      bank: 'Eastern Bank',
      name: 'Suspicious Payee',
      first_seen: null,
    },
    ...overrides,
  };
}

async function seedEvent(repos, payload, status = EVENT_STATUS.PROCESSED) {
  return repos.events.insert({
    session_id: payload.session_id,
    seq: payload.seq,
    type: payload.type,
    ts: payload.ts,
    ts_date: toNightWatchDate(payload.ts),
    received_at: payload.received_at || payload.ts,
    status,
    payload_hash: `hash-${payload.session_id}-${payload.seq}`,
    payload,
  });
}

describe('Analyst Processing Service Unit Tests', () => {
  let mongo;
  let repos;
  let ledgerService;
  let analystService;

  beforeEach(async () => {
    mongo = createInMemoryMongo();
    repos = createRepositories({ db: mongo.db, client: mongo.client });
    await repos.ensureAllIndexes();

    ledgerService = createLedgerService({
      accountsRepo: repos.accounts,
      holdsRepo: repos.holds,
      ledgerRepo: repos.ledger,
      transactionManager: repos.transactionManager,
    });

    analystService = createAnalystService({
      holdsRepo: repos.holds,
      analystCapacitiesRepo: repos.analystCapacities,
      confirmedFraudPayeesRepo: repos.confirmedFraudPayees,
      eventsRepo: repos.events,
      ledgerService,
      transactionManager: repos.transactionManager,
    });

    await repos.accounts.insertManyForSession('S-1', [
      { account_id: 'A-1', customer_id: 'C-1', balance: 50000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 10000 },
    ]);
  });

  describe('Module exports & Dhaka hour bucketing', () => {
    it('exports implemented status and factory', () => {
      expect(ANALYSTS_MODULE_STATUS).toBe('implemented');
      expect(typeof createAnalystService).toBe('function');
    });

    it('computes exact Asia/Dhaka hour buckets including midnight rollover', () => {
      expect(analystService.getDhakaHourBucket('2026-12-10T22:00:00+06:00')).toBe('2026-12-10T22');
      expect(analystService.getDhakaHourBucket('2026-12-10T23:59:59+06:00')).toBe('2026-12-10T23');
      expect(analystService.getDhakaHourBucket('2026-12-11T00:00:00+06:00')).toBe('2026-12-11T00');
      expect(analystService.getDhakaHourBucket('2026-12-11T03:45:12+06:00')).toBe('2026-12-11T03');
    });

    it('rejects non-+06:00 or malformed timestamps', () => {
      expect(() => analystService.getDhakaHourBucket('2026-12-10T22:00:00Z')).toThrow();
      expect(() => analystService.getDhakaHourBucket('not-a-timestamp')).toThrow();
    });
  });

  describe('Hourly analyst hold capacity (§10.3)', () => {
    it('enforces capacity limit per Dhaka hour, isolates hours and sessions, and never decrements on verdict', async () => {
      expect(await analystService.getHourCapacityUsage('S-1', '2026-12-10T23')).toBe(0);

      const c1 = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: '2026-12-10T23:10:00+06:00',
        capacityLimit: 2,
      });
      expect(c1).toEqual({
        allowed: true,
        usedHolds: 1,
        capacityLimit: 2,
        hourBucket: '2026-12-10T23',
      });

      const c2 = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: '2026-12-10T23:59:59+06:00',
        capacityLimit: 2,
      });
      expect(c2).toEqual({
        allowed: true,
        usedHolds: 2,
        capacityLimit: 2,
        hourBucket: '2026-12-10T23',
      });

      // 3rd hold in same Dhaka hour is rejected without incrementing counter
      const c3 = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: '2026-12-10T23:59:59+06:00',
        capacityLimit: 2,
      });
      expect(c3).toEqual({
        allowed: false,
        usedHolds: 2,
        capacityLimit: 2,
        hourBucket: '2026-12-10T23',
      });

      // Next Dhaka hour (00:00:00+06:00) starts fresh
      const nextHour = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: '2026-12-11T00:00:00+06:00',
        capacityLimit: 2,
      });
      expect(nextHour).toEqual({
        allowed: true,
        usedHolds: 1,
        capacityLimit: 2,
        hourBucket: '2026-12-11T00',
      });

      // Separate session S-2 in 23:xx hour starts fresh
      const otherSession = await analystService.consumeHoldCapacity({
        sessionId: 'S-2',
        eventTs: '2026-12-10T23:15:00+06:00',
        capacityLimit: 2,
      });
      expect(otherSession.allowed).toBe(true);
      expect(otherSession.usedHolds).toBe(1);

      // Capacity limit 0 never allows a hold
      const zeroCap = await analystService.consumeHoldCapacity({
        sessionId: 'S-3',
        eventTs: '2026-12-10T23:15:00+06:00',
        capacityLimit: 0,
      });
      expect(zeroCap).toEqual({
        allowed: false,
        usedHolds: 0,
        capacityLimit: 0,
        hourBucket: '2026-12-10T23',
      });
    });

    it('NEVER frees hourly capacity when an analyst resolves a hold', async () => {
      const t1 = makeTransferPayload({ seq: 2, ts: '2026-12-10T22:10:00+06:00', amount: 5000 });
      await seedEvent(repos, t1, EVENT_STATUS.PROCESSED);

      const cap = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: t1.ts,
        capacityLimit: 1,
      });
      expect(cap.allowed).toBe(true);

      await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: t1,
        dhakaHourKey: cap.hourBucket,
      });

      // Analyst resolves hold as FRAUD
      const verdictRes = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 3,
        refSeq: 2,
        verdict: 'FRAUD',
      });
      expect(verdictRes.holdResolved).toBe(true);

      // Hourly capacity remains at 1/1 (monotonic; never decremented!)
      expect(await analystService.getHourCapacityUsage('S-1', '2026-12-10T22')).toBe(1);
      const retryCap = await analystService.consumeHoldCapacity({
        sessionId: 'S-1',
        eventTs: '2026-12-10T22:50:00+06:00',
        capacityLimit: 1,
      });
      expect(retryCap.allowed).toBe(false);
    });
  });

  describe('Confirmed fraud payees & analyst verdict resolution (§10.4)', () => {
    it('confirms fraud payees idempotently and isolates per session', async () => {
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-777')).toBe(false);

      const first = await analystService.confirmFraudPayee({
        sessionId: 'S-1',
        counterpartyAccountId: 'X-777',
        verdictSeq: 5,
        refTransferSeq: 2,
      });
      expect(first).toEqual({ newlyConfirmed: true });
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-777')).toBe(true);
      expect(await analystService.isConfirmedFraudPayee('S-2', 'X-777')).toBe(false);

      const second = await analystService.confirmFraudPayee({
        sessionId: 'S-1',
        counterpartyAccountId: 'X-777',
        verdictSeq: 6,
        refTransferSeq: 2,
      });
      expect(second).toEqual({ newlyConfirmed: false });
    });

    it('FRAUD verdict on OPEN INTERNAL transfer hold releases funds without crediting receiver and confirms payee', async () => {
      const internalTransfer = makeTransferPayload({
        seq: 2,
        rail: 'INTERNAL',
        amount: 12000,
        counterparty: {
          account_id: 'A-2',
          bank: 'Byte City Bank',
          name: 'Mule Account',
          first_seen: null,
        },
      });
      await seedEvent(repos, internalTransfer, EVENT_STATUS.PROCESSED);
      await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: internalTransfer,
        dhakaHourKey: '2026-12-10T22',
      });

      const res = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 3,
        refSeq: 2,
        verdict: 'FRAUD',
      });

      expect(res).toMatchObject({
        holdResolved: true,
        resolution: HOLD_STATUS.RELEASED,
        fraudPayeeConfirmed: true,
        counterpartyAccountId: 'A-2',
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
      expect((await ledgerService.getAccountState('S-1', 'A-1')).reserved_balance).toBe(0);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(10000);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'A-2')).toBe(true);

      // Repeated verdicts (LEGIT or FRAUD) apply ZERO money effect and never un-confirm payee
      const repeatLegit = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 4,
        refSeq: 2,
        verdict: 'LEGIT',
      });
      expect(repeatLegit).toMatchObject({
        holdResolved: false,
        resolution: null,
        fraudPayeeConfirmed: false,
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(10000);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'A-2')).toBe(true);
    });

    it('LEGIT verdict on OPEN INTERNAL transfer hold captures funds and credits receiver without confirming fraud', async () => {
      const internalTransfer = makeTransferPayload({
        seq: 2,
        rail: 'INTERNAL',
        amount: 15000,
        counterparty: {
          account_id: 'A-2',
          bank: 'Byte City Bank',
          name: 'Friend Account',
          first_seen: null,
        },
      });
      await seedEvent(repos, internalTransfer, EVENT_STATUS.PROCESSED);
      await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: internalTransfer,
        dhakaHourKey: '2026-12-10T22',
      });

      const res = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 3,
        refSeq: 2,
        verdict: 'LEGIT',
      });

      expect(res).toMatchObject({
        holdResolved: true,
        resolution: HOLD_STATUS.CAPTURED,
        fraudPayeeConfirmed: false,
        counterpartyAccountId: 'A-2',
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(35000);
      expect((await ledgerService.getAccountState('S-1', 'A-1')).reserved_balance).toBe(0);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(25000);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'A-2')).toBe(false);

      // Repeated LEGIT verdict does NOT double-credit receiver
      const repeat = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 4,
        refSeq: 2,
        verdict: 'LEGIT',
      });
      expect(repeat.holdResolved).toBe(false);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(25000);

      // Later FRAUD verdict on already-captured hold has zero money effect, but STILL confirms payee (§10.4)
      const lateFraud = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 5,
        refSeq: 2,
        verdict: 'FRAUD',
      });
      expect(lateFraud.holdResolved).toBe(false);
      expect(lateFraud.fraudPayeeConfirmed).toBe(true);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(35000);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-2')).toBe(25000);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'A-2')).toBe(true);
    });

    it('FRAUD verdict on APPROVED or DECLINED processed TRANSFER still confirms payee with zero money effect (§10.4)', async () => {
      const approvedTransfer = makeTransferPayload({
        seq: 2,
        counterparty: { account_id: 'X-APP', bank: 'Bank A', name: 'A', first_seen: null },
      });
      const declinedTransfer = makeTransferPayload({
        seq: 3,
        counterparty: { account_id: 'X-DEC', bank: 'Bank B', name: 'B', first_seen: null },
      });
      await seedEvent(repos, approvedTransfer, EVENT_STATUS.PROCESSED);
      await seedEvent(repos, declinedTransfer, EVENT_STATUS.PROCESSED);

      const r1 = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 4,
        refSeq: 2,
        verdict: 'FRAUD',
      });
      const r2 = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 5,
        refSeq: 3,
        verdict: 'FRAUD',
      });

      expect(r1).toMatchObject({
        holdResolved: false,
        resolution: null,
        fraudPayeeConfirmed: true,
        counterpartyAccountId: 'X-APP',
      });
      expect(r2).toMatchObject({
        holdResolved: false,
        resolution: null,
        fraudPayeeConfirmed: true,
        counterpartyAccountId: 'X-DEC',
      });
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-APP')).toBe(true);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-DEC')).toBe(true);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
    });

    it('ignores missing, PENDING, future, and non-money events with zero money effect and no fraud confirmation', async () => {
      // Missing ref_seq (never arrived / skipped)
      const missingRes = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 5,
        refSeq: 99,
        verdict: 'FRAUD',
      });
      expect(missingRes).toMatchObject({
        holdResolved: false,
        resolution: null,
        fraudPayeeConfirmed: false,
        counterpartyAccountId: null,
      });

      // PENDING (unprocessed buffered) transfer MUST NOT confirm fraud payee!
      const pendingTransfer = makeTransferPayload({
        seq: 4,
        counterparty: { account_id: 'X-PENDING', bank: 'Bank P', name: 'P', first_seen: null },
      });
      await seedEvent(repos, pendingTransfer, EVENT_STATUS.PENDING);
      const pendingRes = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 6,
        refSeq: 4,
        verdict: 'FRAUD',
      });
      expect(pendingRes.fraudPayeeConfirmed).toBe(false);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-PENDING')).toBe(false);

      // Future seq (refSeq >= seq) even if somehow marked PROCESSED
      const futureTransfer = makeTransferPayload({
        seq: 10,
        counterparty: { account_id: 'X-FUTURE', bank: 'Bank F', name: 'F', first_seen: null },
      });
      await seedEvent(repos, futureTransfer, EVENT_STATUS.PROCESSED);
      const futureRes = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 8,
        refSeq: 10,
        verdict: 'FRAUD',
      });
      expect(futureRes.fraudPayeeConfirmed).toBe(false);
      expect(await analystService.isConfirmedFraudPayee('S-1', 'X-FUTURE')).toBe(false);

      // Non-money processed event (LOGIN)
      await seedEvent(
        repos,
        {
          session_id: 'S-1',
          seq: 2,
          type: 'LOGIN',
          ts: '2026-12-10T22:05:00+06:00',
        },
        EVENT_STATUS.PROCESSED
      );
      const loginRes = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 7,
        refSeq: 2,
        verdict: 'FRAUD',
      });
      expect(loginRes).toMatchObject({
        holdResolved: false,
        resolution: null,
        fraudPayeeConfirmed: false,
        counterpartyAccountId: null,
      });
    });

    it('NEVER opens nested transactions when mongoSession is passed to resolveVerdict', async () => {
      const t1 = makeTransferPayload({ seq: 2, amount: 4000 });
      await seedEvent(repos, t1, EVENT_STATUS.PROCESSED);
      await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: t1,
        dhakaHourKey: '2026-12-10T22',
      });

      const withTxSpy = vi.spyOn(repos.transactionManager, 'withTransaction');

      await repos.transactionManager.withTransaction(async (outerSession) => {
        const res = await analystService.resolveVerdict({
          sessionId: 'S-1',
          seq: 3,
          refSeq: 2,
          verdict: 'FRAUD',
          mongoSession: outerSession,
        });
        expect(res.holdResolved).toBe(true);
      });

      expect(withTxSpy).toHaveBeenCalledTimes(1);
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
    });

    it('resolves non-TRANSFER (CARD_TXN) holds cleanly without confirming any fraud payee', async () => {
      const cardEvent = {
        session_id: 'S-1',
        seq: 2,
        type: 'CARD_TXN',
        ts: '2026-12-10T22:40:00+06:00',
        received_at: '2026-12-10T22:40:01+06:00',
        customer: {
          id: 'C-1',
          segment: 'SALARIED',
          age_band: '26-35',
          account_age_days: 365,
          last_active_days: 1,
          avg_monthly_out: 30000,
          home_geo: 'Dhaka',
        },
        account_id: 'A-1',
        amount: 2500,
        card_id: 'CARD-1',
        merchant: { id: 'M-1', category: 'ELECTRONICS', country: 'BD' },
        entry_mode: 'ONLINE',
      };

      await seedEvent(repos, cardEvent, EVENT_STATUS.PROCESSED);
      await ledgerService.reserve({
        sessionId: 'S-1',
        seq: 2,
        event: cardEvent,
        dhakaHourKey: '2026-12-10T22',
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(47500);

      const res = await analystService.resolveVerdict({
        sessionId: 'S-1',
        seq: 3,
        refSeq: 2,
        verdict: 'FRAUD',
      });

      expect(res).toMatchObject({
        holdResolved: true,
        resolution: HOLD_STATUS.RELEASED,
        fraudPayeeConfirmed: false,
        counterpartyAccountId: null,
      });
      expect(await ledgerService.getAvailableBalance('S-1', 'A-1')).toBe(50000);
      expect((await repos.confirmedFraudPayees.findBySessionId('S-1')).length).toBe(0);
    });
  });
});
