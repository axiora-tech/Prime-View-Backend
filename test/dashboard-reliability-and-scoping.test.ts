import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AdminService } from '../src/admin/admin.service';
import { MeService } from '../src/me/me.service';
import { MeController } from '../src/me/me.controller';
import { CustomersService } from '../src/customers/customers.service';

describe('Dashboard Reliability, Authorization & Scoping Regression Suite', () => {
  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-1',
    username: 'secretary',
    fullName: 'General Secretary',
  };

  const subAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub-1',
    username: 'sub1',
    assignedBlocks: ['elite'],
    permissions: { can_view_customers: true },
  };

  const memberASession = {
    role: 'customer',
    customerId: 'cust-a',
    membershipNo: 'PV-2026-101',
    fullName: 'Member A',
  };

  const memberBSession = {
    role: 'customer',
    customerId: 'cust-b',
    membershipNo: 'PV-2026-102',
    fullName: 'Member B',
  };

  test('1. AdminService.getSubAdmins returns deterministic paginated team cards and enforces Super Admin restriction', async () => {
    const adminRows = [
      {
        id: 'admin-2',
        username: 'taifoorfarid',
        email: 'taifoor@primeview.pk',
        fullName: 'Taifoor Farid',
        designation: 'Admin Officer',
        role: 'sub_admin',
        status: 'active',
        permissions: { can_book: true },
        createdDate: new Date('2026-11-12T15:53:25.256Z'),
        lastLogin: null,
        assignments: [{ blockId: 'elite' }],
      },
      {
        id: 'admin-3',
        username: 'umer',
        email: 'umer@primeview.pk',
        fullName: 'Umer',
        designation: 'Accounts Officer',
        role: 'sub_admin',
        status: 'active',
        permissions: { can_verify_receipts: true },
        createdDate: new Date('2026-11-12T15:53:25.256Z'),
        lastLogin: null,
        assignments: [{ blockId: 'abbott' }],
      },
    ];

    let capturedOrderBy: any = null;
    let capturedTake: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          adminUser: {
            count: async () => adminRows.length,
            findMany: async (args: any) => {
              capturedOrderBy = args.orderBy;
              capturedTake = args.take;
              return adminRows;
            },
          },
          block: {
            findMany: async () => [{ id: 'elite', name: 'Elite Block', description: '', totalPlots: 256 }],
          },
        }),
    };

    const adminService = new AdminService(mockPrisma, {} as any);

    // Super Admin receives full team roster with deterministic ordering
    const res = await adminService.getSubAdmins(superAdminSession, { page: '1', pageSize: '10' });
    assert.equal(res.ok, true);
    assert.equal(res.total, 2);
    assert.equal(res.subAdmins.length, 2);
    assert.deepEqual(res.subAdmins[0].assignedBlocks, ['elite']);
    assert.deepEqual(capturedOrderBy, [{ createdDate: 'asc' }, { id: 'asc' }]);
    assert.equal(capturedTake, 10);

    // Sub-Admin is strictly blocked
    await assert.rejects(
      async () => adminService.getSubAdmins(subAdminSession, {}),
      (err: any) => err instanceof ForbiddenException
    );
  });

  test('2. AdminService.getSubAdmins surfaces database failures rather than masking them as empty lists', async () => {
    const failingPrisma: any = {
      withScopedSession: async () => {
        throw new Error('Transient connection pool failure');
      },
    };
    const adminService = new AdminService(failingPrisma, {} as any);

    await assert.rejects(
      async () => adminService.getSubAdmins(superAdminSession, {}),
      /Transient connection pool failure/
    );
  });

  test('3. MeService & MeController load complete member plot and payment data strictly scoped to authenticated customer', async () => {
    const plotRecords = [
      {
        id: 'plot-el-146',
        blockId: 'elite',
        plotNumber: '146',
        size: '2 Kanal',
        price: 25000000,
        status: 'booked',
        currentOwnerId: 'cust-a',
        block: { id: 'elite', name: 'Elite Block' },
        reservations: [],
        statusHistory: [],
        bookings: [
          {
            id: 'book-a-1',
            customerId: 'cust-a',
            paymentType: 'installment',
            payments: [
              { id: 'pay-1', feeType: 'plot_downpayment', amount: 6250000, paidAmount: 6250000, status: 'paid', dueDate: new Date('2026-11-01') },
              { id: 'pay-2', feeType: 'plot_installment', amount: 1000000, paidAmount: 0, status: 'pending', dueDate: new Date('2026-12-01') },
            ],
          },
        ],
      },
      {
        id: 'plot-ab-10',
        blockId: 'abbott',
        plotNumber: '10',
        size: '1 Kanal',
        price: 15000000,
        status: 'allotted',
        currentOwnerId: 'cust-b',
        block: { id: 'abbott', name: 'Abbott Block' },
        reservations: [],
        statusHistory: [],
        bookings: [
          {
            id: 'book-b-1',
            customerId: 'cust-b',
            paymentType: 'one_time',
            payments: [],
          },
        ],
      },
    ];

    const scopedSessions: any[] = [];
    const mockPrisma: any = {
      withScopedSession: async (session: any, fn: any) => {
        scopedSessions.push(session);
        return fn({
          plot: {
            findMany: async ({ where }: any) => {
              const targetCustomer = where.OR[0].currentOwnerId;
              return plotRecords.filter((p) => p.currentOwnerId === targetCustomer);
            },
          },
          paymentRecord: {
            findMany: async ({ where }: any) => {
              const targetCustomer = where.booking.customerId;
              return plotRecords
                .filter((p) => p.currentOwnerId === targetCustomer)
                .flatMap((p) =>
                  p.bookings.flatMap((b) =>
                    b.payments.map((pay) => ({
                      ...pay,
                      bookingId: b.id,
                      dueDate: pay.dueDate,
                      paidDate: null,
                      transactionRef: null,
                      booking: { plotId: p.id, plot: { plotNumber: p.plotNumber } },
                    }))
                  )
                );
            },
          },
        });
      },
    };

    const meService = new MeService(mockPrisma);
    const meController = new MeController(meService);

    // Member A loads only Member A's plots with blockName & payment plan metadata
    const aPlots = await meController.getPlots(memberASession);
    assert.equal(aPlots.length, 1);
    assert.equal(aPlots[0].id, 'plot-el-146');
    assert.equal(aPlots[0].blockName, 'Elite Block');
    assert.equal(aPlots[0].hasPaymentPlan, true);
    assert.equal(aPlots[0].billsCount, 2);

    // Member B cannot receive Member A's plots
    const bPlots = await meController.getPlots(memberBSession);
    assert.equal(bPlots.length, 1);
    assert.equal(bPlots[0].id, 'plot-ab-10');

    // Payments scoped strictly to authenticated member
    const aPayments = await meController.getPayments(memberASession);
    assert.equal(aPayments.length, 2);
    assert.equal(aPayments[0].plotId, 'plot-el-146');

    // Session scoping verification
    assert.equal(scopedSessions[0].role, 'customer');
    assert.equal(scopedSessions[0].customerId, 'cust-a');
    assert.equal(scopedSessions[1].customerId, 'cust-b');

    // Non-customer session rejected by MeController
    await assert.rejects(
      async () => meController.getPlots(subAdminSession),
      (err: any) => err instanceof ForbiddenException
    );

    // Empty customerId rejected
    await assert.rejects(
      async () => meService.getPlots(''),
      (err: any) => err instanceof UnauthorizedException
    );
  });

  test('4. Member A cannot access Member B profile via CustomersService.findOne and transient errors propagate', async () => {
    const customersService = new CustomersService({} as any, {} as any);

    await assert.rejects(
      async () => customersService.findOne('cust-b', memberASession),
      (err: any) => err instanceof ForbiddenException
    );

    const failingPrisma: any = {
      withScopedSession: async () => {
        throw new Error('P2024 pool timeout');
      },
    };
    const meService = new MeService(failingPrisma);
    await assert.rejects(
      async () => meService.getPlots('cust-a'),
      /P2024 pool timeout/
    );
  });
});
