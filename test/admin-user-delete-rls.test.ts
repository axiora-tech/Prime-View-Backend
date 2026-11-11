import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminService } from '../src/admin/admin.service';

const MIGRATION_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111043000_admin_user_delete_rls_policy/migration.sql',
);
const ROLLBACK_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111043000_admin_user_delete_rls_policy/rollback.sql',
);

interface AdminRow {
  id: string;
  username: string;
  email: string;
  fullName: string;
  role: 'super_admin' | 'sub_admin' | 'customer';
  status: string;
}

interface BlockAssignmentRow {
  id: string;
  adminId: string;
  blockId: string;
}

interface BookingRequestRow {
  id: string;
  requestedByAdminId: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
}

function evaluateAdminUserDeleteRls(
  session: { role?: string | null; adminId?: string | null },
  target: { id: string; role: string },
): boolean {
  const role = session.role ? session.role.trim() : '';
  const adminId = session.adminId ? session.adminId.trim() : '';
  if (role !== 'super_admin') return false;
  if (!adminId) return false;
  if (target.role !== 'sub_admin') return false;
  return target.id !== adminId;
}

function createHarness(options: {
  admins?: AdminRow[];
  assignments?: BlockAssignmentRow[];
  bookingRequests?: BookingRequestRow[];
  hasAdminDeletePrivilege?: boolean;
}) {
  const state = {
    admins: [...(options.admins ?? [])],
    assignments: [...(options.assignments ?? [])],
    bookingRequests: [...(options.bookingRequests ?? [])],
    auditEntries: [] as any[],
    broadcasts: [] as Array<{ channel: string; event: string; payload: any }>,
    hasAdminDeletePrivilege: options.hasAdminDeletePrivilege ?? true,
  };

  const mockPrisma = {
    withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
      // Transactional snapshot so any exception rolls back prior mutations cleanly
      const snapAdmins = state.admins.map((a) => ({ ...a }));
      const snapAssignments = state.assignments.map((b) => ({ ...b }));
      const snapAudit = state.auditEntries.map((e) => ({ ...e }));

      const tx = {
        adminUser: {
          findUnique: async ({ where }: any) => {
            const found = snapAdmins.find((a) => a.id === where.id);
            if (!found) return null;
            return {
              ...found,
              assignments: snapAssignments.filter((b) => b.adminId === found.id),
            };
          },
          delete: async ({ where }: any) => {
            if (!state.hasAdminDeletePrivilege) {
              const err: any = new Error('permission denied for table AdminUser');
              err.sqlState = '42501';
              throw err;
            }
            const idx = snapAdmins.findIndex((a) => a.id === where.id);
            if (idx === -1) {
              const err: any = new Error('Record to delete does not exist.');
              err.code = 'P2025';
              throw err;
            }
            const row = snapAdmins[idx];
            if (!evaluateAdminUserDeleteRls({ role: session?.role, adminId: session?.adminId }, row)) {
              // RLS hides unauthorized target rows from DELETE, resulting in 0 rows -> P2025
              const err: any = new Error('Record to delete does not exist.');
              err.code = 'P2025';
              throw err;
            }
            const hasRestrictFk = state.bookingRequests.some((r) => r.requestedByAdminId === row.id);
            if (hasRestrictFk) {
              const err: any = new Error('Foreign key constraint failed on the field: `requestedByAdminId`');
              err.code = 'P2003';
              throw err;
            }
            snapAdmins.splice(idx, 1);
            return row;
          },
        },
        bookingRequest: {
          count: async ({ where }: any) => {
            return state.bookingRequests.filter((r) => r.requestedByAdminId === where.requestedByAdminId).length;
          },
        },
        blockAssignment: {
          deleteMany: async ({ where }: any) => {
            if (session?.role !== 'super_admin') {
              return { count: 0 };
            }
            let count = 0;
            for (let i = snapAssignments.length - 1; i >= 0; i--) {
              if (snapAssignments[i].adminId === where.adminId) {
                snapAssignments.splice(i, 1);
                count++;
              }
            }
            return { count };
          },
        },
        auditEntry: {
          create: async ({ data }: any) => {
            const created = { id: `audit-${snapAudit.length + 1}`, ...data };
            snapAudit.push(created);
            return created;
          },
        },
      };

      const res = await callback(tx);
      state.admins = snapAdmins;
      state.assignments = snapAssignments;
      state.auditEntries = snapAudit;
      return res;
    },
  };

  const mockRealtime = {
    broadcast: async (channel: string, event: string, payload: any) => {
      state.broadcasts.push({ channel, event, payload });
    },
  };

  const service = new AdminService(mockPrisma as any, mockRealtime as any);
  return { service, state };
}

describe('AdminUser DELETE Privileges, RLS Policy & BookingRequest FK Handling Tests', () => {
  it('1. Migration grants DELETE on public."AdminUser" to app_user and defines super_admin-only DELETE policy', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
    assert.match(sql, /GRANT\s+DELETE\s+ON\s+TABLE\s+public\."AdminUser"\s+TO\s+app_user/i);
    assert.match(sql, /CREATE\s+POLICY\s+admin_user_delete_policy\s+ON\s+public\."AdminUser"/i);
    assert.match(sql, /FOR\s+DELETE/i);
    assert.match(sql, /TO\s+app_user/i);
    assert.match(sql, /NULLIF\(current_setting\('app\.current_role',\s*true\),\s*''\)\s*=\s*'super_admin'/i);
    assert.match(sql, /role\s*=\s*'sub_admin'/i);
    assert.match(sql, /id\s*<>\s*NULLIF\(current_setting\('app\.current_admin_id',\s*true\),\s*''\)/i);
  });

  it('2. Rollback revokes DELETE on public."AdminUser" from app_user and drops admin_user_delete_policy', () => {
    const rollbackSql = fs.readFileSync(ROLLBACK_PATH, 'utf8');
    assert.match(rollbackSql, /DROP\s+POLICY\s+IF\s+EXISTS\s+admin_user_delete_policy\s+ON\s+public\."AdminUser"/i);
    assert.match(rollbackSql, /REVOKE\s+DELETE\s+ON\s+TABLE\s+public\."AdminUser"\s+FROM\s+app_user/i);
  });

  it('3. Super-admin can delete a sub-admin without linked BookingRequests (with BlockAssignments cleanup & audit)', async () => {
    const { service, state } = createHarness({
      admins: [
        { id: 'super-1', username: 'root', email: 'root@pv.pk', fullName: 'Root Admin', role: 'super_admin', status: 'active' },
        { id: 'sub-1', username: 'ali', email: 'ali@pv.pk', fullName: 'Ali Raza', role: 'sub_admin', status: 'active' },
      ],
      assignments: [{ id: 'ba-1', adminId: 'sub-1', blockId: 'block-a' }],
      bookingRequests: [],
      hasAdminDeletePrivilege: true,
    });

    const result = await service.deleteSubAdmin('sub-1', {
      role: 'super_admin',
      adminId: 'super-1',
      username: 'root',
      fullName: 'Root Admin',
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(state.admins.some((a) => a.id === 'sub-1'), false);
    assert.strictEqual(state.assignments.length, 0);
    assert.strictEqual(state.auditEntries.length, 1);
    assert.strictEqual(state.auditEntries[0].action, 'SUB_ADMIN_DELETED');
    assert.strictEqual(state.broadcasts.length, 1);
    assert.strictEqual(state.broadcasts[0].event, 'SUB_ADMIN_DELETED');
  });

  it('4. Missing DELETE table privilege reproduces database 42501 failure', async () => {
    const { service } = createHarness({
      admins: [
        { id: 'super-1', username: 'root', email: 'root@pv.pk', fullName: 'Root Admin', role: 'super_admin', status: 'active' },
        { id: 'sub-1', username: 'ali', email: 'ali@pv.pk', fullName: 'Ali Raza', role: 'sub_admin', status: 'active' },
      ],
      hasAdminDeletePrivilege: false,
    });

    await assert.rejects(
      () =>
        service.deleteSubAdmin('sub-1', {
          role: 'super_admin',
          adminId: 'super-1',
          username: 'root',
          fullName: 'Root Admin',
        }),
      (err: any) => err?.sqlState === '42501' && /permission denied for table AdminUser/i.test(err.message),
    );
  });

  it('5. Deleting a sub-admin with linked BookingRequests returns HTTP 409 ConflictException and rolls back cleanly', async () => {
    const { service, state } = createHarness({
      admins: [
        { id: 'super-1', username: 'root', email: 'root@pv.pk', fullName: 'Root Admin', role: 'super_admin', status: 'active' },
        { id: 'sub-1', username: 'ali', email: 'ali@pv.pk', fullName: 'Ali Raza', role: 'sub_admin', status: 'active' },
      ],
      assignments: [{ id: 'ba-1', adminId: 'sub-1', blockId: 'block-a' }],
      bookingRequests: [{ id: 'br-1', requestedByAdminId: 'sub-1', status: 'approved' }],
    });

    await assert.rejects(
      () =>
        service.deleteSubAdmin('sub-1', {
          role: 'super_admin',
          adminId: 'super-1',
          username: 'root',
          fullName: 'Root Admin',
        }),
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        const resp = err.getResponse() as any;
        assert.strictEqual(resp.error, 'SUB_ADMIN_HAS_BOOKING_REQUESTS');
        assert.match(resp.message, /suspend/i);
        return true;
      },
    );

    assert.strictEqual(state.admins.some((a) => a.id === 'sub-1'), true);
    assert.strictEqual(state.assignments.length, 1);
    assert.strictEqual(state.bookingRequests.length, 1);
    assert.strictEqual(state.auditEntries.length, 0);
    assert.strictEqual(state.broadcasts.length, 0);
  });

  it('6. Non-super_admin deletion is denied with ForbiddenException (403)', async () => {
    const { service, state } = createHarness({
      admins: [
        { id: 'sub-1', username: 'ali', email: 'ali@pv.pk', fullName: 'Ali Raza', role: 'sub_admin', status: 'active' },
        { id: 'sub-2', username: 'sara', email: 'sara@pv.pk', fullName: 'Sara Khan', role: 'sub_admin', status: 'active' },
      ],
    });

    await assert.rejects(
      () => service.deleteSubAdmin('sub-2', { role: 'sub_admin', adminId: 'sub-1', username: 'ali' }),
      ForbiddenException,
    );
    await assert.rejects(
      () => service.deleteSubAdmin('sub-1', { role: 'sub_admin', adminId: 'sub-1', username: 'ali' }),
      ForbiddenException,
    );
    await assert.rejects(
      () => service.deleteSubAdmin('sub-1', { role: 'customer', customerId: 'cust-1' }),
      ForbiddenException,
    );
    assert.strictEqual(state.admins.length, 2);
  });

  it('7. Deleting a super_admin or self is denied with BadRequestException (400)', async () => {
    const { service, state } = createHarness({
      admins: [
        { id: 'super-1', username: 'root1', email: 'r1@pv.pk', fullName: 'Root One', role: 'super_admin', status: 'active' },
        { id: 'super-2', username: 'root2', email: 'r2@pv.pk', fullName: 'Root Two', role: 'super_admin', status: 'active' },
      ],
    });

    await assert.rejects(
      () => service.deleteSubAdmin('super-2', { role: 'super_admin', adminId: 'super-1', username: 'root1' }),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any).error === 'CANNOT_DELETE_SUPER_ADMIN',
    );
    await assert.rejects(
      () => service.deleteSubAdmin('super-1', { role: 'super_admin', adminId: 'super-1', username: 'root1' }),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any).error === 'CANNOT_DELETE_SELF',
    );
    assert.strictEqual(state.admins.length, 2);
  });

  it('8. Deleting non-existent sub-admin returns NotFoundException (404)', async () => {
    const { service } = createHarness({ admins: [] });

    await assert.rejects(
      () => service.deleteSubAdmin('missing-id', { role: 'super_admin', adminId: 'super-1', username: 'root1' }),
      NotFoundException,
    );
  });

  it('9. RLS policy denies sub_admin, customer, empty, missing, self, and super_admin targets', () => {
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'super_admin', adminId: 'super-1' }, { id: 'sub-1', role: 'sub_admin' }),
      true,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'super_admin', adminId: 'super-1' }, { id: 'super-2', role: 'super_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'super_admin', adminId: 'super-1' }, { id: 'super-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'super_admin', adminId: '' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'super_admin', adminId: null }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'sub_admin', adminId: 'sub-2' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'sub_admin', adminId: 'sub-1' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: 'customer', adminId: 'super-1' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: '', adminId: 'super-1' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
    assert.strictEqual(
      evaluateAdminUserDeleteRls({ role: null, adminId: 'super-1' }, { id: 'sub-1', role: 'sub_admin' }),
      false,
    );
  });
});

