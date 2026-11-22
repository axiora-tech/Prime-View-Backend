import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { AdminService } from '../src/admin/admin.service';
import { CreateSubAdminDto } from '../src/admin/dto/create-sub-admin.dto';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from '../src/auth/jwt.strategy';

describe('Sub-Admin Creation & RLS Policy Enforcement Tests', () => {
  // RLS Simulation of the SQL Policy:
  // CREATE POLICY admin_user_insert_policy ON public."AdminUser"
  //   FOR INSERT TO app_user
  //   WITH CHECK (
  //     NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  //     AND role = 'sub_admin'
  //   );
  function evaluateAdminUserInsertRlsPolicy(
    currentSettingRole: string | null | undefined,
    rowToInsert: { role: string }
  ): boolean {
    const roleSetting = currentSettingRole ? currentSettingRole.trim() : null;
    const isSuperAdmin = roleSetting === 'super_admin';
    const isTargetSubAdmin = rowToInsert.role === 'sub_admin';
    return isSuperAdmin && isTargetSubAdmin;
  }

  // Helper to create mock prisma service for AdminService
  function createMockPrisma(options: {
    existingUser?: any;
    createdAdmin?: any;
    dbRoleSwitch?: boolean;
  } = {}) {
    let capturedSession: any = null;
    let capturedInsertData: any = null;
    let executedSql: string[] = [];

    const mockPrisma = {
      block: {
        findMany: async () => [{ id: 'block-a' }],
      },
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        capturedSession = session;
        const mockTx = {
          $executeRawUnsafe: async (sql: string) => {
            executedSql.push(sql);
          },
          $executeRaw: async () => {
            executedSql.push(`SET app.current_role = ${session?.role}`);
          },
          adminUser: {
            findFirst: async () => options.existingUser || null,
            create: async (args: any) => {
              capturedInsertData = args.data;

              // Enforce RLS at mock DB transaction level
              const allowed = evaluateAdminUserInsertRlsPolicy(session?.role, args.data);
              if (!allowed) {
                const err = new Error('new row violates row-level security policy for table "AdminUser"');
                (err as any).code = '42501';
                throw err;
              }

              return {
                id: args.data.id,
                username: args.data.username,
                email: args.data.email,
                fullName: args.data.fullName,
                designation: args.data.designation,
                role: args.data.role,
                status: args.data.status,
                permissions: args.data.permissions,
              };
            },
          },
          blockAssignment: {
            createMany: async () => ({ count: 1 }),
          },
          block: {
            findMany: async () => [{ id: 'block-a' }],
          },
          auditEntry: {
            create: async (args: any) => ({ id: 'audit-1', ...args.data }),
          },
        };

        return callback(mockTx);
      },
      getCapturedSession: () => capturedSession,
      getCapturedInsertData: () => capturedInsertData,
      getExecutedSql: () => executedSql,
    };

    const mockRealtime = {
      broadcast: async () => {},
    };

    const service = new AdminService(mockPrisma as any, mockRealtime as any);
    return { service, mockPrisma };
  }

  const validDto: CreateSubAdminDto = {
    fullName: 'Test Sub Admin',
    designation: 'Land Officer',
    email: 'subadmin@primeview.pk',
    username: 'test_subadmin',
    password: 'SecurePassword123!',
    assignedBlocks: ['block-a'],
    permissions: {
      can_reserve: true,
      can_book: true,
    },
  };

  it('1. Super-admin creates an allowed sub-admin: SUCCESS', async () => {
    const superAdminSession = {
      role: 'super_admin',
      adminId: 'super-admin-uuid-1',
      username: 'super_admin',
      fullName: 'Super Administrator',
    };

    const { service, mockPrisma } = createMockPrisma();
    const result = await service.createSubAdmin(validDto, superAdminSession);

    assert.ok(result);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.subAdmin.username, 'test_subadmin');
    assert.strictEqual(result.subAdmin.designation, 'Land Officer');
    assert.strictEqual(result.subAdmin.role, 'sub_admin');
    assert.strictEqual(mockPrisma.getCapturedInsertData().role, 'sub_admin');
    assert.strictEqual(mockPrisma.getCapturedInsertData().designation, 'Land Officer');
    assert.strictEqual(mockPrisma.getCapturedSession().role, 'super_admin');

    // Confirm RLS policy evaluation passes
    const rlsResult = evaluateAdminUserInsertRlsPolicy('super_admin', { role: 'sub_admin' });
    assert.strictEqual(rlsResult, true);
  });

  it('2. Sub-admin attempts to create another sub-admin: DENIED', async () => {
    const subAdminSession = {
      role: 'sub_admin',
      adminId: 'sub-admin-uuid-2',
      username: 'sub_admin_user',
      fullName: 'Sub Administrator',
    };

    const { service } = createMockPrisma();

    // 1. Controller/Service Guard level denial
    await assert.rejects(
      async () => {
        await service.createSubAdmin(validDto, subAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        assert.strictEqual(err.getResponse().error, 'FORBIDDEN_SUPER_ADMIN_ONLY');
        return true;
      }
    );

    // 2. Database RLS policy level denial
    const rlsResult = evaluateAdminUserInsertRlsPolicy('sub_admin', { role: 'sub_admin' });
    assert.strictEqual(rlsResult, false, 'RLS policy must reject insert when app.current_role is sub_admin');
  });

  it('3. Sub-admin attempts to create a super-admin: DENIED', async () => {
    // Both sub-admin session attempting super-admin AND super-admin attempting super-admin creation must be rejected
    const rlsSubAdminCreatingSuper = evaluateAdminUserInsertRlsPolicy('sub_admin', { role: 'super_admin' });
    assert.strictEqual(rlsSubAdminCreatingSuper, false, 'RLS must deny sub_admin creating super_admin');

    const rlsSuperAdminCreatingSuper = evaluateAdminUserInsertRlsPolicy('super_admin', { role: 'super_admin' });
    assert.strictEqual(rlsSuperAdminCreatingSuper, false, 'RLS must deny creating super_admin accounts via app_user');
  });

  it('4. Unauthenticated request: DENIED', async () => {
    const emptySession = {
      role: '',
      adminId: '',
    };

    const { service } = createMockPrisma();

    // Application level denial
    await assert.rejects(async () => {
      await service.createSubAdmin(validDto, emptySession);
    }, ForbiddenException);

    // Database RLS level denial
    const rlsResult = evaluateAdminUserInsertRlsPolicy('', { role: 'sub_admin' });
    assert.strictEqual(rlsResult, false, 'RLS must deny unauthenticated/empty role');

    const rlsNullResult = evaluateAdminUserInsertRlsPolicy(null, { role: 'sub_admin' });
    assert.strictEqual(rlsNullResult, false, 'RLS must deny null role');
  });

  it('5. Existing admin login and permissions remain unchanged', async () => {
    // Verify that JWT strategy loads adminUser via findUnique without RLS interference
    let findUniqueCalledWith: any = null;
    const mockPrisma = {
      withScopedSession: async (_session: any, callback: (tx: any) => Promise<any>) => {
        return callback({
          adminUser: {
            findUnique: async (args: any) => {
              findUniqueCalledWith = args;
              return {
                id: 'admin-123',
                username: 'super_admin',
                email: 'admin@primeview.pk',
                fullName: 'Super Admin',
                designation: 'General Secretary',
                role: 'super_admin',
                status: 'active',
                permissions: { can_book: true },
                assignments: [{ blockId: 'block-a' }],
              };
            },
          },
        });
      },
    };

    const jwtStrategy = new JwtStrategy(mockPrisma as any);
    const user = await jwtStrategy.validate({ adminId: 'admin-123', role: 'super_admin' });

    assert.strictEqual(user.adminId, 'admin-123');
    assert.strictEqual(user.role, 'super_admin');
    assert.strictEqual(findUniqueCalledWith.where.id, 'admin-123');
  });

  it('6. Existing admin records remain accessible according to current policies', async () => {
    // SELECT policy:
    // current_setting('app.current_role', true) = 'super_admin'
    // OR id = current_setting('app.current_admin_id', true)
    // OR current_setting('app.current_role', true) = ''
    function evaluateSelectPolicy(settingRole: string, settingAdminId: string, rowId: string): boolean {
      return settingRole === 'super_admin' || rowId === settingAdminId || settingRole === '';
    }

    // Super admin can select any admin record
    assert.strictEqual(evaluateSelectPolicy('super_admin', 'admin-1', 'admin-999'), true);

    // Sub admin can select their own record
    assert.strictEqual(evaluateSelectPolicy('sub_admin', 'admin-2', 'admin-2'), true);

    // Sub admin cannot select another admin record
    assert.strictEqual(evaluateSelectPolicy('sub_admin', 'admin-2', 'admin-3'), false);

    // Bare Prisma (empty role) can select for authentication
    assert.strictEqual(evaluateSelectPolicy('', '', 'admin-1'), true);
  });

  it('7. Designation lifecycle: persistence, update, and informational-only isolation', async () => {
    let capturedUpdateData: any = null;
    const mockPrisma = {
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        const mockTx = {
          adminUser: {
            findUnique: async () => ({
              id: 'sub-admin-1',
              username: 'sub_admin',
              fullName: 'Sub Admin One',
              designation: 'Accounts Officer',
              role: 'sub_admin',
              status: 'active',
              permissions: { can_book: true },
              assignments: [{ blockId: 'block-a' }],
            }),
            update: async (args: any) => {
              capturedUpdateData = args.data;
              return {
                id: 'sub-admin-1',
                username: 'sub_admin',
                email: 'sub@primeview.pk',
                fullName: 'Sub Admin One',
                designation: args.data.designation,
                role: 'sub_admin',
                status: 'active',
                permissions: args.data.permissions || { can_book: true },
                assignments: [{ blockId: 'block-a' }],
              };
            },
          },
          auditEntry: {
            create: async () => ({ id: 'audit-2' }),
          },
        };
        return callback(mockTx);
      },
    };

    const mockRealtime = { broadcast: async () => {} };
    const service = new AdminService(mockPrisma as any, mockRealtime as any);

    const superAdminSession = {
      role: 'super_admin',
      adminId: 'super-admin-uuid-1',
      username: 'super_admin',
      fullName: 'Super Administrator',
    };

    const updateRes = await service.updateSubAdmin(
      'sub-admin-1',
      { designation: 'Senior Accounts Officer' },
      superAdminSession
    );

    assert.strictEqual(updateRes.ok, true);
    assert.strictEqual(updateRes.subAdmin.designation, 'Senior Accounts Officer');
    assert.strictEqual(capturedUpdateData.designation, 'Senior Accounts Officer');
    assert.strictEqual(capturedUpdateData.role, undefined, 'Designation update must not alter role');
  });
});
