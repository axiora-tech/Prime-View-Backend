import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as bcrypt from 'bcrypt';
import {
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { AdminService } from '../src/admin/admin.service';

describe('PERF-05: Admin Self-Service Password Change Optimization Test Suite', () => {
  let originalCompare: any;
  let originalHash: any;
  let activeTxCount = 0;
  const activeTxDuringCompare: number[] = [];
  const activeTxDuringHash: number[] = [];

  beforeEach(() => {
    activeTxCount = 0;
    activeTxDuringCompare.length = 0;
    activeTxDuringHash.length = 0;

    originalCompare = bcrypt.compare;
    originalHash = bcrypt.hash;

    (bcrypt as any).compare = async (data: string | Buffer, encrypted: string) => {
      activeTxDuringCompare.push(activeTxCount);
      return originalCompare(data, encrypted);
    };

    (bcrypt as any).hash = async (data: string | Buffer, saltOrRounds: string | number) => {
      activeTxDuringHash.push(activeTxCount);
      return originalHash(data, saltOrRounds);
    };
  });

  afterEach(() => {
    (bcrypt as any).compare = originalCompare;
    (bcrypt as any).hash = originalHash;
  });

  interface MockOptions {
    adminRecord?: any;
    updateManyCount?: number;
  }

  function createMockPrismaService(opts: MockOptions = {}) {
    let transactionIndex = 0;
    const transactionsExecuted: Array<{
      index: number;
      queries: string[];
    }> = [];

    let capturedFindUniqueArgs: any = null;
    let capturedUpdateManyArgs: any = null;
    let capturedAuditCreateArgs: any = null;
    let updateTxInstance: any = null;
    let auditTxInstance: any = null;

    const currentAdmin = opts.adminRecord !== undefined
      ? opts.adminRecord
      : {
          id: 'admin-uuid-1',
          username: 'super_admin_test',
          fullName: 'Test Super Administrator',
          role: 'super_admin',
          passwordHash: bcrypt.hashSync('OldPassword123!', 10),
          failedLoginAttempts: 3,
          lockedUntil: new Date(),
        };

    const mockPrisma = {
      getActiveTxCount: () => activeTxCount,
      getCapturedFindUniqueArgs: () => capturedFindUniqueArgs,
      getCapturedUpdateManyArgs: () => capturedUpdateManyArgs,
      getCapturedAuditCreateArgs: () => capturedAuditCreateArgs,
      getUpdateTxInstance: () => updateTxInstance,
      getAuditTxInstance: () => auditTxInstance,
      getTransactionsExecuted: () => transactionsExecuted,

      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        activeTxCount++;
        const currentTxId = ++transactionIndex;
        const txLog: string[] = [];

        const mockTx = {
          txId: currentTxId,
          adminUser: {
            findUnique: async (args: any) => {
              txLog.push('adminUser.findUnique');
              capturedFindUniqueArgs = args;
              return currentAdmin;
            },
            updateMany: async (args: any) => {
              txLog.push('adminUser.updateMany');
              capturedUpdateManyArgs = args;
              updateTxInstance = mockTx;
              const count = opts.updateManyCount !== undefined ? opts.updateManyCount : 1;
              return { count };
            },
          },
          auditEntry: {
            create: async (args: any) => {
              txLog.push('auditEntry.create');
              capturedAuditCreateArgs = args;
              auditTxInstance = mockTx;
              return { id: 'audit-uuid-1', ...args.data };
            },
          },
        };

        try {
          return await callback(mockTx);
        } finally {
          activeTxCount--;
          transactionsExecuted.push({
            index: currentTxId,
            queries: txLog,
          });
        }
      },
    };

    return { mockPrisma, currentAdmin };
  }

  const validSession = {
    adminId: 'admin-uuid-1',
    role: 'super_admin',
    username: 'super_admin_test',
  };

  test('1. Missing session throws UnauthorizedException', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await assert.rejects(
      async () => {
        await service.changeOwnPassword(
          { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
          null
        );
      },
      (err: any) => {
        assert.ok(err instanceof UnauthorizedException);
        assert.equal(err.message, 'Invalid session');
        return true;
      }
    );

    await assert.rejects(
      async () => {
        await service.changeOwnPassword(
          { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
          {} as any
        );
      },
      (err: any) => {
        assert.ok(err instanceof UnauthorizedException);
        assert.equal(err.message, 'Invalid session');
        return true;
      }
    );
  });

  test('2. Administrator not found throws NotFoundException', async () => {
    const { mockPrisma } = createMockPrismaService({ adminRecord: null });
    const service = new AdminService(mockPrisma as any, {} as any);

    await assert.rejects(
      async () => {
        await service.changeOwnPassword(
          { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
          validSession
        );
      },
      (err: any) => {
        assert.ok(err instanceof NotFoundException);
        assert.equal(err.message, 'Administrator account not found');
        return true;
      }
    );
  });

  test('3. Incorrect current password throws BadRequestException with exact error body', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await assert.rejects(
      async () => {
        await service.changeOwnPassword(
          { oldPassword: 'WrongPassword999!', newPassword: 'NewPassword123!' },
          validSession
        );
      },
      (err: any) => {
        assert.ok(err instanceof BadRequestException);
        const response = err.getResponse();
        assert.deepEqual(response, {
          error: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password does not match.',
        });
        return true;
      }
    );
  });

  test('4. bcrypt.compare executes strictly after the read transaction has completed (zero active transactions during compare)', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    assert.equal(activeTxDuringCompare.length, 1, 'bcrypt.compare should be called exactly once');
    assert.equal(
      activeTxDuringCompare[0],
      0,
      'RUNTIME VIOLATION: bcrypt.compare was called while a database transaction was open!'
    );

    const executed = mockPrisma.getTransactionsExecuted();
    assert.equal(executed.length, 2, 'There should be exactly two transactions (read, then OCC update)');
    assert.deepEqual(executed[0].queries, ['adminUser.findUnique']);
  });

  test('5. bcrypt.hash executes outside any active transaction', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    assert.equal(activeTxDuringHash.length, 1, 'bcrypt.hash should be called exactly once');
    assert.equal(
      activeTxDuringHash[0],
      0,
      'RUNTIME VIOLATION: bcrypt.hash was called while a database transaction was open!'
    );
  });

  test('6. Correct current password updates administrator successfully', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    const result = await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    assert.deepEqual(result, { ok: true, message: 'Password changed successfully.' });
  });

  test('7. The update operation is conditional: { id: adminId, passwordHash: originalHash }', async () => {
    const { mockPrisma, currentAdmin } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    const updateArgs = mockPrisma.getCapturedUpdateManyArgs();
    assert.ok(updateArgs, 'adminUser.updateMany must be called');
    assert.deepEqual(updateArgs.where, {
      id: validSession.adminId,
      passwordHash: currentAdmin.passwordHash,
    });
  });

  test('8. failedLoginAttempts: 0 and lockedUntil: null are reset upon password change', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    const updateArgs = mockPrisma.getCapturedUpdateManyArgs();
    assert.ok(updateArgs, 'adminUser.updateMany must be called');
    assert.equal(updateArgs.data.failedLoginAttempts, 0);
    assert.equal(updateArgs.data.lockedUntil, null);
    assert.ok(updateArgs.data.passwordHash, 'New password hash must be provided');
    assert.notEqual(
      updateArgs.data.passwordHash,
      'OldPassword123!',
      'Password must be hashed'
    );
    const matchesNewPassword = await bcrypt.compare('NewPassword123!', updateArgs.data.passwordHash);
    assert.equal(matchesNewPassword, true, 'Stored hash must match new password');
  });

  test('9. Audit log entry is created only when the conditional update succeeds', async () => {
    const { mockPrisma, currentAdmin } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    const auditArgs = mockPrisma.getCapturedAuditCreateArgs();
    assert.ok(auditArgs, 'tx.auditEntry.create must be called on successful update');
    assert.deepEqual(auditArgs.data, {
      actorId: currentAdmin.id,
      actorName: currentAdmin.fullName,
      actorRole: currentAdmin.role,
      action: 'ADMIN_PASSWORD_CHANGED',
      entityType: 'admin_user',
      entityId: currentAdmin.id,
      details: `Password changed by administrator ${currentAdmin.fullName} (${currentAdmin.username})`,
    });
  });

  test('10. The audit log insertion and administrator update execute within the same transaction', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    const updateTx = mockPrisma.getUpdateTxInstance();
    const auditTx = mockPrisma.getAuditTxInstance();

    assert.ok(updateTx, 'Update tx instance must exist');
    assert.ok(auditTx, 'Audit tx instance must exist');
    assert.equal(
      updateTx.txId,
      auditTx.txId,
      'updateMany and auditEntry.create must execute within the exact same database transaction'
    );

    const executed = mockPrisma.getTransactionsExecuted();
    assert.equal(executed.length, 2);
    assert.deepEqual(executed[1].queries, ['adminUser.updateMany', 'auditEntry.create']);
  });

  test('11. OCC conflict (updateResult.count === 0): throws ConflictException with CONCURRENT_PASSWORD_CHANGE', async () => {
    const { mockPrisma } = createMockPrismaService({ updateManyCount: 0 });
    const service = new AdminService(mockPrisma as any, {} as any);

    await assert.rejects(
      async () => {
        await service.changeOwnPassword(
          { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
          validSession
        );
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        const response = err.getResponse();
        assert.deepEqual(response, {
          error: 'CONCURRENT_PASSWORD_CHANGE',
          message: 'Password was updated by another request. Please try again.',
        });
        return true;
      }
    );
  });

  test('12. OCC conflict does NOT create an audit entry and does NOT overwrite the newer password hash', async () => {
    const { mockPrisma } = createMockPrismaService({ updateManyCount: 0 });
    const service = new AdminService(mockPrisma as any, {} as any);

    try {
      await service.changeOwnPassword(
        { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
        validSession
      );
    } catch {
      // Expected ConflictException
    }

    const auditArgs = mockPrisma.getCapturedAuditCreateArgs();
    assert.equal(
      auditArgs,
      null,
      'tx.auditEntry.create must NOT be called when updateMany count is 0'
    );
  });

  test('13. Successful change returns { ok: true, message: "Password changed successfully." }', async () => {
    const { mockPrisma } = createMockPrismaService();
    const service = new AdminService(mockPrisma as any, {} as any);

    const result = await service.changeOwnPassword(
      { oldPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
      validSession
    );

    assert.equal(result.ok, true);
    assert.equal(result.message, 'Password changed successfully.');
  });
});

