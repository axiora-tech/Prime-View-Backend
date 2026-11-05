import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { ForbiddenException } from '@nestjs/common';

describe('PERF-02: Admin Receipts Listing Unified SQL Test Suite', () => {

  function extractSqlAndValues(stringsOrQuery: any, rawValues: any[]) {
    let text = '';
    const values: any[] = [];

    function processItem(item: any) {
      if (item === null || item === undefined) {
        values.push(item);
        text += `$${values.length}`;
        return;
      }
      if (typeof item === 'object' && item.strings && Array.isArray(item.values)) {
        for (let i = 0; i < item.strings.length; i++) {
          text += item.strings[i];
          if (i < item.values.length) {
            processItem(item.values[i]);
          }
        }
      } else if (Array.isArray(item)) {
        item.forEach(processItem);
      } else {
        values.push(item);
        text += `$${values.length}`;
      }
    }

    if (Array.isArray(stringsOrQuery)) {
      for (let i = 0; i < stringsOrQuery.length; i++) {
        text += stringsOrQuery[i];
        if (i < rawValues.length) {
          processItem(rawValues[i]);
        }
      }
    } else if (stringsOrQuery && stringsOrQuery.strings) {
      processItem(stringsOrQuery);
    }

    return { text, values };
  }

  function createMockPrismaService(queryRawHandler: (queryInfo: { text: string; values: any[] }) => Promise<any[]>) {
    const rawQueries: Array<{ text: string; values: any[] }> = [];
    return {
      rawQueries,
      prismaService: {
        withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
          const mockTx = {
            $queryRaw: async (stringsOrQuery: any, ...rawValues: any[]) => {
              const queryInfo = extractSqlAndValues(stringsOrQuery, rawValues);
              rawQueries.push(queryInfo);
              return queryRawHandler(queryInfo);
            },
            receiptSubmission: {
              count: async () => { throw new Error('FORBIDDEN: count should not be called in PERF-02'); },
              findMany: async () => { throw new Error('FORBIDDEN: findMany should not be called in PERF-02'); },
            },
            adminUser: {
              findMany: async () => { throw new Error('FORBIDDEN: adminUser.findMany should not be called in PERF-02'); },
            },
            booking: {
              findMany: async () => { throw new Error('FORBIDDEN: booking.findMany should not be called in PERF-02'); },
            },
            paymentRecord: {
              findMany: async () => { throw new Error('FORBIDDEN: paymentRecord.findMany should not be called in PERF-02'); },
            },
          };
          return callback(mockTx);
        },
      } as any,
    };
  }

  const superAdminSession = {
    role: 'super_admin',
    id: 'admin-super-1',
    permissions: {},
  };

  const receiptOfficerSession = {
    role: 'sub_admin',
    id: 'admin-sub-1',
    permissions: {
      can_verify_receipts: true,
    },
  };

  const unauthorizedSession = {
    role: 'sub_admin',
    id: 'admin-unauth-1',
    permissions: {},
  };

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Single Database Query Consolidation
  // ───────────────────────────────────────────────────────────────────────────
  test('1. Exactly one database query is executed inside withScopedSession', async () => {
    let callCount = 0;
    const { prismaService, rawQueries } = createMockPrismaService(async () => {
      callCount++;
      return [{
        totalCount: 0,
        id: null,
      }];
    });

    const service = new ReceiptsService(prismaService, null as any, null as any);
    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession);

    assert.equal(callCount, 1, 'Exactly one $queryRaw execution expected');
    assert.equal(rawQueries.length, 1);
    assert.equal(result.ok, true);
    assert.equal(result.total, 0);
    assert.deepEqual(result.receipts, []);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Full Field DTO Parity on Populated Row
  // ───────────────────────────────────────────────────────────────────────────
  test('2. Populated receipt row maps all 24 root fields, customer object, and slip object with exact types', async () => {
    const mockDbRow = {
      totalCount: 1,
      id: 'rcpt-1001',
      customerId: 'cust-2001',
      bookingId: 'bk-3001',
      paymentRecordId: 'pr-4001',
      depositoryBank: 'Meezan Bank Ltd',
      transactionRef: 'TRX-998877',
      paymentDate: new Date('2026-04-15T00:00:00.000Z'),
      amount: '75000.00',
      paymentKind: 'regular',
      status: 'approved',
      verifiedByAdminId: 'admin-verifier-1',
      verifiedAt: new Date('2026-04-16T10:30:00.000Z'),
      rejectionReason: null,
      slipNumber: 'PV-2026-00042',
      slipNumberFormatVersion: 1,
      verificationToken: 'token-abc-123',
      qrTarget: 'https://primeview.pk/verify/PV-2026-00042',
      securityHash: 'sha256-hash-xyz',
      uploadedAt: new Date('2026-04-15T09:00:00.000Z'),
      replacesReceiptId: null,
      issuedByNameSnapshot: 'Hassan Ali (Finance)',
      hasPhoto: true,
      customerFullName: 'Muhammad Ali',
      customerMembershipNo: 'PV-MEM-0012',
      customerPhone: '+923001234567',
      customerCnic: '35201-1234567-1',
      customerFatherOrHusbandName: 'Ahmed Ali',
      customerStrikeCount: 0,
      bookingPaymentType: 'installment',
      plotId: 'plot-501',
      plotNumber: '501',
      plotSize: '1 Kanal',
      plotCategory: 'residential',
      blockName: 'Overseas Block',
      paymentRecordFeeType: 'plot_installment',
      paymentRecordInstallmentNumber: 3,
      adminFullName: 'Hassan Ali',
      adminUsername: 'hassan_ali',
    };

    const { prismaService } = createMockPrismaService(async () => [mockDbRow]);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, receiptOfficerSession, 1, 10);

    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    assert.equal(result.page, 1);
    assert.equal(result.pageSize, 10);
    assert.equal(result.receipts.length, 1);

    const r = result.receipts[0];
    assert.equal(r.id, 'rcpt-1001');
    assert.equal(r.customerId, 'cust-2001');
    assert.equal(r.bookingId, 'bk-3001');
    assert.equal(r.paymentRecordId, 'pr-4001');
    assert.equal(r.depositoryBank, 'Meezan Bank Ltd');
    assert.equal(r.transactionRef, 'TRX-998877');
    assert.equal(r.paymentDate, '2026-04-15');
    assert.equal(r.amount, '75000.00');
    assert.equal(r.paymentKind, 'regular');
    assert.equal(r.status, 'approved');
    assert.equal(r.verifiedByAdminId, 'admin-verifier-1');
    assert.equal(r.verifiedByAdminName, 'Hassan Ali (Finance)');
    assert.equal(r.hasPhoto, true);
    assert.equal(r.customerName, 'Muhammad Ali');
    assert.equal(r.membershipNo, 'PV-MEM-0012');
    assert.equal(r.customerPhone, '+923001234567');
    assert.equal(r.customerCnic, '35201-1234567-1');
    assert.equal(r.fatherOrHusbandName, 'Ahmed Ali');
    assert.equal(r.customerStrikeCount, 0);
    assert.deepEqual(r.customerStrikeHistory, []);
    assert.equal(r.plotId, 'plot-501');
    assert.equal(r.plotNumber, '501');
    assert.equal(r.blockName, 'Overseas Block');
    assert.equal(r.plotSize, '1 Kanal');
    assert.equal(r.plotCategory, 'residential');
    assert.equal(r.feeType, 'plot_installment');
    assert.equal(r.paymentType, 'installment');
    assert.equal(r.installmentNumber, 3);
    assert.equal(r.verificationToken, 'token-abc-123');
    assert.equal(r.qrTarget, 'https://primeview.pk/verify/PV-2026-00042');

    // Customer nested object parity
    assert.deepEqual(r.customer, {
      id: 'cust-2001',
      fullName: 'Muhammad Ali',
      membershipNo: 'PV-MEM-0012',
      phone: '+923001234567',
      cnic: '35201-1234567-1',
      strikeCount: 0,
      fatherOrHusbandName: 'Ahmed Ali',
    });

    // Slip nested object parity
    assert.deepEqual(r.slip, {
      slipNumber: 'PV-2026-00042',
      securityHash: 'sha256-hash-xyz',
      verificationToken: 'token-abc-123',
      qrTarget: 'https://primeview.pk/verify/PV-2026-00042',
      qrPayload: 'https://primeview.pk/verify/PV-2026-00042',
      verifiedAt: '2026-04-16',
      verifiedBy: 'Hassan Ali (Finance)',
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Zero Matching Receipts
  // ───────────────────────────────────────────────────────────────────────────
  test('3. Zero matching receipts returns empty receipts list and total = 0', async () => {
    const { prismaService } = createMockPrismaService(async () => [
      { totalCount: 0, id: null },
    ]);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession);

    assert.equal(result.ok, true);
    assert.equal(result.total, 0);
    assert.deepEqual(result.receipts, []);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. Out-of-bounds Page Preserves Nonzero Total Count
  // ───────────────────────────────────────────────────────────────────────────
  test('4. Out-of-bounds page (page 4 of 25 records) preserves total = 25 while receipts is empty', async () => {
    const { prismaService } = createMockPrismaService(async () => [
      {
        totalCount: 25,
        id: null,
        customerId: null,
        bookingId: null,
      },
    ]);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession, 4, 10);

    assert.equal(result.ok, true);
    assert.equal(result.total, 25);
    assert.equal(result.page, 4);
    assert.equal(result.pageSize, 10);
    assert.deepEqual(result.receipts, []);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Null / Missing Relations Fallback
  // ───────────────────────────────────────────────────────────────────────────
  test('5. Null customer, booking, plot, block, and paymentRecord gracefully default to safe empty fields', async () => {
    const mockDbRow = {
      totalCount: 1,
      id: 'rcpt-bare-1',
      customerId: null,
      bookingId: 'bk-orphan-1',
      paymentRecordId: null,
      depositoryBank: null,
      transactionRef: null,
      paymentDate: null,
      amount: '1000',
      paymentKind: 'regular',
      status: 'pending',
      verifiedByAdminId: null,
      verifiedAt: null,
      rejectionReason: null,
      slipNumber: null,
      slipNumberFormatVersion: null,
      verificationToken: null,
      qrTarget: null,
      securityHash: null,
      uploadedAt: null,
      replacesReceiptId: null,
      issuedByNameSnapshot: null,
      hasPhoto: false,
      customerFullName: null,
      customerMembershipNo: null,
      customerPhone: null,
      customerCnic: null,
      customerFatherOrHusbandName: null,
      customerStrikeCount: null,
      bookingPaymentType: null,
      plotId: null,
      plotNumber: null,
      plotSize: null,
      plotCategory: null,
      blockName: null,
      paymentRecordFeeType: null,
      paymentRecordInstallmentNumber: null,
      adminFullName: null,
      adminUsername: null,
    };

    const { prismaService } = createMockPrismaService(async () => [mockDbRow]);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession);

    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    const r = result.receipts[0];
    assert.equal(r.customer, null);
    assert.equal(r.customerName, '');
    assert.equal(r.membershipNo, '');
    assert.equal(r.fatherOrHusbandName, '');
    assert.equal(r.customerStrikeCount, 0);
    assert.deepEqual(r.customerStrikeHistory, []);
    assert.equal(r.plotNumber, '');
    assert.equal(r.blockName, '');
    assert.equal(r.plotSize, '');
    assert.equal(r.plotCategory, '');
    assert.equal(r.feeType, '');
    assert.equal(r.paymentDate, null);
    assert.equal(r.verifiedByAdminName, null);
    assert.equal(r.hasPhoto, false);
    assert.equal(r.slip, undefined);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Verifier Snapshot and Admin Fallback Resolution
  // ───────────────────────────────────────────────────────────────────────────
  test('6. Verifier name correctly resolves: snapshot > adminFullName > adminUsername > null', async () => {
    const rowA = {
      totalCount: 1, id: '1', verifiedByAdminId: 'adm-1', issuedByNameSnapshot: 'Special Officer',
      adminFullName: 'System Admin', adminUsername: 'sysadmin',
    };
    const rowB = {
      totalCount: 1, id: '2', verifiedByAdminId: 'adm-1', issuedByNameSnapshot: '   ',
      adminFullName: 'Jane Doe', adminUsername: 'jdoe',
    };
    const rowC = {
      totalCount: 1, id: '3', verifiedByAdminId: 'adm-1', issuedByNameSnapshot: null,
      adminFullName: null, adminUsername: 'jdoe',
    };
    const rowD = {
      totalCount: 1, id: '4', verifiedByAdminId: null, issuedByNameSnapshot: null,
      adminFullName: null, adminUsername: null,
    };

    const { prismaService } = createMockPrismaService(async () => [rowA, rowB, rowC, rowD]);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession);

    assert.equal(result.receipts[0].verifiedByAdminName, 'Special Officer');
    assert.equal(result.receipts[1].verifiedByAdminName, 'Jane Doe');
    assert.equal(result.receipts[2].verifiedByAdminName, 'jdoe');
    assert.equal(result.receipts[3].verifiedByAdminName, null);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Status Filtering and Normalization (declined -> rejected)
  // ───────────────────────────────────────────────────────────────────────────
  test('7. Status filter normalization: declined maps to rejected, and all omits status clause', async () => {
    let capturedQuery: { text: string; values: any[] } | null = null;
    const { prismaService } = createMockPrismaService(async (q) => {
      capturedQuery = q;
      return [{ totalCount: 0, id: null }];
    });
    const service = new ReceiptsService(prismaService, null as any, null as any);

    // Test 'declined' -> should pass 'rejected'
    await service.getAdminReceipts('declined', undefined, superAdminSession);
    assert.ok(capturedQuery);
    assert.ok(capturedQuery.text.includes('r."status" ='), 'SQL should filter by r.status');
    assert.ok(capturedQuery.values.includes('rejected'), 'declined must be mapped to rejected');

    // Test 'all' -> should omit status condition
    capturedQuery = null;
    await service.getAdminReceipts('all', undefined, superAdminSession);
    assert.ok(capturedQuery);
    assert.ok(!capturedQuery.text.includes('r."status" ='), 'all filter should not generate status condition');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Search Parameterization and Wildcard Escaping
  // ───────────────────────────────────────────────────────────────────────────
  test('8. Search parameterizes escape character and escapes %, _, and \\', async () => {
    let capturedQuery: { text: string; values: any[] } | null = null;
    const { prismaService } = createMockPrismaService(async (q) => {
      capturedQuery = q;
      return [{ totalCount: 0, id: null }];
    });
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const rawSearch = '100%_\\test';
    await service.getAdminReceipts(undefined, rawSearch, superAdminSession);

    assert.ok(capturedQuery);
    assert.ok(capturedQuery.text.includes('ESCAPE'), 'SQL must contain ESCAPE keyword');
    assert.ok(capturedQuery.values.includes('\\'), 'Escape character \\ must be passed as parameter');

    const expectedEscaped = '%100\\%\\_\\\\test%';
    assert.ok(
      capturedQuery.values.includes(expectedEscaped),
      `Expected parameter ${expectedEscaped} in query values, got ${JSON.stringify(capturedQuery.values)}`
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 9. Server-Side Photo Detection SQL Projection
  // ───────────────────────────────────────────────────────────────────────────
  test('9. SQL contains server-side pg_column_size photo check', async () => {
    let capturedQuery: { text: string; values: any[] } | null = null;
    const { prismaService } = createMockPrismaService(async (q) => {
      capturedQuery = q;
      return [{ totalCount: 0, id: null }];
    });
    const service = new ReceiptsService(prismaService, null as any, null as any);

    await service.getAdminReceipts(undefined, undefined, superAdminSession);

    assert.ok(capturedQuery);
    assert.ok(
      capturedQuery.text.includes('(pg_column_size(r."receiptFileUrl") > 1) AS "hasPhoto"'),
      'Must project hasPhoto via pg_column_size without retrieving receiptFileUrl content'
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 10. Pagination Clamping and Offset Math
  // ───────────────────────────────────────────────────────────────────────────
  test('10. Pagination bounds: page <= 0 clamps to 1, pageSize > 10 clamps to 10', async () => {
    let capturedQuery: { text: string; values: any[] } | null = null;
    const { prismaService } = createMockPrismaService(async (q) => {
      capturedQuery = q;
      return [{ totalCount: 0, id: null }];
    });
    const service = new ReceiptsService(prismaService, null as any, null as any);

    const result = await service.getAdminReceipts(undefined, undefined, superAdminSession, -3, 50);

    assert.equal(result.page, 1, 'Negative page should clamp to 1');
    assert.equal(result.pageSize, 10, 'Page size > 10 should clamp to 10');

    assert.ok(capturedQuery);
    assert.ok(capturedQuery.values.includes(10), 'LIMIT 10 must be in parameters');
    assert.ok(capturedQuery.values.includes(0), 'OFFSET 0 must be in parameters');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 11. RBAC Authorization Enforcement
  // ───────────────────────────────────────────────────────────────────────────
  test('11. Unauthorized sessions throw ForbiddenException', async () => {
    const { prismaService } = createMockPrismaService(async () => []);
    const service = new ReceiptsService(prismaService, null as any, null as any);

    await assert.rejects(
      async () => {
        await service.getAdminReceipts(undefined, undefined, unauthorizedSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        const resp = err.getResponse() as Record<string, any>;
        assert.equal(resp?.error, 'FORBIDDEN');
        assert.equal(resp?.message, 'You do not have Receipt Verification Authority.');
        return true;
      }
    );
  });

});
