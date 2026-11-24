import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { MeController } from '../src/me/me.controller';
import { MeService } from '../src/me/me.service';

describe('PERF-07: Member Payment History Optimization Regression Test Suite', () => {
  function createMockPrismaService(opts: {
    payments?: any[];
    plots?: any[];
  } = {}) {
    let capturedSession: any = null;
    let capturedPaymentFindManyArgs: any = null;
    let capturedPlotFindManyArgs: any = null;

    const mockTx = {
      paymentRecord: {
        findMany: async (args: any) => {
          capturedPaymentFindManyArgs = args;
          return opts.payments || [];
        },
      },
      plot: {
        findMany: async (args: any) => {
          capturedPlotFindManyArgs = args;
          return opts.plots || [];
        },
      },
    };

    const mockPrisma = {
      getCapturedSession: () => capturedSession,
      getCapturedPaymentFindManyArgs: () => capturedPaymentFindManyArgs,
      getCapturedPlotFindManyArgs: () => capturedPlotFindManyArgs,
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        capturedSession = session;
        return callback(mockTx);
      },
    };

    return mockPrisma;
  }

  const sampleCustomerSession = {
    role: 'customer',
    customerId: 'cust-uuid-42',
    cnic: '37405-1234567-1',
  };

  test('1. Customer identity always comes from the authenticated session', async () => {
    let receivedCustomerId: string | null = null;
    let receivedPlotId: string | undefined = undefined;

    const mockService = {
      getPayments: async (customerId: string, plotId?: string) => {
        receivedCustomerId = customerId;
        receivedPlotId = plotId;
        return [];
      },
    } as any;

    const controller = new MeController(mockService);

    // Call controller with customer session
    await controller.getPayments(sampleCustomerSession, 'plot-99');

    assert.equal(receivedCustomerId, 'cust-uuid-42', 'Must extract customerId from authenticated session');
    assert.equal(receivedPlotId, 'plot-99', 'Must forward optional plotId');
  });

  test('2. Non-customer sessions remain forbidden', async () => {
    const mockService = {
      getPayments: async () => [],
    } as any;

    const controller = new MeController(mockService);

    const nonCustomerRoles = [
      { role: 'admin', adminId: 'admin-1' },
      { role: 'super_admin', adminId: 'super-1' },
      { role: 'sub_admin', adminId: 'sub-1' },
      { role: 'viewer', userId: 'view-1' },
      { role: '', customerId: 'cust-1' },
    ];

    for (const session of nonCustomerRoles) {
      await assert.rejects(
        async () => {
          await controller.getPayments(session, 'plot-1');
        },
        (err: any) => {
          assert(err instanceof ForbiddenException, `Role ${session.role} must receive ForbiddenException`);
          assert.equal(err.message, 'Only customers can access this route');
          return true;
        }
      );
    }
  });

  test('3. Unfiltered payment requests return all records for the authenticated customer', async () => {
    const mockDbRecords = [
      {
        id: 'pay-1',
        bookingId: 'book-1',
        feeType: 'plot_installment',
        installmentNumber: 1,
        dueDate: new Date('2026-05-10'),
        paidDate: new Date('2026-05-08'),
        transactionRef: 'PV-TX-101',
        amount: 25000,
        paidAmount: 25000,
        status: 'paid',
        booking: {
          plotId: 'plot-alpha',
          plot: { plotNumber: 'A-12' },
        },
      },
      {
        id: 'pay-2',
        bookingId: 'book-2',
        feeType: 'plot_installment',
        installmentNumber: 1,
        dueDate: new Date('2026-06-10'),
        paidDate: null,
        transactionRef: null,
        amount: 35000,
        paidAmount: 0,
        status: 'pending',
        booking: {
          plotId: 'plot-beta',
          plot: { plotNumber: 'B-04' },
        },
      },
    ];

    const mockPrisma = createMockPrismaService({ payments: mockDbRecords });
    const service = new MeService(mockPrisma as any);

    // Call without plotId
    const res = await service.getPayments('cust-uuid-42');

    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();
    assert.deepEqual(
      capturedArgs.where,
      { booking: { customerId: 'cust-uuid-42' } },
      'Unfiltered query where condition must only scope by customerId'
    );
    assert.equal(res.length, 2, 'Must return all payment records for customer');

    // Also verify when plotId is 'all'
    await service.getPayments('cust-uuid-42', 'all');
    const capturedArgsAll = mockPrisma.getCapturedPaymentFindManyArgs();
    assert.deepEqual(
      capturedArgsAll.where,
      { booking: { customerId: 'cust-uuid-42' } },
      'plotId="all" must produce identical unfiltered customer scope'
    );
  });

  test('4. Filtered requests add the correct booking plotId condition', async () => {
    const mockPrisma = createMockPrismaService({ payments: [] });
    const service = new MeService(mockPrisma as any);

    await service.getPayments('cust-uuid-42', 'plot-alpha');

    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();
    assert.deepEqual(
      capturedArgs.where,
      {
        booking: {
          customerId: 'cust-uuid-42',
          plotId: 'plot-alpha',
        },
      },
      'Filtered query must combine customerId and plotId on booking'
    );
  });

  test('5. An unowned or nonexistent plot returns no records', async () => {
    // If the plot belongs to another customer or does not exist, Prisma returns []
    const mockPrisma = createMockPrismaService({ payments: [] });
    const service = new MeService(mockPrisma as any);

    const res = await service.getPayments('cust-uuid-42', 'plot-unowned-or-nonexistent');

    assert.equal(res.length, 0, 'Must return empty list for unowned/nonexistent plot');
    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();
    assert.equal(capturedArgs.where.booking.customerId, 'cust-uuid-42');
    assert.equal(capturedArgs.where.booking.plotId, 'plot-unowned-or-nonexistent');
  });

  test('6. Customer ownership filtering is never removed when plotId is supplied', async () => {
    const mockPrisma = createMockPrismaService({ payments: [] });
    const service = new MeService(mockPrisma as any);

    // Test with malicious / arbitrary input in plotId
    await service.getPayments('cust-uuid-42', "'; DROP TABLE \"Booking\";--");

    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();
    assert.ok(capturedArgs.where.booking.customerId, 'Customer ID must ALWAYS be present in where condition');
    assert.equal(capturedArgs.where.booking.customerId, 'cust-uuid-42');
    assert.equal(capturedArgs.where.booking.plotId, "'; DROP TABLE \"Booking\";--");
  });

  test('7. Projection includes paidDate and transactionRef', async () => {
    const mockDbRecords = [
      {
        id: 'pay-settled',
        bookingId: 'book-1',
        feeType: 'plot_installment',
        installmentNumber: 2,
        dueDate: new Date('2026-07-01'),
        paidDate: new Date('2026-06-28'),
        transactionRef: 'TX-REF-8899',
        amount: 50000,
        paidAmount: 50000,
        status: 'paid',
        booking: {
          plotId: 'plot-1',
          plot: { plotNumber: 'P-1' },
        },
      },
    ];

    const mockPrisma = createMockPrismaService({ payments: mockDbRecords });
    const service = new MeService(mockPrisma as any);

    const res = await service.getPayments('cust-uuid-42');
    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();

    // Verify select projection
    assert.equal(capturedArgs.select.paidDate, true, 'select.paidDate must be true');
    assert.equal(capturedArgs.select.transactionRef, true, 'select.transactionRef must be true');

    // Verify returned record
    assert.equal(res[0].paidDate.toISOString(), new Date('2026-06-28').toISOString());
    assert.equal(res[0].transactionRef, 'TX-REF-8899');
  });

  test('8. Projection includes booking.plotId and booking.plot.plotNumber', async () => {
    const mockDbRecords = [
      {
        id: 'pay-1',
        bookingId: 'book-1',
        feeType: 'plot_downpayment',
        installmentNumber: null,
        dueDate: new Date('2026-01-01'),
        paidDate: new Date('2026-01-01'),
        transactionRef: 'DP-001',
        amount: 200000,
        paidAmount: 200000,
        status: 'paid',
        booking: {
          plotId: 'plot-uuid-456',
          plot: { plotNumber: 'Plot 42' },
        },
      },
    ];

    const mockPrisma = createMockPrismaService({ payments: mockDbRecords });
    const service = new MeService(mockPrisma as any);

    const res = await service.getPayments('cust-uuid-42');
    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();

    // Verify select projection for booking
    assert.deepEqual(capturedArgs.select.booking, {
      select: {
        plotId: true,
        plot: {
          select: {
            plotNumber: true,
          },
        },
      },
    });

    // Verify mapped response fields
    assert.equal(res[0].plotId, 'plot-uuid-456', 'plotId must be extracted from booking');
    assert.equal(res[0].plotNumber, 'Plot 42', 'plotNumber must be extracted from booking.plot');
    assert.ok(res[0].booking, 'booking relationship must be retained');
  });

  test('9. Existing response fields and ordering are preserved', async () => {
    const mockDbRecords = [
      {
        id: 'pay-2',
        bookingId: 'book-1',
        feeType: 'plot_installment',
        installmentNumber: 2,
        dueDate: new Date('2026-08-01'),
        paidDate: null,
        transactionRef: null,
        amount: 30000,
        paidAmount: 0,
        status: 'pending',
        booking: {
          plotId: 'plot-1',
          plot: { plotNumber: 'P-1' },
        },
      },
    ];

    const mockPrisma = createMockPrismaService({ payments: mockDbRecords });
    const service = new MeService(mockPrisma as any);

    const res = await service.getPayments('cust-uuid-42');
    const capturedArgs = mockPrisma.getCapturedPaymentFindManyArgs();

    // Verify ordering
    assert.deepEqual(capturedArgs.orderBy, [{ dueDate: 'desc' }, { id: 'asc' }], 'Must preserve orderBy dueDate: desc with deterministic id tie-breaker');

    // Verify all scalar response fields exist
    const item = res[0];
    assert.equal(item.id, 'pay-2');
    assert.equal(item.bookingId, 'book-1');
    assert.equal(item.feeType, 'plot_installment');
    assert.equal(item.installmentNumber, 2);
    assert.equal(item.amount, 30000);
    assert.equal(item.paidAmount, 0);
    assert.equal(item.status, 'pending');
    assert.equal(item.dueDate.toISOString(), new Date('2026-08-01').toISOString());
  });

  test('10. Existing payment schedule behavior remains unchanged (MeService.getPlots compatibility)', async () => {
    const mockPlots = [
      {
        id: 'plot-10',
        plotNumber: '10',
        price: 1500000,
        reservations: [],
        bookings: [
          {
            id: 'book-10',
            customerId: 'cust-uuid-42',
            payments: [
              {
                id: 'pay-101',
                feeType: 'plot_downpayment',
                amount: 300000,
                paidAmount: 300000,
                status: 'paid',
              },
              {
                id: 'pay-102',
                feeType: 'plot_installment',
                amount: 50000,
                paidAmount: 0,
                status: 'pending',
              },
            ],
          },
        ],
      },
    ];

    const mockPrisma = createMockPrismaService({ plots: mockPlots });
    const service = new MeService(mockPrisma as any);

    const plots = await service.getPlots('cust-uuid-42');

    assert.equal(plots.length, 1);
    assert.equal(plots[0].hasPaymentPlan, true, 'hasPaymentPlan must be true when bill count > 0');
    assert.equal(plots[0].billsCount, 2, 'billsCount must match plot payment count');
    assert.equal(plots[0].bookings[0].hasPaymentPlan, true);
    assert.equal(plots[0].bookings[0].billsCount, 2);

    // Verify scoped session role and customerId
    const capturedSession = mockPrisma.getCapturedSession();
    assert.deepEqual(capturedSession, { role: 'customer', customerId: 'cust-uuid-42' });
  });
});

