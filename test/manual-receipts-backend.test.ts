import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { ReceiptsController } from '../src/receipts/receipts.controller';
import { buildManualReceiptCanonicalString, computeReceiptHmac } from '../src/receipts/manual-receipt-hashing';

// Set test environment secret
process.env.RECEIPT_HMAC_SECRET_V1 = 'test_secret_hmac_v1_for_manual_receipts_99999';
process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN = 'http://localhost:3000';

describe('Manual Receipts Backend Test Suite', () => {
  // In-memory mock store
  const manualReceiptsStore: any[] = [];
  const reservationsStore: any[] = [];
  const idempotencyStore: any[] = [];
  const auditEntriesStore: any[] = [];

  // Mocked Prisma implementation simulating transaction and scoped sessions
  const mockPrisma: any = {
    withScopedSession: async (session: any, fn: any) => {
      const tx = {
        manualReceipt: {
          create: async ({ data }: any) => {
            const row = {
              id: `man-rec-${manualReceiptsStore.length + 1}`,
              ...data,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            manualReceiptsStore.push(row);
            return { ...row };
          },
          findUnique: async ({ where }: any) => {
            if (where.id) {
              const r = manualReceiptsStore.find((m) => m.id === where.id);
              return r ? { ...r } : null;
            }
            if (where.slipNumber) {
              const r = manualReceiptsStore.find((m) => m.slipNumber === where.slipNumber);
              return r ? { ...r } : null;
            }
            if (where.verificationToken) {
              const r = manualReceiptsStore.find((m) => m.verificationToken === where.verificationToken);
              return r ? { ...r } : null;
            }
            return null;
          },
          findFirst: async ({ where }: any) => {
            if (where.slipNumber?.equals) {
              const term = where.slipNumber.equals.toLowerCase();
              const r = manualReceiptsStore.find((m) => m.slipNumber.toLowerCase() === term);
              return r ? { ...r } : null;
            }
            if (where.OR) {
              const r = manualReceiptsStore.find((m) =>
                where.OR.some((cond: any) =>
                  (cond.id && m.id === cond.id) || (cond.slipNumber && m.slipNumber === cond.slipNumber)
                )
              );
              return r ? { ...r } : null;
            }
            return null;
          },
          update: async ({ where, data }: any) => {
            const idx = manualReceiptsStore.findIndex((m) => m.id === where.id);
            if (idx === -1) throw new Error('Not found');
            manualReceiptsStore[idx] = { ...manualReceiptsStore[idx], ...data, updatedAt: new Date() };
            return { ...manualReceiptsStore[idx] };
          },
          count: async ({ where }: any) => {
            let res = manualReceiptsStore;
            if (where?.status) {
              res = res.filter((m) => m.status === where.status);
            }
            if (where?.OR) {
              // search check
              res = res.filter((m) =>
                where.OR.some((clause: any) => {
                  const key = Object.keys(clause)[0];
                  const q = clause[key]?.contains?.toLowerCase() || '';
                  return String(m[key] || '').toLowerCase().includes(q);
                })
              );
            }
            return res.length;
          },
          findMany: async ({ where, skip = 0, take = 10 }: any) => {
            let res = manualReceiptsStore;
            if (where?.status) {
              res = res.filter((m) => m.status === where.status);
            }
            if (where?.OR) {
              res = res.filter((m) =>
                where.OR.some((clause: any) => {
                  const key = Object.keys(clause)[0];
                  const q = clause[key]?.contains?.toLowerCase() || '';
                  return String(m[key] || '').toLowerCase().includes(q);
                })
              );
            }
            return res.slice(skip, skip + take).map((r) => ({ ...r }));
          },
        },
        receiptSubmission: {
          findUnique: async () => null,
          findFirst: async () => null,
        },
        receiptNumberReservation: {
          findFirst: async ({ where }: any) => {
            if (where?.slipNumber?.equals) {
              const term = where.slipNumber.equals.toLowerCase();
              const r = reservationsStore.find((x) => String(x.slipNumber || '').toLowerCase() === term);
              return r ? { ...r } : null;
            }
            if (where?.slipNumber) {
              const r = reservationsStore.find((x) => x.slipNumber === where.slipNumber);
              return r ? { ...r } : null;
            }
            return null;
          },
          create: async ({ data }: any) => {
            const row = { id: `res-${reservationsStore.length + 1}`, ...data };
            reservationsStore.push(row);
            return { ...row };
          },
          update: async ({ where, data }: any) => {
            const r = reservationsStore.find((x) => x.id === where.id);
            if (r) Object.assign(r, data);
            return r;
          },
        },
        receiptApprovalIdempotency: {
          findUnique: async ({ where }: any) => {
            const r = idempotencyStore.find((i) => i.key === where.key);
            return r ? { ...r } : null;
          },
          create: async ({ data }: any) => {
            const row = { id: `idemp-${idempotencyStore.length + 1}`, ...data };
            idempotencyStore.push(row);
            return { ...row };
          },
          update: async ({ where, data }: any) => {
            const r = idempotencyStore.find((i) => i.key === where.key);
            if (r) Object.assign(r, data);
            return r ? { ...r } : null;
          },
          upsert: async ({ where, create, update }: any) => {
            const idx = idempotencyStore.findIndex((i) => i.key === where.key);
            if (idx >= 0) {
              idempotencyStore[idx] = { ...idempotencyStore[idx], ...update };
              return idempotencyStore[idx];
            } else {
              const row = { id: `idemp-${idempotencyStore.length + 1}`, ...create };
              idempotencyStore.push(row);
              return row;
            }
          },
        },
        auditEntry: {
          create: async ({ data }: any) => {
            auditEntriesStore.push({ id: `audit-${auditEntriesStore.length + 1}`, ...data });
            return true;
          },
        },
        $executeRaw: async () => 1,
        $executeRawUnsafe: async () => 1,
        $queryRaw: async () => [],
        $queryRawUnsafe: async () => [],
      };
      return await fn(tx);
    },
  };

  const realService = new ReceiptsService(mockPrisma as any, {} as any, {} as any);
  const realController = new ReceiptsController(realService);

  const superAdminSession = {
    adminId: 'sa-01',
    username: 'superadmin',
    fullName: 'Chief Super Admin (Super Administrator)',
    role: 'super_admin',
  };

  const authorizedSubAdmin = {
    adminId: 'sub-01',
    username: 'officer_ahmed',
    fullName: 'Officer Ahmed (Sub Administrator)',
    role: 'sub_admin',
    permissions: { can_verify_receipts: true },
  };

  const unauthorizedSubAdmin = {
    adminId: 'sub-02',
    username: 'officer_tariq',
    fullName: 'Officer Tariq',
    role: 'sub_admin',
    permissions: { can_verify_receipts: false },
  };

  const memberSession = {
    role: 'society_member',
    customerId: 'cust-101',
    fullName: 'Regular Member',
  };

  test('1. Validation rejects invalid inputs', async () => {
    // Missing required memberName
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: '',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 50000,
            paymentCategory: 'Installment',
            onAccountOf: 'Monthly installment #1',
          } as any,
          superAdminSession,
          'idemp-val-1'
        );
      },
      (err: any) => err.message.includes('Member name is required')
    );

    // Bank mode without bankName
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Muhammad Usman',
            receiptDate: '2026-10-27',
            paymentMode: 'Bank',
            bankName: '',
            amount: 50000,
            paymentCategory: 'Installment',
            onAccountOf: 'Monthly installment #1',
          } as any,
          superAdminSession,
          'idemp-val-2'
        );
      },
      (err: any) => err.message.includes('Bank name is required')
    );

    // Zero or negative amount
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Muhammad Usman',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 0,
            paymentCategory: 'Installment',
            onAccountOf: 'Monthly installment #1',
          } as any,
          superAdminSession,
          'idemp-val-3'
        );
      },
      (err: any) => err.message.includes('Amount must be greater than 0')
    );

    // Future date
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Muhammad Usman',
            receiptDate: '2029-01-01',
            paymentMode: 'Cash',
            amount: 50000,
            paymentCategory: 'Installment',
            onAccountOf: 'Monthly installment #1',
          } as any,
          superAdminSession,
          'idemp-val-4'
        );
      },
      (err: any) => err.message.includes('future')
    );

    // Other category without label
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Muhammad Usman',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 50000,
            paymentCategory: 'Other',
            otherCategoryLabel: '',
            onAccountOf: 'Custom fee',
          } as any,
          superAdminSession,
          'idemp-val-5'
        );
      },
      (err: any) => err.message.includes('Other category label is required')
    );

    // Oversized On Account Of line (> 80 chars)
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Muhammad Usman',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 50000,
            paymentCategory: 'Installment',
            onAccountOf: 'A'.repeat(81),
          } as any,
          superAdminSession,
          'idemp-val-6'
        );
      },
      (err: any) => err.message.includes('80 characters')
    );
  });

  test('2. Permissions: Super Admin & Authorized Sub-Admin allowed, Unauthorized & Member rejected (403)', async () => {
    // Member gets 403
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Test Member',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 10000,
            paymentCategory: 'Installment',
            onAccountOf: 'Installment #1',
          } as any,
          memberSession,
          'idemp-perm-1'
        );
      },
      (err: any) => err.status === 403
    );

    // Sub-admin without can_verify_receipts gets 403
    await assert.rejects(
      async () => {
        await realService.createManualReceipt(
          {
            memberName: 'Test Member',
            receiptDate: '2026-10-27',
            paymentMode: 'Cash',
            amount: 10000,
            paymentCategory: 'Installment',
            onAccountOf: 'Installment #1',
          } as any,
          unauthorizedSubAdmin,
          'idemp-perm-2'
        );
      },
      (err: any) => err.status === 403
    );

    // Authorized Sub-admin succeeds
    const createdBySub: any = await realService.createManualReceipt(
      {
        memberName: 'Zahid Khan',
        receiptDate: '2026-10-27',
        paymentMode: 'Cash',
        amount: 25000,
        paymentCategory: 'Installment',
        onAccountOf: 'Installment #2',
      } as any,
      authorizedSubAdmin,
      'idemp-perm-sub'
    );
    assert.equal(createdBySub.status, 'issued');
    assert.equal(createdBySub.issuedByName, 'Officer Ahmed'); // role stripped!
    assert.ok(createdBySub.slipNumber);

    // Super admin succeeds
    const createdBySuper: any = await realService.createManualReceipt(
      {
        memberName: 'Kamran Ali',
        receiptDate: '2026-10-27',
        paymentMode: 'Bank',
        bankName: 'Habib Bank Limited',
        transactionReference: 'HBL-99281',
        amount: 71130,
        paymentCategory: 'Booking',
        onAccountOf: 'Initial booking advance',
      } as any,
      superAdminSession,
      'idemp-perm-super'
    );
    assert.equal(createdBySuper.status, 'issued');
    assert.equal(createdBySuper.amountInWords, 'Seventy One Thousand One Hundred Thirty Rupees Only');
    assert.equal(createdBySuper.issuedByName, 'Chief Super Admin'); // role stripped!
  });

  test('3. Idempotent replay returns original receipt without creating duplicates', async () => {
    const payload = {
      memberName: 'Taimur Shah',
      receiptDate: '2026-10-27',
      paymentMode: 'Cash' as const,
      amount: 150000,
      paymentCategory: 'Down Payment',
      onAccountOf: 'Down payment for 10 Marla plot',
    };

    const countBefore = manualReceiptsStore.length;
    const key = 'test-idemp-replay-key-01';

    // First call
    const firstResult: any = await realController.createManualReceipt(payload as any, superAdminSession, key);
    assert.equal(manualReceiptsStore.length, countBefore + 1);

    // Second call with same idempotency key
    const secondResult: any = await realController.createManualReceipt(payload as any, superAdminSession, key);
    assert.equal(manualReceiptsStore.length, countBefore + 1, 'No duplicate record created');
    assert.equal(firstResult.id, secondResult.id);
    assert.equal(firstResult.slipNumber, secondResult.slipNumber);
  });

  test('4. Cancellation updates status, records reason, writes audit, and prevents un-cancel', async () => {
    const receipt: any = await realService.createManualReceipt(
      {
        memberName: 'Faisal Mehmood',
        receiptDate: '2026-10-27',
        paymentMode: 'Cash',
        amount: 60000,
        paymentCategory: 'Transfer Fee',
        onAccountOf: 'Transfer fee for Plot 88',
      } as any,
      superAdminSession,
      'idemp-cancel-test-1'
    );

    // Cancel receipt
    const cancelRes: any = await realController.cancelManualReceipt(
      receipt.id,
      { reason: 'Cash deposited in wrong account by administrative oversight' },
      superAdminSession,
      'idemp-cancel-act-1'
    );
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.cancelReason, 'Cash deposited in wrong account by administrative oversight');
    assert.ok(cancelRes.cancelledAt);

    // Cancelling again throws ALREADY_CANCELLED
    await assert.rejects(
      async () => {
        await realService.cancelManualReceipt(
          receipt.id,
          { reason: 'Second cancel attempt' },
          superAdminSession,
          'idemp-cancel-act-2'
        );
      },
      (err: any) => err.status === 409
    );
  });

  test('5. Public verification by slip number and verificationToken', async () => {
    const receipt: any = await realService.createManualReceipt(
      {
        memberName: 'Dr. Kokab Farooq',
        cnic: '13101-7654321-3',
        plotNumber: 'Plot-24',
        blockName: 'Royal Block',
        plotSize: '10 Marla',
        plotType: 'Residential',
        receiptDate: '2026-10-27',
        paymentMode: 'Bank',
        bankName: 'Faysal Bank',
        transactionReference: 'FBL-10293',
        amount: 520833,
        paymentCategory: 'Installment',
        onAccountOf: 'Monthly installment #5',
      } as any,
      superAdminSession,
      'idemp-public-verify-1'
    );

    // 1. Verify by slip number
    const verifyBySlip: any = await realService.publicVerifySlip(receipt.slipNumber);
    assert.ok(verifyBySlip);
    assert.equal(verifyBySlip.exists, true);
    assert.equal(verifyBySlip.status, 'verified');
    assert.equal(verifyBySlip.receiptType, 'manual');
    assert.equal(verifyBySlip.slipNumber, receipt.slipNumber);
    assert.equal(verifyBySlip.memberDisplayName, 'Dr. Kokab Farooq');
    assert.equal(verifyBySlip.cnic, '***********3213');
    assert.equal(verifyBySlip.amount, 520833);
    assert.equal(verifyBySlip.issuer, 'Chief Super Admin');

    // 2. Field isolation: MUST NOT contain fatherOrHusbandName, bankName, or transactionReference
    assert.equal((verifyBySlip as any).fatherOrHusbandName, undefined);
    assert.equal((verifyBySlip as any).bankName, undefined);
    assert.equal((verifyBySlip as any).transactionReference, undefined);

    // 3. Verify by verificationToken
    const verifyByToken: any = await realService.publicVerifySlip(receipt.verificationToken);
    assert.ok(verifyByToken);
    assert.equal(verifyByToken.slipNumber, receipt.slipNumber);
    assert.equal(verifyByToken.receiptType, 'manual');

    // 4. Tampering test: tamper amount in DB row -> integrity_mismatch
    const stored = manualReceiptsStore.find((m) => m.id === receipt.id);
    stored.amount = 9999999; // Tampered!

    const tamperedVerify: any = await realService.publicVerifySlip(receipt.slipNumber);
    assert.equal(tamperedVerify.status, 'integrity_mismatch');
    assert.equal(tamperedVerify.exists, true);

    // Restore stored amount and cancel it -> verify gives cancelled
    stored.amount = 520833;
    stored.status = 'cancelled';
    stored.cancelledAt = new Date();

    const cancelledVerify: any = await realService.publicVerifySlip(receipt.slipNumber);
    assert.equal(cancelledVerify.status, 'cancelled');
    assert.ok(cancelledVerify.cancelledAt);
  });

  test('6. List search, filter, and pagination', async () => {
    // List all
    const listAll = await realService.getManualReceipts({ page: 1, pageSize: 10, status: 'all' }, superAdminSession);
    assert.ok(listAll.total >= 4);
    assert.equal(listAll.page, 1);

    // Filter by status cancelled
    const listCancelled = await realService.getManualReceipts({ status: 'cancelled' }, superAdminSession);
    assert.ok(listCancelled.data.every((r: any) => r.status === 'cancelled'));

    // Search by member name
    const listSearch = await realService.getManualReceipts({ search: 'Kokab' }, superAdminSession);
    assert.ok(listSearch.data.some((r: any) => r.memberName.includes('Kokab')));
  });

  test('7. Duplicate custom slip number validation rejects exact, whitespace, and case variants with 409', async () => {
    const issued: any = await realService.createManualReceipt(
      {
        slipNumber: 'PC1153899239853062',
        memberName: 'Zafrana Pirzaman',
        cnic: '13101-1234567-0',
        plotNumber: '89',
        blockName: 'Overseas Block',
        plotSize: '10 marla (35x70)',
        plotType: 'Residential',
        receiptDate: '2026-10-27',
        paymentMode: 'Bank',
        bankName: 'Bank Alfalah Limited',
        transactionReference: 'PC1153899239853062',
        amount: 1225000,
        paymentCategory: 'Installment',
        onAccountOf: 'Down Payment',
      } as any,
      superAdminSession,
      'idemp-dup-custom-1'
    );
    assert.equal(issued.slipNumber, 'PC1153899239853062');

    // Exact, trimmed, and lowercase variants must all reject with HTTP 409 SLIP_NUMBER_ALREADY_EXISTS
    for (const candidate of ['PC1153899239853062', '  PC1153899239853062  ', 'pc1153899239853062']) {
      await assert.rejects(
        async () => {
          await realService.createManualReceipt(
            {
              slipNumber: candidate,
              memberName: 'Another Member',
              receiptDate: '2026-10-27',
              paymentMode: 'Cash',
              amount: 50000,
              paymentCategory: 'Installment',
              onAccountOf: 'Test duplicate',
            } as any,
            superAdminSession,
            `idemp-dup-custom-${candidate.trim()}-${Math.random()}`
          );
        },
        (err: any) => err.status === 409 && err.response?.error === 'SLIP_NUMBER_ALREADY_EXISTS'
      );
    }

    // Confirm listing finds the custom slip with full display fields
    const bySlip = await realService.getManualReceipts({ search: 'PC1153899239853062', status: 'all' }, superAdminSession);
    assert.equal(bySlip.data.length, 1);
    assert.equal(bySlip.data[0].slipNumber, 'PC1153899239853062');
    assert.equal(bySlip.data[0].plotNumber, '89');
    assert.equal(bySlip.data[0].blockName, 'Overseas Block');
  });
});

