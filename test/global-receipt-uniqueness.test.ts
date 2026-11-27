import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  reserveOfficialSlipNumber,
  commitOfficialSlipNumber,
  generateSlipNumber,
} from '../src/receipts/receipt-number.generator';

describe('Global Receipt Reservation Engine Unit Tests', () => {
  test('1. Generates correct official slip format and version', () => {
    const slipNumber = generateSlipNumber(2026);
    assert.match(slipNumber, /^PV-SLIP-2026-[A-Z0-9]{10}$/);
  });

  test('2. Acquires advisory lock and reserves uniquely across tables', async () => {
    let advisoryLockAcquired = false;
    let reservationsCreated: any[] = [];

    const mockTx: any = {
      $executeRaw: async () => {
        advisoryLockAcquired = true;
        return 1;
      },
      receiptNumberReservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => {
          reservationsCreated.push(args.data);
          return { id: 'res-uuid-1', ...args.data };
        },
      },
      receiptSubmission: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      manualReceipt: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
    };

    const reservation = await reserveOfficialSlipNumber(mockTx, {
      formatVersion: 2,
    });

    assert.equal(advisoryLockAcquired, true);
    assert.equal(reservationsCreated.length, 1);
    assert.equal(reservationsCreated[0].status, 'RESERVED');
    assert.equal(reservation.reservationId, 'res-uuid-1');
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('3. Detects collision in ReceiptSubmission and retries until unique', async () => {
    let attempts = 0;
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: `res-${attempts}`, ...args.data }),
      },
      receiptSubmission: {
        findUnique: async () => {
          attempts++;
          if (attempts <= 2) {
            return { id: 'existing-sub-id', slipNumber: 'COLLIDING' };
          }
          return null;
        },
        findFirst: async () => null,
      },
      manualReceipt: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
    };

    const reservation = await reserveOfficialSlipNumber(mockTx, {
      formatVersion: 2,
      maxAttempts: 5,
    });

    assert.equal(attempts, 3);
    assert.ok(reservation);
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('4. Detects collision in ManualReceipt and retries', async () => {
    let attempts = 0;
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: `res-${attempts}`, ...args.data }),
      },
      receiptSubmission: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      manualReceipt: {
        findUnique: async () => {
          attempts++;
          if (attempts === 1) {
            return { id: 'existing-manual-id', slipNumber: 'COLLIDING' };
          }
          return null;
        },
        findFirst: async () => null,
      },
    };

    const reservation = await reserveOfficialSlipNumber(mockTx, {
      formatVersion: 2,
      maxAttempts: 5,
    });

    assert.equal(attempts, 2);
    assert.ok(reservation);
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('5. Throws if max retry attempts exceeded', async () => {
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findUnique: async () => ({ id: 'always-exists' }),
        findFirst: async () => ({ id: 'always-exists' }),
      },
      receiptSubmission: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      manualReceipt: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
    };

    await assert.rejects(
      async () => {
        await reserveOfficialSlipNumber(mockTx, {
          formatVersion: 2,
          maxAttempts: 5,
        });
      },
      (err: any) => err.message.includes('Unable to reserve a unique slip number after 5 attempts')
    );
  });

  test('6. Commit marks reservation as CONSUMED', async () => {
    let updatedPayload: any = null;
    const mockTx: any = {
      receiptNumberReservation: {
        update: async (args: any) => {
          updatedPayload = args;
          return { id: args.where.id, ...args.data };
        },
      },
    };

    await commitOfficialSlipNumber(mockTx, 'res-uuid-123', 'receipt-uuid-456');

    assert.equal(updatedPayload.where.id, 'res-uuid-123');
    assert.equal(updatedPayload.data.status, 'CONSUMED');
    assert.equal(updatedPayload.data.receiptId, 'receipt-uuid-456');
  });
});
