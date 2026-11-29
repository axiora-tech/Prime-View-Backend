import { ExecutionContext, ForbiddenException, BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionScopeGuard } from '../src/auth/guards/permission-scope.guard';
import { InquiriesController } from '../src/inquiries/inquiries.controller';
import { SalesController } from '../src/sales/sales.controller';
import { AdminService } from '../src/admin/admin.service';

console.log('================================================================');
console.log('  PRIME VIEW CRM — RAPID SECURITY AUDIT & VERIFICATION SUITE');
console.log('================================================================\n');

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    passCount++;
    console.log(`[PASS] ${testName}`);
  } else {
    failCount++;
    console.error(`[FAIL] ${testName} - ${detail || 'Assertion failed'}`);
  }
}

async function runTests() {
  const reflector = new Reflector();
  const guard = new PermissionScopeGuard(reflector);

  function createMockContext(user: any, handler: Function, classRef: any, query = {}, params = {}) {
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          query,
          params,
        }),
      }),
      getHandler: () => handler,
      getClass: () => classRef,
    } as unknown as ExecutionContext;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 1: Member cannot access administrative routes under PermissionScopeGuard
  // ───────────────────────────────────────────────────────────────────────────
  try {
    const memberSession = { role: 'customer', customerId: 'cust-123' };
    const ctx = createMockContext(memberSession, SalesController.prototype.getSalesHistory, SalesController);
    guard.canActivate(ctx);
    assert(false, 'TEST 1: Member should be blocked from administrative routes');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.reason === 'PERMISSION_DENIED',
      'TEST 1: Member is blocked from administrative routes under PermissionScopeGuard',
      err.message
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 2: Sub-Admin cannot access sales history without can_view_sales_history
  // ───────────────────────────────────────────────────────────────────────────
  try {
    const subAdminNoSales = {
      role: 'sub_admin',
      adminId: 'sub-1',
      permissions: { can_view_master_plan: true },
    };
    const ctx = createMockContext(subAdminNoSales, SalesController.prototype.getSalesHistory, SalesController);
    guard.canActivate(ctx);
    assert(false, 'TEST 2: Sub-admin without sales permission should be blocked');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.reason === 'PERMISSION_DENIED',
      'TEST 2: Sub-admin without sales permission is blocked by PermissionScopeGuard',
      err.message
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 3: Sub-Admin with required permissions CAN access sales history
  // ───────────────────────────────────────────────────────────────────────────
  try {
    const subAdminWithSales = {
      role: 'sub_admin',
      adminId: 'sub-1',
      permissions: {
        can_view_sales_reports: true,
        can_view_sales_history: true,
      },
    };
    const ctx = createMockContext(subAdminWithSales, SalesController.prototype.getSalesHistory, SalesController);
    const result = guard.canActivate(ctx);
    assert(result === true, 'TEST 3: Sub-admin with sales permissions passes PermissionScopeGuard');
  } catch (err: any) {
    assert(false, 'TEST 3: Sub-admin with sales permissions should pass', err.message);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 4: SalesController class and methods have guards and permission metadata
  // ───────────────────────────────────────────────────────────────────────────
  const salesGuards = Reflect.getMetadata('__guards__', SalesController);
  assert(
    Array.isArray(salesGuards) && salesGuards.length === 2,
    'TEST 4a: SalesController has JwtAuthGuard and PermissionScopeGuard applied'
  );

  const historyPerm = Reflect.getMetadata('permission', SalesController.prototype.getSalesHistory);
  assert(historyPerm === 'can_view_sales_history', 'TEST 4b: getSalesHistory requires can_view_sales_history');

  const kpisPerm = Reflect.getMetadata('permission', SalesController.prototype.getSalesKpis);
  assert(kpisPerm === 'can_view_sales_history', 'TEST 4c: getSalesKpis requires can_view_sales_history');

  const reportsPerm = Reflect.getMetadata('permission', SalesController.prototype.getSalesReports);
  assert(reportsPerm === 'can_view_sales_reports', 'TEST 4d: getSalesReports requires can_view_sales_reports');

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 5: InquiriesController has rate-limiting decorators and input validation
  // ───────────────────────────────────────────────────────────────────────────
  const isAddressOnly = Reflect.getMetadata('ADDRESS_ONLY_THROTTLE', InquiriesController.prototype.submitInquiry);
  assert(isAddressOnly === true, 'TEST 5a: Inquiries submitInquiry has AddressOnlyThrottle');

  const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', InquiriesController.prototype.submitInquiry);
  const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', InquiriesController.prototype.submitInquiry);
  assert(
    limit === 5 && ttl === 60000,
    'TEST 5b: Inquiries submitInquiry is rate-limited to 5 requests per 60000ms (1 minute)',
    `limit=${limit}, ttl=${ttl}`
  );

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 6: Sub-Admin Privilege Escalation Prevention in AdminService
  // ───────────────────────────────────────────────────────────────────────────
  const mockPrisma: any = {
    withScopedSession: async (session: any, fn: any) => fn(mockPrisma),
    adminUser: {
      findFirst: async () => null,
      findUnique: async ({ where }: any) => {
        if (where.id === 'super-1') return { id: 'super-1', role: 'super_admin' };
        if (where.id === 'sub-target') return { id: 'sub-target', role: 'sub_admin', assignments: [] };
        return null;
      },
    },
    block: { findMany: async () => [] },
  };
  const mockRealtime: any = { broadcast: async () => {} };
  const adminService = new AdminService(mockPrisma, mockRealtime);

  const subAdminSession = { role: 'sub_admin', adminId: 'sub-1', username: 'staff1' };

  // Sub-admin trying to call createSubAdmin
  try {
    await adminService.createSubAdmin({} as any, subAdminSession);
    assert(false, 'TEST 6a: Sub-admin should not be able to create sub-admins');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY',
      'TEST 6a: Sub-admin cannot create sub-admins (FORBIDDEN_SUPER_ADMIN_ONLY)'
    );
  }

  // Sub-admin trying to call updateSubAdmin
  try {
    await adminService.updateSubAdmin('sub-target', {} as any, subAdminSession);
    assert(false, 'TEST 6b: Sub-admin should not be able to update sub-admins');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY',
      'TEST 6b: Sub-admin cannot update sub-admins (FORBIDDEN_SUPER_ADMIN_ONLY)'
    );
  }

  // Sub-admin trying to call deleteSubAdmin
  try {
    await adminService.deleteSubAdmin('sub-target', subAdminSession);
    assert(false, 'TEST 6c: Sub-admin should not be able to delete sub-admins');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY',
      'TEST 6c: Sub-admin cannot delete sub-admins (FORBIDDEN_SUPER_ADMIN_ONLY)'
    );
  }

  // Sub-admin trying to call resetAdminPassword
  try {
    await adminService.resetAdminPassword('sub-target', {} as any, subAdminSession);
    assert(false, 'TEST 6d: Sub-admin should not be able to reset admin passwords');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY',
      'TEST 6d: Sub-admin cannot reset admin passwords (FORBIDDEN_SUPER_ADMIN_ONLY)'
    );
  }

  // Sub-admin trying to inspect audit logs
  try {
    await adminService.getAuditLogs(subAdminSession);
    assert(false, 'TEST 6e: Sub-admin should not be able to view audit logs');
  } catch (err: any) {
    assert(
      err instanceof ForbiddenException && err.getResponse()?.error === 'FORBIDDEN_SUPER_ADMIN_ONLY',
      'TEST 6e: Sub-admin cannot view audit logs (FORBIDDEN_SUPER_ADMIN_ONLY)'
    );
  }

  // Super Admin trying to modify or delete another super admin account
  const superAdminSession = { role: 'super_admin', adminId: 'super-actual', username: 'master' };
  try {
    await adminService.updateSubAdmin('super-1', {} as any, superAdminSession);
    assert(false, 'TEST 6f: Super admin cannot modify another super admin via sub-admin endpoints');
  } catch (err: any) {
    assert(
      err instanceof BadRequestException && err.getResponse()?.error === 'CANNOT_MODIFY_SUPER_ADMIN',
      'TEST 6f: Protection blocks modifying super admin via sub-admin endpoints (CANNOT_MODIFY_SUPER_ADMIN)'
    );
  }

  console.log('\n================================================================');
  console.log(`  TEST RESULTS: ${passCount} PASSED, ${failCount} FAILED`);
  console.log('================================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
