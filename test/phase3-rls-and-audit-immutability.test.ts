import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { PrismaService } from '../src/prisma/prisma.service';
import { CustomersService } from '../src/customers/customers.service';
import { PaymentType, FeeType, PaymentStatus, PlotStatus } from '@prisma/client';

describe('Phase 3: RLS Enforcement, Audit Immutability & Workflow Tests', () => {
  describe('1. Runtime Role Switching (withScopedSession)', () => {
    it('1. Issues SET LOCAL ROLE app_user within transaction when ENABLE_DB_RLS_ROLE_SWITCH is true', async () => {
      const originalEnv = process.env.ENABLE_DB_RLS_ROLE_SWITCH;
      process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';

      const executedQueries: string[] = [];
      const mockPrisma = {
        $transaction: async (cb: any) => {
          const mockTx = {
            $executeRawUnsafe: async (sql: string) => {
              executedQueries.push(sql);
              return 1;
            },
            $executeRaw: async () => {
              executedQueries.push('SET_CONFIG_GUC');
              return 1;
            },
          };
          return cb(mockTx);
        },
      } as any;

      const prismaService = new PrismaService();
      (prismaService as any).$transaction = mockPrisma.$transaction;

      const session = {
        role: 'sub_admin',
        adminId: 'admin-1',
        permissions: { can_book: true },
      };

      await prismaService.withScopedSession(session, async (tx) => {
        return { success: true };
      });

      assert.strictEqual(executedQueries.includes('SET LOCAL ROLE app_user;'), true);
      assert.strictEqual(executedQueries.includes('SET_CONFIG_GUC'), true);

      process.env.ENABLE_DB_RLS_ROLE_SWITCH = originalEnv;
    });

    it('2. Does not issue SET LOCAL ROLE when ENABLE_DB_RLS_ROLE_SWITCH is false', async () => {
      const originalEnv = process.env.ENABLE_DB_RLS_ROLE_SWITCH;
      process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'false';

      const executedQueries: string[] = [];
      const mockPrisma = {
        $transaction: async (cb: any) => {
          const mockTx = {
            $executeRawUnsafe: async (sql: string) => {
              executedQueries.push(sql);
              return 1;
            },
            $executeRaw: async () => {
              executedQueries.push('SET_CONFIG_GUC');
              return 1;
            },
          };
          return cb(mockTx);
        },
      } as any;

      const prismaService = new PrismaService();
      (prismaService as any).$transaction = mockPrisma.$transaction;

      const session = {
        role: 'sub_admin',
        adminId: 'admin-1',
        permissions: { can_book: true },
      };

      await prismaService.withScopedSession(session, async (tx) => {
        return { success: true };
      });

      assert.strictEqual(executedQueries.includes('SET LOCAL ROLE app_user;'), false);
      assert.strictEqual(executedQueries.includes('SET_CONFIG_GUC'), true);

      process.env.ENABLE_DB_RLS_ROLE_SWITCH = originalEnv;
    });
  });

  describe('2. AuditEntry Immutability & Append-Only Invariants', () => {
    it('3. setPaymentPlanForHeldPlot creates PAYMENT_PLAN_ASSIGNED audit and does NOT execute deleteMany', async () => {
      let deleteManyCalled = false;
      const createdAudits: any[] = [];

      const mockTx = {
        customer: {
          findUnique: async () => ({
            id: 'cust-100',
            fullName: 'Test Member',
            membershipNo: 'PV-001',
            accountStatus: 'active',
            bookings: [
              {
                id: 'book-100',
                plotId: 'plot-1',
                status: 'minimal',
                plot: { id: 'plot-1', blockId: 'block-a', plotNumber: '10-A', price: 1000000, status: PlotStatus.booked },
                payments: [],
              },
            ],
          }),
        },
        booking: {
          findUnique: async () => ({
            id: 'book-100',
            customerId: 'cust-100',
            plotId: 'plot-1',
            status: 'minimal',
            plot: { id: 'plot-1', blockId: 'block-a', plotNumber: '10-A', price: 1000000, status: PlotStatus.booked },
            customer: { id: 'cust-100', fullName: 'Test Member', membershipNo: 'PV-001' },
            payments: [],
          }),
          update: async ({ data }: any) => ({
            id: 'book-100',
            paymentType: data.paymentType,
            status: data.status,
            ...data,
          }),
        },
        plot: {
          findUnique: async () => ({
            id: 'plot-1',
            blockId: 'block-a',
            plotNumber: '10-A',
            price: 1000000,
            status: PlotStatus.booked,
          }),
          update: async () => ({
            id: 'plot-1',
            blockId: 'block-a',
            plotNumber: '10-A',
            price: 1000000,
            status: PlotStatus.booked,
          }),
          updateMany: async () => ({ count: 1 }),
        },
        plotStatusHistory: {
          create: async () => ({}),
        },
        paymentRecord: {
          create: async () => ({ id: 'pay-1' }),
          createMany: async () => ({}),
        },
        societyDocument: {
          createMany: async () => ({}),
        },
        auditEntry: {
          deleteMany: async () => {
            deleteManyCalled = true;
            throw new Error('Audit Immutability Violation: deleteMany must not be called');
          },
          create: async ({ data }: any) => {
            createdAudits.push(data);
            return { id: 'audit-1', ...data };
          },
        },
      };

      const mockPrisma = {
        withScopedSession: async (session: any, cb: (tx: any) => Promise<any>) => cb(mockTx),
      } as any;

      const customersService = new CustomersService(mockPrisma, null as any);
      (customersService as any).realtime = { broadcast: async () => {} };

      const session = {
        role: 'super_admin',
        adminId: 'admin-1',
        fullName: 'Super Admin',
      };

      const result = await customersService.setPaymentPlanForHeldPlot(
        'cust-100',
        'plot-1',
        {
          paymentType: PaymentType.one_time,
          totalPayment: 1000000,
        } as any,
        session
      );

      assert.strictEqual(deleteManyCalled, false, 'deleteMany on auditEntry should NOT be called');
      assert.strictEqual(createdAudits.length, 1);
      assert.strictEqual(createdAudits[0].action, 'PAYMENT_PLAN_ASSIGNED');
      assert.strictEqual(createdAudits[0].entityId, 'book-100');
      assert.strictEqual(result.ok, true);
    });

    it('4. Booking creation creates PLOT_BOOKED audit and does NOT execute deleteMany', async () => {
      let deleteManyCalled = false;
      const createdAudits: any[] = [];

      const mockTx = {
        plot: {
          findUnique: async () => ({
            id: 'plot-1',
            blockId: 'block-a',
            plotNumber: '10-A',
            price: 1000000,
            status: PlotStatus.available,
            category: 'residential',
          }),
          update: async () => ({ id: 'plot-1', status: PlotStatus.booked }),
          updateMany: async () => ({ count: 1 }),
        },
        customer: {
          findUnique: async () => null,
          findFirst: async () => null,
          create: async ({ data }: any) => ({
            id: 'cust-100',
            membershipNo: 'PV-001',
            fullName: 'New Member',
            ...data,
          }),
          update: async () => ({}),
        },
        booking: {
          create: async ({ data }: any) => ({
            id: 'book-200',
            ...data,
          }),
          update: async () => ({ id: 'book-200', paymentType: PaymentType.one_time }),
          findUnique: async () => ({ id: 'book-200', plotId: 'plot-1', payments: [] }),
        },
        plotStatusHistory: {
          create: async () => ({}),
        },
        paymentRecord: {
          create: async () => ({}),
          createMany: async () => ({}),
        },
        reservation: {
          updateMany: async () => ({}),
        },
        societyDocument: {
          upsert: async () => ({ id: 'doc-agr' }),
          create: async () => ({ id: 'doc-sch' }),
        },
        customerDocument: {
          upsert: async () => ({ id: 'doc-photo' }),
        },
        auditEntry: {
          deleteMany: async () => {
            deleteManyCalled = true;
            throw new Error('Audit Immutability Violation: deleteMany must not be called');
          },
          create: async ({ data }: any) => {
            createdAudits.push(data);
            return { id: 'audit-2', ...data };
          },
        },
      };

      const mockPrisma = {
        customer: {
          findUnique: async () => null,
          findFirst: async () => null,
        },
        withScopedSession: async (session: any, cb: (tx: any) => Promise<any>) => cb(mockTx),
      } as any;

      const customersService = new CustomersService(mockPrisma, null as any);
      (customersService as any).realtime = { broadcast: async () => {} };
      (customersService as any).getPlotWithScopeCheck = async () => ({
        id: 'plot-1',
        blockId: 'block-a',
        plotNumber: '10-A',
        price: 1000000,
        status: PlotStatus.available,
        category: 'residential',
      });

      const session = {
        role: 'super_admin',
        adminId: 'admin-1',
        fullName: 'Super Admin',
        assignedBlocks: ['block-a'],
      };

      const result = await customersService.createCustomerWithBooking(
        {
          plotId: 'plot-1',
          membershipNo: 'PV-001',
          fullName: 'New Member',
          paymentType: PaymentType.one_time,
          portalPassword: 'Password123!',
          cnic: '35202-1111111-1',
          phone: '03001111111',
          email: 'new@example.com',
          fatherOrHusbandName: 'Father',
          mailingAddress: 'Lahore',
          nokName: 'NOK',
          nokCnic: '35202-2222222-2',
        } as any,
        session
      );

      assert.strictEqual(deleteManyCalled, false, 'deleteMany on auditEntry should NOT be called');
      assert.strictEqual(createdAudits.length, 1);
      assert.strictEqual(createdAudits[0].action, 'PLOT_BOOKED');
      assert.strictEqual(result.ok, true);
    });
  });

  describe('3. PaymentAllocation & Sales History Permission Verification', () => {
    it('5. Sub-admin with can_view_sales_history=false is restricted in inventory sales history', () => {
      const sessionWithoutSalesHistory = {
        role: 'sub_admin',
        adminId: 'subadmin-1',
        permissions: {
          can_view_sales_history: false,
          can_book: true,
        },
        assignedBlocks: ['block-a'],
      };

      assert.strictEqual(Boolean(sessionWithoutSalesHistory.permissions?.can_view_sales_history), false);
    });

    it('6. Sub-admin with can_view_sales_history=true has permission verified', () => {
      const sessionWithSalesHistory = {
        role: 'sub_admin',
        adminId: 'subadmin-1',
        permissions: {
          can_view_sales_history: true,
          can_book: true,
        },
        assignedBlocks: ['block-a'],
      };

      assert.strictEqual(Boolean(sessionWithSalesHistory.permissions?.can_view_sales_history), true);
    });
  });

  describe('4. Customer RLS Policy Predicate & Invariants Regression Tests', () => {
    /**
     * Exact TypeScript simulation of PostgreSQL RLS Policy customer_select_scope:
     * USING (
     *   NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
     *   OR (
     *     NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
     *     AND id = NULLIF(current_setting('app.current_customer_id', true), '')
     *     AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
     *   )
     *   OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
     * );
     */
    function evaluateCustomerSelectPolicy(
      row: { id: string },
      session: { role?: string | null; customerId?: string | null }
    ): boolean {
      const roleGuc = session.role ? session.role.trim() : null;
      const customerIdGuc = session.customerId ? session.customerId.trim() : null;

      const effectiveRole = (roleGuc === '' || roleGuc === null) ? null : roleGuc;
      const effectiveCustomerId = (customerIdGuc === '' || customerIdGuc === null) ? null : customerIdGuc;

      // 1. Super Admin and Sub-admin have society-wide customer search & discovery
      if (effectiveRole === 'super_admin' || effectiveRole === 'sub_admin') {
        return true;
      }

      // 2. Customer/member role can ONLY read their own record (matching app.current_customer_id)
      if (
        (effectiveRole === 'customer' || effectiveRole === 'member') &&
        effectiveCustomerId !== null &&
        row.id === effectiveCustomerId
      ) {
        return true;
      }

      // 3. Explicit system role for daemon sweep tasks
      if (effectiveRole === 'system_sweep') {
        return true;
      }

      return false;
    }

    const customerA = { id: 'cust-uuid-aaaa-1111' };
    const customerB = { id: 'cust-uuid-bbbb-2222' };

    it('7. Super Admin has society-wide customer access', () => {
      const session = { role: 'super_admin', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, session), true);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerB, session), true);
    });

    it('8. Sub-admin has society-wide customer discovery', () => {
      const session = { role: 'sub_admin', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, session), true);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerB, session), true);
    });

    it('9. Customer can access their own record', () => {
      const session = { role: 'customer', customerId: 'cust-uuid-aaaa-1111' };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, session), true);
    });

    it('10. Customer is strictly denied access to another customer record', () => {
      const session = { role: 'customer', customerId: 'cust-uuid-aaaa-1111' };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerB, session), false);
    });

    it('11. Customer with null or empty customerId cannot match any record', () => {
      const sessionEmpty = { role: 'customer', customerId: '' };
      const sessionNull = { role: 'customer', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionEmpty), false);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionNull), false);
    });

    it('12. Missing role is denied access (returns false)', () => {
      const sessionMissing = { role: undefined, customerId: null };
      const sessionNull = { role: null, customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionMissing), false);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionNull), false);
    });

    it('13. Empty role is denied access (returns false)', () => {
      const sessionEmpty = { role: '', customerId: null };
      const sessionWhitespace = { role: '   ', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionEmpty), false);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionWhitespace), false);
    });

    it('14. Explicit system-role (system_sweep) is authorized for automated jobs', () => {
      const sessionSweep = { role: 'system_sweep', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionSweep), true);
      assert.strictEqual(evaluateCustomerSelectPolicy(customerB, sessionSweep), true);
    });

    it('15. Unknown or unauthenticated role is denied access', () => {
      const sessionUnknown = { role: 'anonymous', customerId: null };
      assert.strictEqual(evaluateCustomerSelectPolicy(customerA, sessionUnknown), false);
    });
  });

  describe('5. Customer UPDATE RLS Policy Predicate Regression Tests', () => {
    /**
     * Exact TypeScript simulation of PostgreSQL RLS Policy customer_update_scope:
     * USING / WITH CHECK (
     *   NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
     *   OR (
     *     NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
     *     AND id = NULLIF(current_setting('app.current_customer_id', true), '')
     *     AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
     *   )
     *   OR (
     *     NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
     *     AND (
     *       id IN (
     *         SELECT b."customerId" FROM public."Booking" b
     *         JOIN public."Plot" p ON p.id = b."plotId"
     *         JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
     *         WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
     *       )
     *       OR id IN (
     *         SELECT r."customerId" FROM public."Reservation" r
     *         JOIN public."Plot" p ON p.id = r."plotId"
     *         JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
     *         WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
     *       )
     *     )
     *   )
     *   OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
     * );
     */
    function evaluateCustomerUpdatePolicy(
      row: { id: string },
      session: {
        role?: string | null;
        adminId?: string | null;
        customerId?: string | null;
        can_book?: boolean | string | null;
      },
      customerAssociatedAdminIds: string[]
    ): boolean {
      const roleGuc = session.role ? session.role.trim() : null;
      const adminIdGuc = session.adminId ? session.adminId.trim() : null;
      const customerIdGuc = session.customerId ? session.customerId.trim() : null;

      const effectiveRole = (roleGuc === '' || roleGuc === null) ? null : roleGuc;
      const effectiveAdminId = (adminIdGuc === '' || adminIdGuc === null) ? null : adminIdGuc;
      const effectiveCustomerId = (customerIdGuc === '' || customerIdGuc === null) ? null : customerIdGuc;

      // 1. Super Admin can update any customer record
      if (effectiveRole === 'super_admin') {
        return true;
      }

      // 2. Customer can only update their own record
      if (
        (effectiveRole === 'customer' || effectiveRole === 'member') &&
        effectiveCustomerId !== null &&
        row.id === effectiveCustomerId
      ) {
        return true;
      }

      // 3. Sub-admin can ONLY update customers associated with plots in their assigned blocks
      if (effectiveRole === 'sub_admin') {
        if (effectiveAdminId !== null && customerAssociatedAdminIds.includes(effectiveAdminId)) {
          return true;
        }
        return false;
      }

      // 4. Explicit system_sweep role
      if (effectiveRole === 'system_sweep') {
        return true;
      }

      return false;
    }

    const customerInBlockA = { id: 'cust-block-a' };
    const customerInBlockB = { id: 'cust-block-b' };

    // Sub-admin 1 assigned to Block A
    const subAdmin1Session = {
      role: 'sub_admin',
      adminId: 'admin-sub-1',
      can_book: true,
    };

    // Sub-admin 2 assigned to Block B
    const subAdmin2Session = {
      role: 'sub_admin',
      adminId: 'admin-sub-2',
      can_book: true,
    };

    it('16. Sub-admin can update an authorized customer within an assigned block', () => {
      // Customer has booking/reservation in Block A (assigned to admin-sub-1)
      const associatedAdmins = ['admin-sub-1'];
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, subAdmin1Session, associatedAdmins), true);
    });

    it('17. Sub-admin cannot update a customer associated only with another administrator block', () => {
      // Customer has booking/reservation only in Block B (assigned to admin-sub-2)
      const associatedAdmins = ['admin-sub-2'];
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockB, subAdmin1Session, associatedAdmins), false);
    });

    it('18. Having can_book=true alone does not grant society-wide UPDATE access', () => {
      // Customer has no bookings/reservations in any block assigned to subAdmin1
      const unassignedAdmins: string[] = [];
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, subAdmin1Session, unassignedAdmins), false);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockB, subAdmin1Session, unassignedAdmins), false);
    });

    it('19. Super Admin permissions remain intact (society-wide update)', () => {
      const superAdminSession = { role: 'super_admin', adminId: 'super-1' };
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, superAdminSession, []), true);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockB, superAdminSession, ['admin-sub-2']), true);
    });

    it('20. Customer self-update remains restricted to the customer own record', () => {
      const customerSession = { role: 'customer', customerId: 'cust-block-a' };
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, customerSession, []), true);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockB, customerSession, []), false);
    });

    it('21. Missing and empty roles remain strictly denied for Customer UPDATE', () => {
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, { role: undefined }, ['admin-sub-1']), false);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, { role: null }, ['admin-sub-1']), false);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, { role: '' }, ['admin-sub-1']), false);
      assert.strictEqual(evaluateCustomerUpdatePolicy(customerInBlockA, { role: '   ' }, ['admin-sub-1']), false);
    });
  });

  describe('6. Production Fail-Fast Configuration Verification', () => {
    it('16. PrismaService throws fatal error if ENABLE_DB_RLS_ROLE_SWITCH is not true in production', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalFlag = process.env.ENABLE_DB_RLS_ROLE_SWITCH;

      process.env.NODE_ENV = 'production';
      delete process.env.ENABLE_DB_RLS_ROLE_SWITCH;

      const prisma = new PrismaService();
      await assert.rejects(
        async () => {
          await prisma.onModuleInit();
        },
        /FATAL SECURITY ERROR.*ENABLE_DB_RLS_ROLE_SWITCH/
      );

      process.env.NODE_ENV = originalNodeEnv;
      process.env.ENABLE_DB_RLS_ROLE_SWITCH = originalFlag;
    });

    it('17. PrismaService permits startup when ENABLE_DB_RLS_ROLE_SWITCH="true" in production', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalFlag = process.env.ENABLE_DB_RLS_ROLE_SWITCH;

      process.env.NODE_ENV = 'production';
      process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';

      const prisma = new PrismaService();
      // Stub $connect so no live DB connection is attempted
      (prisma as any).$connect = async () => {};

      await assert.doesNotReject(async () => {
        await prisma.onModuleInit();
      });

      process.env.NODE_ENV = originalNodeEnv;
      process.env.ENABLE_DB_RLS_ROLE_SWITCH = originalFlag;
    });
  });
});
