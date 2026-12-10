import { describe, it, expect, vi } from 'vitest';
import { createEventValidator } from '../../src/modules/events/validator.js';
import { ERROR_CODES } from '../../src/utils/errors.js';
import {
  makeSessionStart,
  makeSessionEnd,
  makeLogin,
  makeSimSwap,
  makeDeviceChange,
  makePasswordReset,
  makeBeneficiaryAdd,
  makeTransfer,
  makeMfsCashout,
  makeCardTxn,
  makeBillPay,
  makeSalaryCredit,
  makeRemittanceIn,
  makeRulesUpdate,
  makeAnalystVerdict,
} from '../helpers/eventFixtures.js';

function expectErrorCode(fn, expectedStatus, expectedCode) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect(caught.statusCode).toBe(expectedStatus);
  expect(caught.code).toBe(expectedCode);
}

describe('Complete AJV event validation (Sprint 2)', () => {
  const validator = createEventValidator();

  describe('Validates all 15 official event types', () => {
    const validEvents = [
      ['SESSION_START', makeSessionStart()],
      ['SESSION_END', makeSessionEnd()],
      ['LOGIN', makeLogin()],
      ['SIM_SWAP', makeSimSwap()],
      ['DEVICE_CHANGE', makeDeviceChange()],
      ['PASSWORD_RESET', makePasswordReset()],
      ['BENEFICIARY_ADD', makeBeneficiaryAdd()],
      ['TRANSFER', makeTransfer()],
      ['MFS_CASHOUT', makeMfsCashout()],
      ['CARD_TXN', makeCardTxn()],
      ['BILL_PAY', makeBillPay()],
      ['SALARY_CREDIT', makeSalaryCredit()],
      ['REMITTANCE_IN', makeRemittanceIn()],
      ['RULES_UPDATE', makeRulesUpdate()],
      ['ANALYST_VERDICT', makeAnalystVerdict()],
    ];

    it.each(validEvents)('accepts valid %s event', (_label, event) => {
      expect(validator.validateStructure(event)).toEqual(event);
    });

    it('allows unlisted additional fields per Problem Statement §7.2', () => {
      const transfer = makeTransfer({
        extra_top_field: 'ignore-me',
        customer: {
          ...makeTransfer().customer,
          loyalty_tier: 'GOLD',
        },
        counterparty: {
          ...makeTransfer().counterparty,
          branch_code: 'DHK-01',
        },
      });

      expect(validator.validateStructure(transfer)).toEqual(transfer);
    });

    it('treats optional memo on TRANSFER and MFS_CASHOUT as optional, nullable, or empty string', () => {
      const transferNoMemo = makeTransfer();
      delete transferNoMemo.memo;
      expect(validator.validateStructure(transferNoMemo)).toEqual(transferNoMemo);

      const transferNullMemo = makeTransfer({ memo: null });
      expect(validator.validateStructure(transferNullMemo)).toEqual(transferNullMemo);

      const transferEmptyMemo = makeTransfer({ memo: '' });
      expect(validator.validateStructure(transferEmptyMemo)).toEqual(transferEmptyMemo);

      const cashoutNullMemo = makeMfsCashout({ memo: null });
      expect(validator.validateStructure(cashoutNullMemo)).toEqual(cashoutNullMemo);
    });

    it('accepts counterparty.first_seen as either YYYY-MM-DD date or null', () => {
      const withNull = makeTransfer();
      expect(validator.validateStructure(withNull)).toEqual(withNull);

      const withDate = makeTransfer({
        counterparty: {
          ...makeTransfer().counterparty,
          first_seen: '2026-06-15',
        },
      });
      expect(validator.validateStructure(withDate)).toEqual(withDate);
    });
  });

  describe('Missing required fields (400 MISSING_FIELD)', () => {
    it('rejects absent envelope fields with MISSING_FIELD', () => {
      for (const field of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
        const event = makeLogin();
        delete event[field];
        expectErrorCode(() => validator.validateStructure(event), 400, ERROR_CODES.MISSING_FIELD);
      }
    });

    it('rejects null values on required envelope and nested fields with MISSING_FIELD', () => {
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ session_id: null })),
        400,
        ERROR_CODES.MISSING_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeTransfer({ amount: null })),
        400,
        ERROR_CODES.MISSING_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeTransfer({ customer: null })),
        400,
        ERROR_CODES.MISSING_FIELD
      );
      expectErrorCode(
        () =>
          validator.validateStructure(
            makeTransfer({
              customer: { ...makeTransfer().customer, segment: null },
            })
          ),
        400,
        ERROR_CODES.MISSING_FIELD
      );
    });

    it('rejects missing counterparty.first_seen key with MISSING_FIELD', () => {
      const transfer = makeTransfer();
      delete transfer.counterparty.first_seen;
      expectErrorCode(() => validator.validateStructure(transfer), 400, ERROR_CODES.MISSING_FIELD);
    });

    it('rejects missing type-specific fields with MISSING_FIELD', () => {
      const card = makeCardTxn();
      delete card.merchant.category;
      expectErrorCode(() => validator.validateStructure(card), 400, ERROR_CODES.MISSING_FIELD);

      const verdict = makeAnalystVerdict();
      delete verdict.ref_seq;
      expectErrorCode(() => validator.validateStructure(verdict), 400, ERROR_CODES.MISSING_FIELD);
    });
  });

  describe('Unknown event type (400 UNKNOWN_TYPE)', () => {
    it('rejects unknown event type strings with UNKNOWN_TYPE', () => {
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ type: 'WIRE_TRANSFER' })),
        400,
        ERROR_CODES.UNKNOWN_TYPE
      );
    });
  });

  describe('Invalid field types, enums, amounts, and timestamps (400 INVALID_FIELD)', () => {
    it('rejects wrong primitive and nested field types with INVALID_FIELD', () => {
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ type: 123 })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ success: 'false' })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeTransfer({ memo: 999 })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ seq: 0 })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeLogin({ seq: 2.5 })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });

    it('rejects invalid enums with INVALID_FIELD', () => {
      expectErrorCode(
        () => validator.validateStructure(makeTransfer({ rail: 'SWIFT' })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeCardTxn({ entry_mode: 'TAP' })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () => validator.validateStructure(makeAnalystVerdict({ verdict: 'SUSPICIOUS' })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
      expectErrorCode(
        () =>
          validator.validateStructure(
            makeLogin({ customer: { ...makeLogin().customer, segment: 'VIP' } })
          ),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });

    it('rejects non-integer, zero, negative, or non-numeric transaction amounts', () => {
      for (const badAmount of [0, -100, 12.5, '5000', true]) {
        expectErrorCode(
          () => validator.validateStructure(makeTransfer({ amount: badAmount })),
          400,
          ERROR_CODES.INVALID_FIELD
        );
        expectErrorCode(
          () => validator.validateStructure(makeSalaryCredit({ amount: badAmount })),
          400,
          ERROR_CODES.INVALID_FIELD
        );
      }
    });

    it('rejects malformed or non-Dhaka timestamps and impossible calendar dates', () => {
      const badTimestamps = [
        '2026-12-10',
        '2026-12-10T23:20:00',
        '2026-12-10T23:20:00Z',
        '2026-12-10T23:20:00+05:00',
        '2026-12-10T23:20:00.123+06:00',
        '2026-02-30T10:00:00+06:00',
        'not-a-timestamp',
      ];

      for (const badTs of badTimestamps) {
        expectErrorCode(
          () => validator.validateStructure(makeLogin({ ts: badTs })),
          400,
          ERROR_CODES.INVALID_FIELD
        );
      }

      expectErrorCode(
        () =>
          validator.validateStructure(
            makeTransfer({
              counterparty: {
                ...makeTransfer().counterparty,
                first_seen: '2026-02-30',
              },
            })
          ),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });


    it('rejects received_at earlier than ts and SESSION_START sequence other than 1', () => {
      const base = makeLogin();
      expectErrorCode(
        () => validator.validateStructure({ ...base, received_at: '2026-12-10T22:39:59+06:00' }),
        400,
        ERROR_CODES.INVALID_FIELD
      );

      expectErrorCode(
        () => validator.validateStructure(makeSessionStart({ seq: 2 })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });

    it('rejects duplicate customer ownership in SESSION_START accounts', () => {
      expectErrorCode(
        () => validator.validateStructure(makeSessionStart({
          config: {
            accounts: [
              { account_id: 'A-1', customer_id: 'C-1', balance: 1000 },
              { account_id: 'A-2', customer_id: 'C-1', balance: 2000 },
            ],
          },
        })),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });

    it('rejects SESSION_START with night_end earlier than night_start or duplicate account_ids', () => {
      expectErrorCode(
        () =>
          validator.validateStructure(
            makeSessionStart({
              config: {
                night_start: '2026-12-11T04:00:00+06:00',
                night_end: '2026-12-10T22:30:00+06:00',
              },
            })
          ),
        400,
        ERROR_CODES.INVALID_FIELD
      );

      expectErrorCode(
        () =>
          validator.validateStructure(
            makeSessionStart({
              config: {
                accounts: [
                  { account_id: 'A-113', customer_id: 'C-113', balance: 1000 },
                  { account_id: 'A-113', customer_id: 'C-114', balance: 2000 },
                ],
              },
            })
          ),
        400,
        ERROR_CODES.INVALID_FIELD
      );
    });
  });

  describe('Session and account reference validation', () => {
    it('throws 400 UNKNOWN_SESSION for non-SESSION_START event on unknown session', async () => {
      const sessionsRepo = { findBySessionId: vi.fn().mockResolvedValue(null) };
      const accountsRepo = { findExistingAccountIds: vi.fn() };

      await expect(
        validator.validateReferences(makeLogin(), { sessionsRepo, accountsRepo })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_SESSION,
      });
    });

    it('throws 400 UNKNOWN_ACCOUNT when money event account_id does not belong to session', async () => {
      const sessionsRepo = {
        findBySessionId: vi.fn().mockResolvedValue({ session_id: 'S-014', status: 'ACTIVE' }),
      };
      const accountsRepo = {
        findExistingAccountIds: vi.fn().mockResolvedValue(new Set()),
      };

      await expect(
        validator.validateReferences(makeBillPay({ account_id: 'A-999' }), {
          sessionsRepo,
          accountsRepo,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
      });
    });

    it('validates both source account_id and counterparty.account_id on INTERNAL transfers', async () => {
      const sessionsRepo = {
        findBySessionId: vi.fn().mockResolvedValue({ session_id: 'S-014', status: 'ACTIVE' }),
      };
      const accountsRepo = {
        // Source exists, but INTERNAL destination A-999 does not
        findExistingAccountIds: vi.fn().mockResolvedValue(new Set(['A-113'])),
      };

      const internalTransfer = makeTransfer({
        rail: 'INTERNAL',
        counterparty: {
          account_id: 'A-999',
          bank: 'Byte City Bank',
          name: 'Unknown Account',
          first_seen: null,
        },
      });

      await expect(
        validator.validateReferences(internalTransfer, { sessionsRepo, accountsRepo })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: ERROR_CODES.UNKNOWN_ACCOUNT,
      });
      expect(accountsRepo.findExistingAccountIds).toHaveBeenCalledWith(
        'S-014',
        ['A-113', 'A-999'],
        { session: undefined }
      );
    });

    it('rejects money events whose source account belongs to another customer and INTERNAL self-transfers', async () => {
      const sessionsRepo = {
        findBySessionId: vi.fn().mockResolvedValue({ session_id: 'S-014', status: 'ACTIVE' }),
      };
      const accountsRepo = {
        findBySessionAndAccountId: vi.fn().mockResolvedValue({
          session_id: 'S-014', account_id: 'A-113', customer_id: 'C-OTHER',
        }),
        existsInSession: vi.fn().mockResolvedValue(true),
      };

      await expect(
        validator.validateReferences(makeBillPay(), { sessionsRepo, accountsRepo })
      ).rejects.toMatchObject({ statusCode: 400, code: ERROR_CODES.INVALID_FIELD });

      accountsRepo.findBySessionAndAccountId.mockResolvedValue({
        session_id: 'S-014', account_id: 'A-113', customer_id: 'C-113',
      });
      const selfTransfer = makeTransfer({
        rail: 'INTERNAL',
        counterparty: {
          account_id: 'A-113', bank: 'Byte City Bank', name: 'Same account', first_seen: null,
        },
      });
      await expect(
        validator.validateReferences(selfTransfer, { sessionsRepo, accountsRepo })
      ).rejects.toMatchObject({ statusCode: 400, code: ERROR_CODES.INVALID_FIELD });
    });

    it('does not require external bank counterparty.account_id to exist in config.accounts on NPSB', async () => {
      const sessionsRepo = {
        findBySessionId: vi.fn().mockResolvedValue({ session_id: 'S-014', status: 'ACTIVE' }),
      };
      const accountsRepo = {
        findExistingAccountIds: vi.fn().mockResolvedValue(new Set(['A-113'])),
      };

      const npsbTransfer = makeTransfer({ rail: 'NPSB' });
      const res = await validator.validateReferences(npsbTransfer, { sessionsRepo, accountsRepo });
      expect(res.session.session_id).toBe('S-014');
      expect(accountsRepo.findExistingAccountIds).toHaveBeenCalledWith('S-014', ['A-113'], {
        session: undefined,
      });
    });
  });
});
