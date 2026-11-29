import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { ForbiddenException, BadRequestException } from '@nestjs/common';

describe('Manual Receipt Authorization Vulnerability Audit', () => {
  const dummyDto: any = {
    memberName: 'Audit Test Member',
    amount: 1000000,
    paymentMode: 'Cash',
    receiptDate: '2026-11-20',
    paymentCategory: 'Installment',
    onAccountOf: 'Security Audit Test',
  };

  const mockPrisma: any = {
    withScopedSession: async (session: any, fn: any) => fn(mockPrisma),
    receiptApprovalIdempotency: {
      findUnique: async () => null,
      create: async () => ({ id: 'idem-1' }),
      update: async () => ({}),
    },
    $executeRaw: async () => 1,
    receiptNumberReservation: {
      findFirst: async () => null,
      create: async (args: any) => ({ id: 'res-1', ...args.data }),
      update: async () => ({}),
    },
    receiptSubmission: { findFirst: async () => null },
    manualReceipt: {
      findFirst: async () => null,
      create: async (args: any) => ({ id: 'manual-1', ...args.data }),
      update: async (args: any) => ({ id: 'manual-1', ...args.data }),
    },
    auditEntry: {
      create: async () => ({ id: 'audit-1' }),
    },
  };

  const service = new ReceiptsService(mockPrisma, {} as any, {} as any);

  test('Case 1: Super Admin is Allowed', async () => {
    const superAdminSession = {
      adminId: 'super-1',
      username: 'secretary',
      role: 'super_admin',
    };
    const res = await service.createManualReceipt(dummyDto, superAdminSession, 'idem-super-1');
    assert.ok(res);
    assert.equal(res.id, 'manual-1');
  });

  test('Case 2: Manager with can_issue_manual_receipts: true is Allowed', async () => {
    const authorizedSubAdmin = {
      adminId: 'sub-1',
      username: 'manager_auth',
      role: 'sub_admin',
      permissions: {
        can_issue_manual_receipts: true,
        can_verify_receipts: false,
      },
    };
    const res = await service.createManualReceipt(dummyDto, authorizedSubAdmin, 'idem-sub-1');
    assert.ok(res);
  });

  test('Case 3: Manager with can_issue_manual_receipts: false, BUT can_verify_receipts: true -> VULNERABILITY REPRODUCTION', async () => {
    const vulnerableSubAdmin = {
      adminId: 'sub-2',
      username: 'manager_no_manual',
      role: 'sub_admin',
      permissions: {
        can_issue_manual_receipts: false,
        can_verify_receipts: true, // Should only verify citizen submissions, NOT issue manual receipts!
      },
    };

    // CURRENT BEHAVIOR: It SUCCEEDS because of line 3481:
    // const hasAuth = Boolean(session.permissions?.can_issue_manual_receipts || session.permissions?.can_verify_receipts);
    let error: any = null;
    let result: any = null;
    try {
      result = await service.createManualReceipt(dummyDto, vulnerableSubAdmin, 'idem-sub-2');
    } catch (err) {
      error = err;
    }

    console.log('Case 3 Actual Result:', result ? 'ALLOWED (VULNERABILITY CONFIRMED!)' : error?.message);
    assert.ok(result, 'CONFIRMED: Sub-admin with can_issue_manual_receipts: false is allowed if can_verify_receipts: true');
  });

  test('Case 4: Manager with BOTH permissions false -> Throws 403 Forbidden', async () => {
    const unauthorizedSubAdmin = {
      adminId: 'sub-3',
      username: 'manager_none',
      role: 'sub_admin',
      permissions: {
        can_issue_manual_receipts: false,
        can_verify_receipts: false,
      },
    };

    await assert.rejects(
      async () => {
        await service.createManualReceipt(dummyDto, unauthorizedSubAdmin, 'idem-sub-3');
      },
      (err: any) => {
        assert.equal(err.status, 403);
        assert.equal(err.response?.error, 'ACCESS_DENIED');
        return true;
      }
    );
  });

  test('Case 5: Impersonation check: Does backend trust issuedByName/issuedByAdminId from request body?', async () => {
    const attackerSession = {
      adminId: 'attacker-sub-id',
      username: 'attacker_sub',
      fullName: 'Attacker Officer',
      role: 'sub_admin',
      permissions: {
        can_issue_manual_receipts: true,
      },
    };

    const spoofDto: any = {
      ...dummyDto,
      issuedByName: 'Secretary (Super Admin)',
      issuedByAdminId: 'super-admin-target-id',
    };

    let createdData: any = null;
    const capturePrisma: any = {
      ...mockPrisma,
      withScopedSession: async (session: any, fn: any) => fn(capturePrisma),
      manualReceipt: {
        findFirst: async () => null,
        create: async (args: any) => {
          createdData = args.data;
          return { id: 'manual-1', ...args.data };
        },
        update: async (args: any) => ({ id: 'manual-1', ...args.data }),
      },
    };

    const captureService = new ReceiptsService(capturePrisma, {} as any, {} as any);
    await captureService.createManualReceipt(spoofDto, attackerSession, 'idem-spoof-1');

    // Check if backend used attackerSession or trusted DTO
    assert.equal(createdData.issuedByAdminId, 'attacker-sub-id', 'Backend must use authenticated session adminId');
    assert.equal(createdData.issuedByName, 'Attacker Officer', 'Backend must use authenticated session fullName');
  });
});
