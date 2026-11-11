import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

describe('AdminUser UPDATE RLS Policy & Trigger Enforcement Tests', () => {
  // Evaluates admin_user_update_super_admin_policy:
  // NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  // AND (
  //   (role = 'sub_admin' AND id <> NULLIF(current_setting('app.current_admin_id', true), ''))
  //   OR (id = NULLIF(current_setting('app.current_admin_id', true), '') AND role = 'super_admin')
  // )
  function evaluateSuperAdminUpdatePolicy(
    session: { role?: string | null; adminId?: string | null },
    oldRow: { id: string; role: string },
    newRow: { id: string; role: string }
  ): boolean {
    const role = session.role ? session.role.trim() : null;
    const adminId = session.adminId ? session.adminId.trim() : null;
    if (role !== 'super_admin' || !adminId) return false;

    const checkRow = (r: { id: string; role: string }) =>
      (r.role === 'sub_admin' && r.id !== adminId) || (r.id === adminId && r.role === 'super_admin');

    return checkRow(oldRow) && checkRow(newRow);
  }

  // Evaluates admin_user_update_sub_admin_self_policy:
  // USING & WITH CHECK:
  // NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
  // AND id = NULLIF(current_setting('app.current_admin_id', true), '')
  // AND role = 'sub_admin'
  function evaluateSubAdminSelfUpdatePolicy(
    session: { role?: string | null; adminId?: string | null },
    oldRow: { id: string; role: string },
    newRow: { id: string; role: string }
  ): boolean {
    const role = session.role ? session.role.trim() : null;
    const adminId = session.adminId ? session.adminId.trim() : null;
    if (role !== 'sub_admin' || !adminId) return false;

    const usingOk = oldRow.id === adminId && oldRow.role === 'sub_admin';
    const withCheckOk = newRow.id === adminId && newRow.role === 'sub_admin';
    return usingOk && withCheckOk;
  }

  // Evaluates guard_admin_user_escalation() trigger logic
  function evaluateEscalationGuardTrigger(
    sessionRole: string | null | undefined,
    oldRow: { role: string; status: string; permissions: Record<string, any> },
    newRow: { role: string; status: string; permissions: Record<string, any> }
  ): { allowed: boolean; reason?: string } {
    const role = sessionRole ? sessionRole.trim() : null;
    if (role === 'super_admin') {
      return { allowed: true };
    }

    if (newRow.role !== oldRow.role) {
      return { allowed: false, reason: 'Privilege escalation rejected: non-super-admin cannot alter role' };
    }

    // Strip avatarUrl and phone from both old and new permissions for comparison
    const cleanOldPerms = { ...oldRow.permissions };
    delete cleanOldPerms.avatarUrl;
    delete cleanOldPerms.phone;

    const cleanNewPerms = { ...newRow.permissions };
    delete cleanNewPerms.avatarUrl;
    delete cleanNewPerms.phone;

    if (JSON.stringify(cleanNewPerms) !== JSON.stringify(cleanOldPerms)) {
      return { allowed: false, reason: 'Privilege escalation rejected: non-super-admin cannot alter permissions' };
    }

    if (newRow.status !== oldRow.status) {
      return { allowed: false, reason: 'Privilege escalation rejected: non-super-admin cannot alter status' };
    }

    return { allowed: true };
  }

  // Composite check for full DB operation (RLS + Trigger)
  function simulateAdminUserUpdate(
    session: { role?: string | null; adminId?: string | null },
    oldRow: { id: string; role: string; status: string; permissions: Record<string, any> },
    newRow: { id: string; role: string; status: string; permissions: Record<string, any> }
  ): { success: boolean; error?: string } {
    const isSuperAdmin = evaluateSuperAdminUpdatePolicy(session, oldRow, newRow);
    const isSubAdminSelf = evaluateSubAdminSelfUpdatePolicy(session, oldRow, newRow);

    if (!isSuperAdmin && !isSubAdminSelf) {
      return { success: false, error: 'new row violates row-level security policy for table "AdminUser"' };
    }

    const triggerResult = evaluateEscalationGuardTrigger(session.role, oldRow, newRow);
    if (!triggerResult.allowed) {
      return { success: false, error: triggerResult.reason };
    }

    return { success: true };
  }

  it('1. Super-admin updates authorized sub-admin profile (Allowed)', () => {
    const session = { role: 'super_admin', adminId: 'sa-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true } };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true, can_book: true } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, true);
  });

  it('2. Super-admin updates own permitted profile fields (Allowed)', () => {
    const session = { role: 'super_admin', adminId: 'sa-1' };
    const oldRow = { id: 'sa-1', role: 'super_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sa-1', role: 'super_admin', status: 'active', permissions: { phone: '03001234567' } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, true);
  });

  it('3. Sub-admin updates own permitted profile fields (fullName, phone, avatarUrl) (Allowed)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true, phone: '03001111111' } };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true, phone: '03002222222', avatarUrl: 'https://cdn.example.com/a.jpg' } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, true);
  });

  it('4. Sub-admin changes own role to super_admin (Denied by RLS & Trigger)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true } };
    const newRow = { id: 'sub-1', role: 'super_admin', status: 'active', permissions: { can_reserve: true } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('5. Sub-admin modifies own permissions (Denied by Trigger)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true } };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true, can_book: true } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
    assert.match(res.error || '', /cannot alter permissions/);
  });

  it('6. Sub-admin adds wildcard permissions (Denied by Trigger)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { can_reserve: true } };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: { '*': true } };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
    assert.match(res.error || '', /cannot alter permissions/);
  });

  it('7. Sub-admin updates another admin (Denied by RLS)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-2', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-2', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
    assert.match(res.error || '', /violates row-level security/);
  });

  it('8. Sub-admin changes protected account status (Denied by Trigger)', () => {
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'suspended', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
    assert.match(res.error || '', /cannot alter status/);
  });

  it('9. Customer updates AdminUser (Denied by RLS)', () => {
    const session = { role: 'customer', adminId: null };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('10. Empty current role (Denied by RLS)', () => {
    const session = { role: '', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('11. Missing current role (Denied by RLS)', () => {
    const session = { role: null, adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('12. Missing admin ID (Denied by RLS)', () => {
    const session = { role: 'sub_admin', adminId: null };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('13. Invalid session context (Denied by RLS)', () => {
    const session = { role: 'anonymous', adminId: 'sub-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('14. Super-admin cannot update another super-admin account (Denied by RLS)', () => {
    const session = { role: 'super_admin', adminId: 'sa-1' };
    const oldRow = { id: 'sa-2', role: 'super_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sa-2', role: 'super_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('15. Super-admin cannot promote sub-admin to super_admin via UPDATE (Denied by RLS)', () => {
    const session = { role: 'super_admin', adminId: 'sa-1' };
    const oldRow = { id: 'sub-1', role: 'sub_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sub-1', role: 'super_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });

  it('16. Super-admin cannot demote self to sub_admin via UPDATE (Denied by RLS)', () => {
    const session = { role: 'super_admin', adminId: 'sa-1' };
    const oldRow = { id: 'sa-1', role: 'super_admin', status: 'active', permissions: {} };
    const newRow = { id: 'sa-1', role: 'sub_admin', status: 'active', permissions: {} };
    const res = simulateAdminUserUpdate(session, oldRow, newRow);
    assert.strictEqual(res.success, false);
  });
});

describe('AdminService Application Layer Integration Tests', () => {
  function createTestAdminService(userRecord: any) {
    let currentUser = { ...userRecord };
    const mockPrisma = {
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        const tx = {
          adminUser: {
            findUnique: async ({ where }: any) => {
              if (where.id === currentUser.id) return currentUser;
              if (where.email === currentUser.email) return currentUser;
              if (where.username === currentUser.username) return currentUser;
              return null;
            },
            update: async ({ where, data }: any) => {
              // Simulate RLS & Trigger evaluation
              const newRow = {
                ...currentUser,
                ...data,
                permissions: data.permissions !== undefined ? data.permissions : currentUser.permissions,
              };

              const role = session?.role?.trim();
              const isSuper = role === 'super_admin';
              const isSubSelf = role === 'sub_admin' && session.adminId === where.id;

              if (!isSuper && !isSubSelf) {
                const err = new Error('new row violates row-level security policy for table "AdminUser"');
                (err as any).code = '42501';
                throw err;
              }

              // Trigger check
              if (!isSuper) {
                if (newRow.role !== currentUser.role) {
                  const err = new Error('Privilege escalation rejected: non-super-admin cannot alter role');
                  (err as any).code = '42501';
                  throw err;
                }
                const oldPerms = { ...currentUser.permissions };
                delete oldPerms.avatarUrl;
                delete oldPerms.phone;
                const newPerms = { ...newRow.permissions };
                delete newPerms.avatarUrl;
                delete newPerms.phone;
                if (JSON.stringify(newPerms) !== JSON.stringify(oldPerms)) {
                  const err = new Error('Privilege escalation rejected: non-super-admin cannot alter permissions');
                  (err as any).code = '42501';
                  throw err;
                }
                if (newRow.status !== currentUser.status) {
                  const err = new Error('Privilege escalation rejected: non-super-admin cannot alter status');
                  (err as any).code = '42501';
                  throw err;
                }
              }

              currentUser = newRow;
              return currentUser;
            },
          },
        };
        return callback(tx);
      },
    };

    const mockRealtime = { broadcast: async () => {} };
    // Import dynamically or construct
    const { AdminService } = require('../src/admin/admin.service');
    const service = new AdminService(mockPrisma as any, mockRealtime as any);
    return { service, getCurrentUser: () => currentUser };
  }

  it('14. Sub-admin legitimately updates profile via AdminService.updateProfile (fullName, phone, avatarUrl)', async () => {
    const initialUser = {
      id: 'sub-1',
      username: 'sub1',
      email: 'sub1@pv.pk',
      fullName: 'Sub Admin One',
      role: 'sub_admin',
      status: 'active',
      permissions: { can_reserve: true },
      assignments: [{ blockId: 'block-a' }],
    };

    const { service, getCurrentUser } = createTestAdminService(initialUser);
    const session = { role: 'sub_admin', adminId: 'sub-1' };
    const res = await service.updateProfile(
      {
        fullName: 'Sub Admin One Updated',
        phone: '03001234567',
        avatarUrl: 'https://images.primeview.pk/avatars/sub1.jpg',
      },
      session
    );

    assert.strictEqual(res.ok, true);
    assert.strictEqual(getCurrentUser().fullName, 'Sub Admin One Updated');
    assert.strictEqual(getCurrentUser().permissions.phone, '03001234567');
    assert.strictEqual(getCurrentUser().permissions.can_reserve, true);
  });

  it('15. Sub-admin cannot update other admins via AdminService.updateSubAdmin (ForbiddenException)', async () => {
    const initialUser = {
      id: 'sub-1',
      username: 'sub1',
      email: 'sub1@pv.pk',
      fullName: 'Sub Admin One',
      role: 'sub_admin',
      status: 'active',
      permissions: {},
      assignments: [],
    };

    const { service } = createTestAdminService(initialUser);
    const session = { role: 'sub_admin', adminId: 'sub-1' };

    await assert.rejects(
      async () => {
        await service.updateSubAdmin('sub-2', { fullName: 'Hacked' }, session);
      },
      (err: any) => {
        return err.status === 403 && err.response?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY';
      }
    );
  });
});
