import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  reserveOfficialSlipNumber,
  commitOfficialSlipNumber,
  generateSlipNumber,
  validateCustomReceiptNumber,
} from '../src/receipts/receipt-number.generator';

describe('Global Receipt Reservation Engine Unit Tests', () => {
  test('1. Generates correct official slip format and version for AUTO mode', () => {
    const slipNumber = generateSlipNumber(2026);
    assert.match(slipNumber, /^PV-SLIP-2026-[A-Z0-9]{10}$/);
  });

  test('2. Acquires advisory lock and reserves uniquely across tables in AUTO mode', async () => {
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
      mode: 'AUTO',
      formatVersion: 2,
    });

    assert.equal(advisoryLockAcquired, true);
    assert.equal(reservationsCreated.length, 1);
    assert.equal(reservationsCreated[0].status, 'RESERVED');
    assert.equal(reservation.reservationId, 'res-uuid-1');
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('3. Detects collision in ReceiptSubmission and retries until unique (AUTO mode)', async () => {
    let attempts = 0;
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: `res-${attempts}`, ...args.data }),
      },
      receiptSubmission: {
        findFirst: async () => {
          attempts++;
          if (attempts <= 2) {
            return { id: 'existing-sub-id', slipNumber: 'COLLIDING' };
          }
          return null;
        },
      },
      manualReceipt: {
        findFirst: async () => null,
      },
    };

    const reservation = await reserveOfficialSlipNumber(mockTx, {
      mode: 'AUTO',
      formatVersion: 2,
      maxAttempts: 5,
    });

    assert.equal(attempts, 3);
    assert.ok(reservation);
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('4. Detects collision in ManualReceipt and retries (AUTO mode)', async () => {
    let attempts = 0;
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: `res-${attempts}`, ...args.data }),
      },
      receiptSubmission: {
        findFirst: async () => null,
      },
      manualReceipt: {
        findFirst: async () => {
          attempts++;
          if (attempts === 1) {
            return { id: 'existing-manual-id', slipNumber: 'COLLIDING' };
          }
          return null;
        },
      },
    };

    const reservation = await reserveOfficialSlipNumber(mockTx, {
      mode: 'AUTO',
      formatVersion: 2,
      maxAttempts: 5,
    });

    assert.equal(attempts, 2);
    assert.ok(reservation);
    assert.match(reservation.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
  });

  test('5. Throws 503 if max retry attempts exceeded in AUTO mode', async () => {
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findFirst: async () => ({ id: 'always-exists' }),
      },
      receiptSubmission: {
        findFirst: async () => null,
      },
      manualReceipt: {
        findFirst: async () => null,
      },
    };

    await assert.rejects(
      async () => {
        await reserveOfficialSlipNumber(mockTx, {
          mode: 'AUTO',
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

  test('7. Custom number validation rules: numeric, leading zeros, alphanumeric, whitespace trimming', () => {
    // Preserves leading zeros
    const v1 = validateCustomReceiptNumber('00145');
    assert.equal(v1.display, '00145');
    assert.equal(v1.normalized, '00145');

    // Simple numeric
    const v2 = validateCustomReceiptNumber('1025');
    assert.equal(v2.display, '1025');

    // Alphanumeric with hyphens
    const v3 = validateCustomReceiptNumber('REC-786');
    assert.equal(v3.display, 'REC-786');
    assert.equal(v3.normalized, 'rec-786');

    // Compound formats
    const v4 = validateCustomReceiptNumber('2026-00145');
    assert.equal(v4.display, '2026-00145');

    const v5 = validateCustomReceiptNumber('A-45892');
    assert.equal(v5.display, 'A-45892');

    // Trims accidental outer whitespace but preserves display casing
    const v6 = validateCustomReceiptNumber('  PV-SLIP-2026-AB12345678  ');
    assert.equal(v6.display, 'PV-SLIP-2026-AB12345678');
    assert.equal(v6.normalized, 'pv-slip-2026-ab12345678');

    // Rejects empty or whitespace only
    assert.throws(() => validateCustomReceiptNumber(''), (err: any) => err.message.includes('cannot be blank'));
    assert.throws(() => validateCustomReceiptNumber('   '), (err: any) => err.message.includes('cannot be blank'));

    // Rejects invalid characters (e.g. $, %, <, >, quotes)
    assert.throws(() => validateCustomReceiptNumber('REC$100'), (err: any) => err.message.includes('invalid characters'));
    assert.throws(() => validateCustomReceiptNumber('DROP TABLE;'), (err: any) => err.message.includes('invalid characters'));
    assert.throws(() => validateCustomReceiptNumber('REC<SCRIPT>'), (err: any) => err.message.includes('invalid characters'));

    // Rejects over 60 characters
    assert.throws(() => validateCustomReceiptNumber('A'.repeat(61)), (err: any) => err.message.includes('between 1 and 60'));
  });

  test('8. Custom mode reserves custom number and acquires advisory lock', async () => {
    let advisoryLockAcquired = false;
    let reservationCreated: any = null;

    const mockTx: any = {
      $executeRaw: async () => {
        advisoryLockAcquired = true;
        return 1;
      },
      receiptNumberReservation: {
        findFirst: async () => null,
        create: async (args: any) => {
          reservationCreated = args.data;
          return { id: 'custom-res-1', ...args.data };
        },
      },
      receiptSubmission: {
        findFirst: async () => null,
      },
      manualReceipt: {
        findFirst: async () => null,
      },
    };

    const res = await reserveOfficialSlipNumber(mockTx, {
      mode: 'CUSTOM',
      customSlipNumber: '  2026-00145  ',
    });

    assert.equal(advisoryLockAcquired, true);
    assert.equal(res.slipNumber, '2026-00145'); // Preserved leading zero and trimmed
    assert.equal(res.reservationId, 'custom-res-1');
    assert.equal(reservationCreated.slipNumber, '2026-00145');
    assert.equal(reservationCreated.status, 'RESERVED');
  });

  test('9. Custom mode rejects duplicate in ReceiptSubmission with HTTP 409 Conflict', async () => {
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findFirst: async () => null,
      },
      receiptSubmission: {
        findFirst: async (args: any) => {
          // Collision matches
          return { id: 'existing-sub', slipNumber: '1025' };
        },
      },
      manualReceipt: {
        findFirst: async () => null,
      },
    };

    await assert.rejects(
      async () => {
        await reserveOfficialSlipNumber(mockTx, {
          mode: 'CUSTOM',
          customSlipNumber: '1025',
        });
      },
      (err: any) => {
        assert.equal(err.status, 409);
        assert.ok(err.message.includes('Receipt number "1025" is already in use'));
        return true;
      }
    );
  });

  test('10. Custom mode rejects duplicate in ManualReceipt with case-insensitive check (HTTP 409 Conflict)', async () => {
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findFirst: async () => null,
      },
      receiptSubmission: {
        findFirst: async () => null,
      },
      manualReceipt: {
        findFirst: async (args: any) => {
          // If search is for rec-786, it finds REC-786
          return { id: 'existing-manual', slipNumber: 'REC-786' };
        },
      },
    };

    await assert.rejects(
      async () => {
        await reserveOfficialSlipNumber(mockTx, {
          mode: 'CUSTOM',
          customSlipNumber: 'rec-786',
        });
      },
      (err: any) => {
        assert.equal(err.status, 409);
        assert.ok(err.message.includes('Receipt number "rec-786" is already in use'));
        return true;
      }
    );
  });

  test('11. Custom mode rejects duplicate in ReceiptNumberReservation (HTTP 409 Conflict)', async () => {
    const mockTx: any = {
      $executeRaw: async () => 1,
      receiptNumberReservation: {
        findFirst: async () => ({ id: 'res-id', slipNumber: 'A-45892', status: 'CONSUMED' }),
      },
      receiptSubmission: {
        findFirst: async () => null,
      },
      manualReceipt: {
        findFirst: async () => null,
      },
    };

    await assert.rejects(
      async () => {
        await reserveOfficialSlipNumber(mockTx, {
          mode: 'CUSTOM',
          customSlipNumber: 'A-45892',
        });
      },
      (err: any) => {
        assert.equal(err.status, 409);
        assert.ok(err.message.includes('Receipt number "A-45892" is already in use'));
        return true;
      }
    );
  });
});
