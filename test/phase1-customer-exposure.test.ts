import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionScopeGuard } from '../src/auth/guards/permission-scope.guard';
import { CustomersService } from '../src/customers/customers.service';

describe('Phase 1: Customer Data Exposure Remediation Tests', () => {
  function createGuardWithPermission(requiredPermission?: string, isPublic?: boolean) {
    const reflector = {
      getAllAndOverride: (key: string) => {
        if (key === 'permission') return requiredPermission;
        if (key === 'isPublic') return isPublic;
        return undefined;
      },
    } as unknown as Reflector;

    return new PermissionScopeGuard(reflector);
  }

  function createMockContext(user: any): ExecutionContext {
    const req = {
      user,
      params: {},
      query: {},
    };

    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({}),
        getNext: () => ({}),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
  }

  describe('1. PermissionScopeGuard Protection on Administrative Routes', () => {
    it('1. Rejects member (role: customer) on endpoint even if no explicit permission is required', () => {
      const guard = createGuardWithPermission(undefined);
      const memberSession = {
        sub: 'cust-100',
        customerId: 'cust-100',
        role: 'customer',
      };
      const context = createMockContext(memberSession);

      assert.throws(
        () => guard.canActivate(context),
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          assert.strictEqual(err.getResponse().reason, 'PERMISSION_DENIED');
          return true;
        }
      );
    });

    it('2. Rejects member (role: customer) on endpoint with can_view_customers permission requirement', () => {
      const guard = createGuardWithPermission('can_view_customers');
      const memberSession = {
        sub: 'cust-100',
        customerId: 'cust-100',
        role: 'customer',
      };
      const context = createMockContext(memberSession);

      assert.throws(
        () => guard.canActivate(context),
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          assert.strictEqual(err.getResponse().reason, 'PERMISSION_DENIED');
          return true;
        }
      );
    });

    it('3. Rejects unauthenticated request (no session)', () => {
      const guard = createGuardWithPermission('can_view_customers');
      const context = createMockContext(null);
      assert.strictEqual(guard.canActivate(context), false);
    });

    it('4. Allows Super Admin on can_view_customers endpoint unconditionally', () => {
      const guard = createGuardWithPermission('can_view_customers');
      const superAdminSession = {
        sub: 'admin-1',
        role: 'super_admin',
        username: 'superadmin',
      };
      const context = createMockContext(superAdminSession);
      assert.strictEqual(guard.canActivate(context), true);
    });

    it('5. Allows Sub-admin with required permissions (can_create_customer and can_view_customers)', () => {
      const guard = createGuardWithPermission('can_view_customers');
      const subAdminSession = {
        sub: 'subadmin-1',
        role: 'sub_admin',
        permissions: {
          can_create_customer: true,
          can_view_customers: true,
        },
        assignedBlocks: ['block-a'],
      };
      const context = createMockContext(subAdminSession);
      assert.strictEqual(guard.canActivate(context), true);
    });

    it('6. Rejects Sub-admin lacking can_view_customers permission', () => {
      const guard = createGuardWithPermission('can_view_customers');
      const subAdminSession = {
        sub: 'subadmin-2',
        role: 'sub_admin',
        permissions: {
          can_book: true,
          can_reserve: true,
        },
        assignedBlocks: ['block-a'],
      };
      const context = createMockContext(subAdminSession);
      assert.throws(
        () => guard.canActivate(context),
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          assert.strictEqual(err.getResponse().reason, 'PERMISSION_DENIED');
          return true;
        }
      );
    });
  });

  describe('2. CustomersService.matchCustomer Service-Level Defense-in-Depth', () => {
    const mockPrisma = {
      withScopedSession: async (session: any, cb: (tx: any) => Promise<any>) => {
        const mockTx = {
          customer: {
            findFirst: async ({ where }: any) => {
              if (where?.bookings?.some?.plot?.blockId?.in) {
                const allowedBlocks: string[] = where.bookings.some.plot.blockId.in;
                if (!allowedBlocks.includes('block-a')) {
                  return null;
                }
              }
              return {
                id: 'cust-123',
                fullName: 'Test Customer',
                membershipNo: 'PV-001',
                cnic: '35202-1234567-1',
                phone: '03001234567',
                email: 'test@example.com',
                city: 'Lahore',
                registrationStatus: 'registered',
              };
            },
            findMany: async () => [],
          },
        };
        return cb(mockTx);
      },
    } as any;

    const customersService = new CustomersService(
      mockPrisma,
      null as any
    );

    it('7. Rejects member session in CustomersService.matchCustomer even if guard was bypassed', async () => {
      const memberSession = {
        sub: 'cust-100',
        customerId: 'cust-100',
        role: 'customer',
      };

      await assert.rejects(
        async () => {
          await customersService.matchCustomer(memberSession, { cnic: '3520212345671' });
        },
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
          assert.strictEqual(err.getResponse().message, 'Members cannot access administrative customer matching.');
          return true;
        }
      );
    });

    it('8. Rejects missing session in CustomersService.matchCustomer', async () => {
      await assert.rejects(
        async () => {
          await customersService.matchCustomer(null, { cnic: '3520212345671' });
        },
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          return true;
        }
      );
    });

    it('9. Allows Super Admin to search and receive matching customer', async () => {
      const superAdminSession = {
        sub: 'admin-1',
        role: 'super_admin',
      };

      const result = await customersService.matchCustomer(superAdminSession, { cnic: '3520212345671' });
      assert.strictEqual(result.cnicMatch?.id, 'cust-123');
      assert.strictEqual(result.cnicMatch?.fullName, 'Test Customer');
    });

    it('10. Allows Sub-admin to search society-wide, finding customer even when assigned to another block', async () => {
      const subAdminSession = {
        sub: 'subadmin-1',
        role: 'sub_admin',
        assignedBlocks: ['block-z'], // Admin is assigned block-z, customer is in block-a
      };

      const result = await customersService.matchCustomer(subAdminSession, { cnic: '3520212345671' });
      assert.strictEqual(result.cnicMatch?.id, 'cust-123');
      assert.strictEqual(result.cnicMatch?.fullName, 'Test Customer');
    });

    it('11. Allows Sub-admin to discover customer with no active bookings or zero assigned blocks', async () => {
      const subAdminSession = {
        sub: 'subadmin-1',
        role: 'sub_admin',
        assignedBlocks: [],
      };

      const result = await customersService.matchCustomer(subAdminSession, { cnic: '3520212345671' });
      assert.strictEqual(result.cnicMatch?.id, 'cust-123');
    });

    it('12. Rejects member session in CustomersService.searchForPicker with 403', async () => {
      const memberSession = {
        sub: 'cust-100',
        customerId: 'cust-100',
        role: 'customer',
      };

      await assert.rejects(
        async () => {
          await customersService.searchForPicker(memberSession, 'Test');
        },
        (err: any) => {
          assert.strictEqual(err instanceof ForbiddenException, true);
          assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
          assert.strictEqual(err.getResponse().message, 'Members cannot access administrative customer search.');
          return true;
        }
      );
    });
  });
});
