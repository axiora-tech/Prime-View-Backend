import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { CustomersService } from '../src/customers/customers.service';
import { CustomersController } from '../src/customers/customers.controller';
import { ParseUUIDPipe, NotFoundException, ForbiddenException } from '@nestjs/common';

describe('GET /customers/:customerId/bookings/:bookingId/plan Endpoint Tests', () => {
  const customerId = 'c1111111-1111-4111-8111-111111111111';
  const bookingInBlockA = 'b2222222-2222-4222-8222-222222222222';
  const bookingInBlockB = 'b3333333-3333-4333-8333-333333333333';
  const nonExistentBooking = 'b4444444-4444-4444-8444-444444444444';

  const mockCustomer = {
    id: customerId,
    fullName: 'Muhammad Usman Khan',
    fatherOrHusbandName: 'Abdul Rehman Khan',
    cnic: '13501-1234567-1',
    membershipNo: 'PV-2026-101',
    mailingAddress: 'House 12, Street 4, Supply, Abbottabad',
    city: 'Abbottabad',
    phone: '03001234567',
  };

  const mockBookingA = {
    id: bookingInBlockA,
    customerId: customerId,
    plotId: 'plot-a',
    paymentType: 'installment',
    status: 'active',
    bookingDate: new Date('2026-01-15T10:00:00.000Z'),
    paperInstallmentRef: 'PLAN-REF-001',
    paymentReference: 'PAY-REF-001',
    installmentPlan: {
      totalPayment: 3000000,
      downpayment: 600000,
      planYears: 3,
      numberOfInstallments: 36,
    },
    plot: {
      id: 'plot-a',
      plotNumber: '101',
      blockId: 'block-a',
      size: '5 Marla',
      category: 'Residential',
      price: '3000000.00',
      block: {
        id: 'block-a',
        name: 'Block A (Main Boulevard)',
      },
    },
    payments: [
      {
        id: 'pay-down',
        feeType: 'plot_downpayment',
        installmentNumber: null,
        dueDate: new Date('2026-01-15T00:00:00.000Z'),
        amount: '600000.00',
        paidAmount: '600000.00',
        status: 'paid',
        allocations: [
          {
            id: 'alloc-1',
            amountApplied: '600000.00',
            allocationType: 'full',
            receipt: {
              id: 'rcpt-1',
              slipNumber: 'PV-SLIP-2026-0001',
              status: 'verified',
              verifiedAt: new Date('2026-01-15T12:00:00.000Z'),
            },
          },
        ],
      },
      {
        id: 'pay-inst-1',
        feeType: 'plot_installment',
        installmentNumber: 1,
        dueDate: new Date('2026-02-15T00:00:00.000Z'),
        amount: '66666.67',
        paidAmount: '66666.67',
        status: 'paid',
        allocations: [
          {
            id: 'alloc-2',
            amountApplied: '66666.67',
            allocationType: 'full',
            receipt: {
              id: 'rcpt-2',
              slipNumber: 'PV-SLIP-2026-0042',
              status: 'verified',
              verifiedAt: new Date('2026-02-14T12:00:00.000Z'),
            },
          },
        ],
      },
      {
        id: 'pay-inst-2',
        feeType: 'plot_installment',
        installmentNumber: 2,
        dueDate: new Date('2026-03-15T00:00:00.000Z'),
        amount: '66666.67',
        paidAmount: '0.00',
        status: 'pending',
        allocations: [],
      },
    ],
  };

  const mockBookingB = {
    ...mockBookingA,
    id: bookingInBlockB,
    plot: {
      ...mockBookingA.plot,
      blockId: 'block-b',
      block: { id: 'block-b', name: 'Block B (Executive)' },
    },
    installmentPlan: null, // Legacy plan without JSON metadata
  };

  const mockPrisma: any = {
    withScopedSession: async (session: any, fn: any) => {
      const tx = {
        customer: {
          findUnique: async ({ where }: any) => {
            if (where.id === customerId) return mockCustomer;
            return null;
          },
        },
        booking: {
          findFirst: async ({ where }: any) => {
            if (where.customerId !== customerId) return null;
            if (where.id === bookingInBlockA) return mockBookingA;
            if (where.id === bookingInBlockB) return mockBookingB;
            return null;
          },
        },
      };
      return fn(tx);
    },
  };

  const service = new CustomersService(
    mockPrisma,
    {} as any, // RealtimeService
    {} as any, // StorageService
  );

  test('1. Super Admin can view booking plan across any block', async () => {
    const superAdminSession = { role: 'super_admin', username: 'super' };
    const res = await service.getBookingInstallmentPlan(customerId, bookingInBlockA, superAdminSession);

    assert.ok(res);
    assert.equal(res.customer.fullName, 'Muhammad Usman Khan');
    assert.equal(res.booking.id, bookingInBlockA);
    assert.equal(res.booking.plot.block.name, 'Block A (Main Boulevard)');
    assert.equal(res.booking.payments.length, 3);
    assert.equal(res.booking.payments[0].allocations[0].receipt.slipNumber, 'PV-SLIP-2026-0001');
    assert.equal(typeof res.booking.plot.price, 'number');
    assert.equal(typeof res.booking.payments[0].amount, 'number');
  });

  test('2. Sub-Admin assigned to Block A can access booking in Block A', async () => {
    const subAdminSession = {
      role: 'sub_admin',
      username: 'sub_a',
      assignedBlocks: ['block-a'],
      permissions: { can_view_customers: true },
    };
    const res = await service.getBookingInstallmentPlan(customerId, bookingInBlockA, subAdminSession);

    assert.ok(res);
    assert.equal(res.booking.id, bookingInBlockA);
  });

  test('3. Sub-Admin NOT assigned to Block B gets 404 for booking in Block B', async () => {
    const subAdminSession = {
      role: 'sub_admin',
      username: 'sub_a',
      assignedBlocks: ['block-a'], // only Block A
      permissions: { can_view_customers: true },
    };

    await assert.rejects(
      async () => {
        await service.getBookingInstallmentPlan(customerId, bookingInBlockB, subAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof NotFoundException);
        assert.match(err.message, /Booking not found or out of scope/);
        return true;
      }
    );
  });

  test('4. Non-existent booking returns 404 NotFoundException', async () => {
    const superAdminSession = { role: 'super_admin' };
    await assert.rejects(
      async () => {
        await service.getBookingInstallmentPlan(customerId, nonExistentBooking, superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof NotFoundException);
        assert.match(err.message, /Booking not found/);
        return true;
      }
    );
  });

  test('5. Customer role can only access their own plan', async () => {
    const foreignCustomerSession = { role: 'customer', customerId: 'c9999999-9999-4999-8999-999999999999' };
    await assert.rejects(
      async () => {
        await service.getBookingInstallmentPlan(customerId, bookingInBlockA, foreignCustomerSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        return true;
      }
    );

    const ownCustomerSession = { role: 'customer', customerId: customerId };
    const res = await service.getBookingInstallmentPlan(customerId, bookingInBlockA, ownCustomerSession);
    assert.ok(res);
    assert.equal(res.customer.id, customerId);
  });

  test('6. Supports legacy plan with null installmentPlan JSON', async () => {
    const superAdminSession = { role: 'super_admin' };
    const res = await service.getBookingInstallmentPlan(customerId, bookingInBlockB, superAdminSession);
    assert.ok(res);
    assert.equal(res.booking.installmentPlan, null);
    assert.equal(res.booking.payments.length, 3);
  });

  test('7. Controller validates UUID parameters via ParseUUIDPipe', async () => {
    const pipe = new ParseUUIDPipe();
    await assert.rejects(
      async () => {
        await pipe.transform('invalid-uuid-string', { type: 'param', metatype: String, data: 'customerId' });
      },
      (err: any) => {
        assert.equal(err.status, 400);
        return true;
      }
    );

    const valid = await pipe.transform(customerId, { type: 'param', metatype: String, data: 'customerId' });
    assert.equal(valid, customerId);
  });
});

