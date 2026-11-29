import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { CustomersService } from '../src/customers/customers.service';
import { PlotsService } from '../src/plots/plots.service';
import { BookingRequestsService } from '../src/booking-requests/booking-requests.service';

const mockRealtime: any = {
  emitToRole: () => {},
  broadcast: () => {},
};

describe('Work Package 1: F-20 & F-21 Pricing Authority and Combined Super Admin Approval', () => {

  // ==========================================
  // F-20: Server Price Authority Tests
  // ==========================================
  describe('F-20: Server-Authoritative Master Plot Pricing', () => {
    test('CustomersService: createMinimalBooking throws PRICE_MISMATCH if plotPrice differs from Plot.price', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        sectorName: 'Executive',
        blockId: 'block-1',
      };

      const mockTx: any = {
        plot: {
          findUnique: async () => mockPlot,
          update: async () => {
            throw new Error('plot.update should not be called with price mismatch');
          },
        },
        plotLock: { findFirst: async () => null, deleteMany: async () => ({}) },
        customer: { findFirst: async () => null },
        booking: { findFirst: async () => null },
        bookingRequest: { findFirst: async () => null },
        reservation: { findFirst: async () => null },
        auditEntry: { create: async () => ({}) },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
        plot: {
          findUnique: async () => mockPlot,
          update: async () => mockPlot,
        },
        plotLock: { findFirst: async () => null, deleteMany: async () => ({}) },
        customer: { findFirst: async () => null },
        booking: { findFirst: async () => null },
      };

      const customersService = new CustomersService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const mismatchedDto: any = {
        plotId: 'plot-101',
        customerName: 'Test Buyer',
        phone: '03001234567',
        city: 'Abbottabad',
        plotPrice: 4500000, // Mismatched! Master price is 5000000
      };

      await assert.rejects(
        async () => {
          await customersService.createMinimalBooking(mismatchedDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException, 'Should be BadRequestException');
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /does not match authoritative master plot price/);
          return true;
        }
      );
    });

    test('PlotsService: updatePlotPrice rejects non-super_admin with SUPER_ADMIN_REQUIRED', async () => {
      const mockTx: any = {
        plot: {
          findUnique: async () => ({
            id: 'plot-101',
            price: 5000000,
            plotNumber: '101',
            bookings: [],
          }),
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const plotsService = new PlotsService(mockPrisma, mockRealtime, { get: () => null, set: () => {}, del: () => {} } as any);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_sales',
        role: 'sub_admin',
        permissions: { can_edit: true },
      };

      await assert.rejects(
        async () => {
          await plotsService.updatePlotPrice('plot-101', { price: 5200000 }, subAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenException, 'Should be ForbiddenException');
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'SUPER_ADMIN_REQUIRED');
          return true;
        }
      );
    });

    test('PlotsService: updatePlotPrice allows super_admin and updates master price with audit entry', async () => {
      let updatedPrice: number | null = null;
      let auditCreated: any = null;

      const mockPlot = {
        id: 'plot-101',
        price: 5000000,
        plotNumber: '101',
        bookings: [],
      };

      const mockTx: any = {
        plot: {
          findUnique: async () => mockPlot,
          update: async (args: any) => {
            updatedPrice = Number(args.data.price);
            return { ...mockPlot, price: args.data.price };
          },
        },
        auditEntry: {
          create: async (args: any) => {
            auditCreated = args.data;
            return { id: 'audit-1' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const plotsService = new PlotsService(mockPrisma, mockRealtime, { get: () => null, set: () => {}, del: () => {} } as any);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const result: any = await plotsService.updatePlotPrice('plot-101', { price: 5500000 }, superAdminSession);
      assert.equal(Number(result.plot.price), 5500000);
      assert.equal(updatedPrice, 5500000);
      assert.ok(auditCreated);
      assert.equal(auditCreated.action, 'PLOT_PRICE_UPDATED');
    });

    test('PlotsService: bookPlot rejects mismatched salePrice with PRICE_MISMATCH', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        blockId: 'block-1',
      };

      const mockTx: any = {
        $queryRaw: async () => [mockPlot],
        customer: {
          findUnique: async () => ({ id: 'cust-1', fullName: 'Test Buyer' }),
        },
        reservation: { findFirst: async () => null, findUnique: async () => null },
        booking: { findFirst: async () => null },
        bookingRequest: { findFirst: async () => null },
        plot: { updateMany: async () => ({ count: 1 }) },
        plotStatusHistory: { create: async () => ({}) },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const plotsService = new PlotsService(mockPrisma, mockRealtime, { get: () => null, set: () => {}, del: () => {} } as any);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const dto: any = {
        paymentType: 'one_time',
        salePrice: 4800000, // Mismatched! Master price is 5000000
        customerId: 'cust-1',
      };

      await assert.rejects(
        async () => {
          await plotsService.bookPlot('plot-101', dto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException, 'Should be BadRequestException');
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /does not match authoritative master plot price/);
          return true;
        }
      );
    });

    test('PlotsService: updatePlotPrice rejects price modification when paid plot payments exist (CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS)', async () => {
      const mockPlot = {
        id: 'plot-101',
        price: 5000000,
        plotNumber: '101',
        bookings: [
          {
            id: 'book-1',
            payments: [
              {
                id: 'pay-1',
                feeType: 'plot_downpayment',
                paidAmount: 500000,
                status: 'paid',
              },
            ],
          },
        ],
      };

      const mockTx: any = {
        plot: {
          findUnique: async () => mockPlot,
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const plotsService = new PlotsService(mockPrisma, mockRealtime, { get: () => null, set: () => {}, del: () => {} } as any);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      await assert.rejects(
        async () => {
          await plotsService.updatePlotPrice('plot-101', { price: 5500000 }, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictException, 'Should be ConflictException');
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS');
          return true;
        }
      );
    });

    test('CustomersService: setPaymentPlanForHeldPlot throws PRICE_MISMATCH if installmentPlan.totalPayment differs from Plot.price', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'held',
        block: { id: 'block-1', name: 'A' },
      };

      const mockCustomer = {
        id: 'cust-1',
        fullName: 'Test Buyer',
        bookings: [
          {
            id: 'book-1',
            plotId: 'plot-101',
            plot: mockPlot,
            payments: [],
          },
        ],
      };

      const mockTx: any = {
        customer: {
          findUnique: async () => mockCustomer,
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const customersService = new CustomersService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const dto: any = {
        installmentPlan: {
          planType: 'custom',
          totalPayment: 4200000, // Mismatched from 5,000,000
          downPayment: 500000,
          installments: [],
        },
      };

      await assert.rejects(
        async () => {
          await customersService.setPaymentPlanForHeldPlot('cust-1', 'plot-101', dto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException, 'Should be BadRequestException');
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /Installment plan total payment.*does not match authoritative master plot price/);
          return true;
        }
      );
    });

    test('CustomersService: completeRegistration rejects mismatched plotPrice and installmentPlan.totalPayment with PRICE_MISMATCH', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        blockId: 'block-1',
        status: 'available',
      };

      const mockCustomer = {
        id: 'cust-1',
        fullName: 'Muhammad Ali',
        cnic: '12345-1234567-1',
        registrationStatus: 'minimal',
        bookings: [
          {
            id: 'book-1',
            plotId: 'plot-101',
            plot: mockPlot,
          },
        ],
      };

      const mockTx: any = {
        customer: {
          findUnique: async () => mockCustomer,
          findFirst: async () => null,
        },
        reservation: { findFirst: async () => null },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const customersService = new CustomersService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const mismatchedPriceDto: any = {
        membershipNo: 'PV-1001',
        plotPrice: 4700000, // Differs from 5,000,000
        portalPassword: 'Password123!',
      };

      await assert.rejects(
        async () => {
          await customersService.completeMemberRegistration('cust-1', mismatchedPriceDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /does not match authoritative master plot price/);
          return true;
        }
      );

      const mismatchedPlanDto: any = {
        membershipNo: 'PV-1001',
        installmentPlan: {
          totalPayment: 4800000, // Differs from 5,000,000
        },
        portalPassword: 'Password123!',
      };

      await assert.rejects(
        async () => {
          await customersService.completeMemberRegistration('cust-1', mismatchedPlanDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /Installment plan total payment.*does not match authoritative master plot price/);
          return true;
        }
      );
    });

    test('CustomersService: createCustomerWithBooking rejects mismatched plotPrice and installmentPlan.totalPayment with PRICE_MISMATCH', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        category: 'residential',
        isAdjustment: false,
        lockReason: null,
        blockId: 'block-1',
        block: { id: 'block-1', name: 'Executive' },
      };

      const mockTx: any = {
        plot: {
          findUnique: async () => mockPlot,
        },
        bookingRequest: {
          findFirst: async () => null,
        },
        reservation: {
          findFirst: async () => null,
        },
        customer: {
          findUnique: async () => null,
          findFirst: async () => null,
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const customersService = new CustomersService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const mismatchedPriceDto: any = {
        plotId: 'plot-101',
        fullName: 'New Customer',
        cnic: '1234512345671',
        phone: '03001234567',
        membershipNo: 'PV-2001',
        city: 'Abbottabad',
        paymentType: 'installment',
        plotPrice: 4200000, // Differs from 5,000,000
      };

      await assert.rejects(
        async () => {
          await customersService.createCustomerWithBooking(mismatchedPriceDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /does not match authoritative master plot price/);
          return true;
        }
      );

      const mismatchedPlanDto: any = {
        plotId: 'plot-101',
        fullName: 'New Customer',
        cnic: '1234512345671',
        phone: '03001234567',
        membershipNo: 'PV-2001',
        city: 'Abbottabad',
        paymentType: 'installment',
        installmentPlan: {
          totalPayment: 4300000, // Differs from 5,000,000
        },
      };

      await assert.rejects(
        async () => {
          await customersService.createCustomerWithBooking(mismatchedPlanDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /Installment plan total payment.*does not match authoritative master plot price/);
          return true;
        }
      );
    });

    test('CustomersService: addBookingToCustomer rejects mismatched plotPrice and installmentPlan.totalPayment with PRICE_MISMATCH', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        category: 'residential',
        isAdjustment: false,
        lockReason: null,
        blockId: 'block-1',
        block: { id: 'block-1', name: 'Executive' },
      };

      const mockCustomer = {
        id: 'cust-1',
        fullName: 'Existing Customer',
        registrationStatus: 'completed',
        bookings: [],
      };

      const mockTx: any = {
        plot: {
          findUnique: async () => mockPlot,
        },
        bookingRequest: {
          findFirst: async () => null,
        },
        reservation: {
          findFirst: async () => null,
        },
        customer: {
          findUnique: async () => mockCustomer,
          findFirst: async () => null,
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const customersService = new CustomersService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const mismatchedPriceDto: any = {
        plotId: 'plot-101',
        paymentType: 'installment',
        plotPrice: 4400000, // Differs from 5,000,000
      };

      await assert.rejects(
        async () => {
          await customersService.addBookingToCustomer('cust-1', mismatchedPriceDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /does not match authoritative master plot price/);
          return true;
        }
      );

      const mismatchedPlanDto: any = {
        plotId: 'plot-101',
        paymentType: 'installment',
        installmentPlan: {
          totalPayment: 4600000, // Differs from 5,000,000
        },
      };

      await assert.rejects(
        async () => {
          await customersService.addBookingToCustomer('cust-1', mismatchedPlanDto, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_MISMATCH');
          assert.match(resp.message, /Installment plan total payment.*does not match authoritative master plot price/);
          return true;
        }
      );
    });
  });

  // ==========================================
  // F-21: Combined Super Admin Approval Tests
  // ==========================================
  describe('F-21: Combined Super Admin Approval and Price Proposal Snapshotting', () => {
    test('BookingRequestsService: createRequest snapshots official price and reason into audit entry', async () => {
      let createdAudit: any = null;
      let createdRequest: any = null;

      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        blockId: 'block-1',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        plot: {
          findUnique: async () => mockPlot,
          update: async () => mockPlot,
        },
        plotLock: {
          findFirst: async () => null,
          create: async () => ({ id: 'lock-1' }),
        },
        bookingRequest: {
          findFirst: async () => null,
          create: async (args: any) => {
            createdRequest = { id: 'req-101', ...args.data };
            return createdRequest;
          },
        },
        auditEntry: {
          create: async (args: any) => {
            createdAudit = args.data;
            return { id: 'audit-1' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_ali',
        role: 'sub_admin',
        permissions: { can_book: true },
        assignedBlocks: ['block-1'],
      };

      const dto: any = {
        plotId: 'plot-101',
        customerName: 'Muhammad Hamza Tariq',
        phone: '03001234567',
        city: 'Abbottabad',
        price: 4500000,
        priceChangeReason: 'Promotional executive block launch discount approved by director',
      };

      const res: any = await service.createRequest(dto, subAdminSession);
      assert.ok(res);
      assert.equal(res.request.id, 'req-101');
      assert.ok(createdAudit);
      assert.equal(createdAudit.action, 'BOOKING_REQUEST_CREATED');

      const parsedOld = typeof createdAudit.oldValue === 'string' ? JSON.parse(createdAudit.oldValue) : createdAudit.oldValue;
      const parsedNew = typeof createdAudit.newValue === 'string' ? JSON.parse(createdAudit.newValue) : createdAudit.newValue;
      assert.equal(parsedOld.officialPriceAtSubmission, 5000000);
      assert.equal(parsedNew.proposedPrice, 4500000);
      assert.equal(parsedNew.priceChangeReason, 'Promotional executive block launch discount approved by director');
    });

    test('BookingRequestsService: createRequest rejects price proposal without justification reason', async () => {
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        blockId: 'block-1',
      };

      const mockTx: any = {
        $queryRaw: async () => [mockPlot],
        customer: {
          findUnique: async () => ({ id: 'cust-1', fullName: 'Test Buyer' }),
        },
        reservation: { findFirst: async () => null, findUnique: async () => null },
        booking: { findFirst: async () => null },
        plot: { updateMany: async () => ({ count: 1 }) },
        plotStatusHistory: { create: async () => ({}) },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_ali',
        role: 'sub_admin',
        permissions: { can_book: true },
        assignedBlocks: ['block-1'],
      };

      const dtoWithoutReason: any = {
        plotId: 'plot-101',
        customerName: 'Muhammad Hamza Tariq',
        phone: '03001234567',
        city: 'Abbottabad',
        price: 4500000, // Differs from 5000000, no reason provided
      };

      await assert.rejects(
        async () => {
          await service.createRequest(dtoWithoutReason, subAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'PRICE_CHANGE_REASON_REQUIRED');
          assert.match(resp.message, /A justification reason is required/);
          return true;
        }
      );
    });

    test('BookingRequestsService: createRequest handles higher price proposal with justification reason', async () => {
      let createdAudit: any = null;
      let createdRequest: any = null;

      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
        blockId: 'block-1',
      };

      const mockTx: any = {
        $queryRaw: async () => [mockPlot],
        plot: {
          findUnique: async () => mockPlot,
          update: async () => mockPlot,
        },
        plotLock: {
          findFirst: async () => null,
          create: async () => ({ id: 'lock-1' }),
        },
        bookingRequest: {
          findFirst: async () => null,
          create: async (args: any) => {
            createdRequest = { id: 'req-higher', ...args.data };
            return createdRequest;
          },
        },
        auditEntry: {
          create: async (args: any) => {
            createdAudit = args.data;
            return { id: 'audit-higher' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_ali',
        role: 'sub_admin',
        permissions: { can_book: true },
        assignedBlocks: ['block-1'],
      };

      const higherDto: any = {
        plotId: 'plot-101',
        customerName: 'Premium Buyer',
        phone: '03001234567',
        city: 'Islamabad',
        price: 5500000, // Higher than official 5000000
        priceChangeReason: 'Corner plot with park facing premium surcharge',
      };

      const res: any = await service.createRequest(higherDto, subAdminSession);
      assert.ok(res);
      assert.equal(res.request.id, 'req-higher');
      assert.ok(createdAudit);
      assert.equal(createdAudit.action, 'BOOKING_REQUEST_CREATED');

      const parsedOld = typeof createdAudit.oldValue === 'string' ? JSON.parse(createdAudit.oldValue) : createdAudit.oldValue;
      const parsedNew = typeof createdAudit.newValue === 'string' ? JSON.parse(createdAudit.newValue) : createdAudit.newValue;
      assert.equal(parsedOld.officialPriceAtSubmission, 5000000);
      assert.equal(parsedNew.proposedPrice, 5500000);
      assert.equal(parsedNew.priceChangeReason, 'Corner plot with park facing premium surcharge');
    });

    test('BookingRequestsService: approveRequest rejects non-super_admin with SUPER_ADMIN_REQUIRED', async () => {
      const mockPrisma: any = {};
      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_ali',
        role: 'sub_admin',
        permissions: { can_book: true },
      };

      await assert.rejects(
        async () => {
          await service.approveRequest('req-101', subAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'SUPER_ADMIN_REQUIRED');
          assert.match(resp.message, /Only Super Administrators can approve/);
          return true;
        }
      );
    });

    test('BookingRequestsService: approveRequest detects stale price proposal and throws 409 Conflict', async () => {
      const mockReq = {
        id: 'req-101',
        plotId: 'plot-101',
        status: 'pending',
        price: 4500000,
        applicantName: 'Test Buyer',
        phone: '03001234567',
        city: 'Abbottabad',
      };

      // Plot price drifted from 5,000,000 to 5,500,000 after request was submitted
      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5500000,
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        auditEntry: {
          findFirst: async () => ({
            id: 'audit-orig',
            oldValue: { officialPriceAtSubmission: 5000000 },
            newValue: { proposedPrice: 4500000, priceChangeReason: 'Discount' },
          }),
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      await assert.rejects(
        async () => {
          await service.approveRequest('req-101', superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'STALE_PRICE_PROPOSAL');
          assert.match(resp.message, /Master plot price has changed/);
          return true;
        }
      );
    });

    test('BookingRequestsService: approveRequest atomically creates booking and updates Plot.price on price reduction', async () => {
      let plotPriceUpdatedTo: number | null = null;
      let priceChangeAudit: any = null;
      let bookingCreated: any = null;

      const mockReq = {
        id: 'req-101',
        plotId: 'plot-101',
        status: 'pending',
        price: 4500000,
        applicantName: 'Muhammad Hamza Tariq',
        phone: '03001234567',
        city: 'Abbottabad',
      };

      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000, // Master price was 5,000,000 at submission and remains 5,000,000
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        plot: {
          update: async (args: any) => {
            plotPriceUpdatedTo = Number(args.data.price);
            return { ...mockPlot, price: args.data.price };
          },
          updateMany: async () => ({ count: 1 }),
        },
        plotStatusHistory: {
          create: async () => ({ id: 'hist-1' }),
        },
        paymentRecord: {
          findMany: async () => [],
        },
        bookingRequest: {
          update: async () => ({ ...mockReq, status: 'approved' }),
        },
        customer: {
          findFirst: async () => null,
          findUnique: async () => null,
          create: async () => ({ id: 'cust-101', fullName: 'Muhammad Hamza Tariq', registrationStatus: 'minimal' }),
        },
        booking: {
          findFirst: async () => null,
          create: async (args: any) => {
            bookingCreated = args.data;
            return { id: 'booking-101', ...args.data };
          },
        },
        payment: { create: async () => ({ id: 'pay-1' }) },
        plotLock: { deleteMany: async () => ({}) },
        reservation: { updateMany: async () => ({}) },
        auditEntry: {
          findFirst: async () => ({
            id: 'audit-orig',
            oldValue: { officialPriceAtSubmission: 5000000 },
            newValue: { proposedPrice: 4500000, priceChangeReason: 'Approved executive discount' },
          }),
          create: async (args: any) => {
            if (args.data.action === 'BOOKING_REQUEST_APPROVED') {
              priceChangeAudit = args.data;
            }
            return { id: 'audit-entry' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const res: any = await service.approveRequest('req-101', superAdminSession);
      assert.ok(res);
      assert.match(res.bookingId, /^book-/);
      assert.equal(plotPriceUpdatedTo, 4500000, 'Master plot price must be atomically updated to proposed price');
      assert.ok(priceChangeAudit, 'BOOKING_REQUEST_APPROVED audit entry must be recorded');
      assert.equal(priceChangeAudit.action, 'BOOKING_REQUEST_APPROVED');
      assert.match(priceChangeAudit.details, /Combined price adjustment/);
      assert.equal(bookingCreated.plotId, 'plot-101');
    });

    test('BookingRequestsService: approveRequest leaves Plot.price untouched when proposed price matches master price', async () => {
      let plotPriceUpdated = false;
      let priceChangeAuditCreated = false;

      const mockReq = {
        id: 'req-102',
        plotId: 'plot-102',
        status: 'pending',
        price: 5000000, // Matches master price exactly
        officialPriceAtSubmission: 5000000,
        proposedPrice: 5000000,
        priceChangeReason: null,
        applicantName: 'Regular Buyer',
        phone: '03007654321',
        city: 'Islamabad',
      };

      const mockPlot = {
        id: 'plot-102',
        plotNumber: '102',
        price: 5000000,
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        plot: {
          update: async (args: any) => {
            if (args.data.price !== undefined) {
              plotPriceUpdated = true;
            }
            return mockPlot;
          },
          updateMany: async () => ({ count: 1 }),
        },
        plotStatusHistory: {
          create: async () => ({ id: 'hist-2' }),
        },
        paymentRecord: {
          findMany: async () => [],
        },
        bookingRequest: {
          update: async () => ({ ...mockReq, status: 'approved' }),
        },
        customer: {
          findFirst: async () => null,
          findUnique: async () => null,
          create: async () => ({ id: 'cust-102', fullName: 'Regular Buyer', registrationStatus: 'minimal' }),
        },
        booking: {
          findFirst: async () => null,
          create: async (args: any) => ({ id: 'booking-102', ...args.data }),
        },
        payment: { create: async () => ({ id: 'pay-2' }) },
        plotLock: { deleteMany: async () => ({}) },
        reservation: { updateMany: async () => ({}) },
        auditEntry: {
          findFirst: async () => null,
          create: async (args: any) => {
            if (args.data.action === 'PLOT_PRICE_CHANGED') {
              priceChangeAuditCreated = true;
            }
            return { id: 'audit-entry' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const res: any = await service.approveRequest('req-102', superAdminSession);
      assert.ok(res);
      assert.match(res.bookingId, /^book-/);
      assert.equal(plotPriceUpdated, false, 'Plot.price should NOT be touched when price matches');
      assert.equal(priceChangeAuditCreated, false, 'PLOT_PRICE_CHANGED audit should NOT be created when price matches');
    });

    test('BookingRequestsService: createRequest populates direct fields on BookingRequest record', async () => {
      let createdData: any = null;

      const mockPlot = {
        id: 'plot-105',
        plotNumber: '105',
        price: 6000000,
        status: 'available',
        blockId: 'block-1',
      };

      const mockTx: any = {
        $queryRaw: async () => [mockPlot],
        plot: {
          findUnique: async () => mockPlot,
          update: async () => mockPlot,
        },
        plotLock: {
          findFirst: async () => null,
          create: async () => ({ id: 'lock-1' }),
        },
        bookingRequest: {
          findFirst: async () => null,
          create: async (args: any) => {
            createdData = args.data;
            return { id: 'req-direct-fields', ...args.data };
          },
        },
        auditEntry: {
          create: async () => ({ id: 'audit-1' }),
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const subAdminSession = {
        adminId: 'sub-admin-1',
        username: 'manager_ali',
        role: 'sub_admin',
        permissions: { can_book: true },
        assignedBlocks: ['block-1'],
      };

      const dto: any = {
        plotId: 'plot-105',
        customerName: 'Direct Field Customer',
        phone: '03009998877',
        city: 'Abbottabad',
        price: 5800000,
        priceChangeReason: 'Approved early-bird incentive',
      };

      const res: any = await service.createRequest(dto, subAdminSession);
      assert.ok(res);
      assert.equal(createdData.officialPriceAtSubmission, 6000000);
      assert.equal(createdData.proposedPrice, 5800000);
      assert.equal(createdData.priceChangeReason, 'Approved early-bird incentive');
    });

    test('BookingRequestsService: approveRequest rejects price modification when paid plot payments exist (CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS)', async () => {
      const mockReq = {
        id: 'req-paid',
        plotId: 'plot-paid',
        status: 'pending',
        price: 4500000, // Differs from 5000000
        officialPriceAtSubmission: 5000000,
        proposedPrice: 4500000,
        priceChangeReason: 'Executive discount',
        applicantName: 'Paid Customer',
        phone: '03001234567',
        city: 'Abbottabad',
      };

      const mockPlot = {
        id: 'plot-paid',
        plotNumber: '202',
        price: 5000000,
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        paymentRecord: {
          findMany: async () => [
            {
              id: 'paid-rec-1',
              feeType: 'plot_downpayment',
              paidAmount: 500000,
              status: 'paid',
            },
          ],
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      await assert.rejects(
        async () => {
          await service.approveRequest('req-paid', superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS');
          return true;
        }
      );
    });

    test('BookingRequestsService: approveRequest is idempotent and returns existing booking without re-creating', async () => {
      const mockApprovedReq = {
        id: 'req-already-approved',
        plotId: 'plot-already',
        status: 'approved',
        bookingId: 'booking-existing-123',
        price: 5000000,
      };

      const mockPlot = {
        id: 'plot-already',
        plotNumber: '303',
        price: 5000000,
      };

      let bookingCreateCalled = false;

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockApprovedReq];
          return [];
        },
        plot: {
          findUnique: async () => mockPlot,
        },
        booking: {
          create: async () => {
            bookingCreateCalled = true;
            return { id: 'duplicate-booking' };
          },
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const res: any = await service.approveRequest('req-already-approved', superAdminSession);
      assert.ok(res.alreadyApproved, 'Response must indicate alreadyApproved');
      assert.equal(res.bookingId, 'booking-existing-123');
      assert.equal(bookingCreateCalled, false, 'No new booking should be created on idempotent approval');
    });

    test('BookingRequestsService: approveRequest allows valid audit fallback when direct column is null', async () => {
      let plotPriceUpdatedTo: number | null = null;
      let bookingCreated: any = null;

      const mockReq = {
        id: 'req-audit-fallback',
        plotId: 'plot-101',
        status: 'pending',
        price: 4500000,
        officialPriceAtSubmission: null, // Direct column is null (e.g. historical request)
        proposedPrice: null,
        priceChangeReason: null,
        applicantName: 'Audit Fallback Buyer',
        phone: '03001234567',
        city: 'Abbottabad',
      };

      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        plot: {
          update: async (args: any) => {
            plotPriceUpdatedTo = Number(args.data.price);
            return { ...mockPlot, price: args.data.price };
          },
          updateMany: async () => ({ count: 1 }),
        },
        plotStatusHistory: {
          create: async () => ({ id: 'hist-fb' }),
        },
        paymentRecord: {
          findMany: async () => [],
        },
        bookingRequest: {
          update: async () => ({ ...mockReq, status: 'approved' }),
        },
        customer: {
          findFirst: async () => null,
          findUnique: async () => null,
          create: async () => ({ id: 'cust-fb', fullName: 'Audit Fallback Buyer', registrationStatus: 'minimal' }),
        },
        booking: {
          findFirst: async () => null,
          create: async (args: any) => {
            bookingCreated = args.data;
            return { id: 'booking-fb', ...args.data };
          },
        },
        payment: { create: async () => ({ id: 'pay-fb' }) },
        plotLock: { deleteMany: async () => ({}) },
        reservation: { updateMany: async () => ({}) },
        auditEntry: {
          findFirst: async () => ({
            id: 'audit-orig',
            oldValue: { officialPriceAtSubmission: 5000000 },
            newValue: { proposedPrice: 4500000, priceChangeReason: 'Historical valid discount reason' },
          }),
          create: async () => ({ id: 'audit-entry' }),
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const res: any = await service.approveRequest('req-audit-fallback', superAdminSession);
      assert.ok(res);
      assert.match(res.bookingId, /^book-/);
      assert.equal(plotPriceUpdatedTo, 4500000);
      assert.ok(bookingCreated);
    });

    test('BookingRequestsService: approveRequest rejects with UNVERIFIABLE_BASELINE (409) when historical baseline is missing from both column and audit', async () => {
      const mockReq = {
        id: 'req-no-baseline',
        plotId: 'plot-101',
        status: 'pending',
        price: 4500000,
        officialPriceAtSubmission: null,
        proposedPrice: null,
        priceChangeReason: null,
        applicantName: 'No Baseline Buyer',
        phone: '03001234567',
        city: 'Abbottabad',
      };

      const mockPlot = {
        id: 'plot-101',
        plotNumber: '101',
        price: 5000000,
        status: 'available',
      };

      const mockTx: any = {
        $queryRaw: async (strings: any, ...values: any[]) => {
          const text = Array.isArray(strings) ? strings.join('?') : String(strings);
          if (text.includes('"BookingRequest"')) return [mockReq];
          if (text.includes('"Plot"')) return [mockPlot];
          return [];
        },
        auditEntry: {
          findFirst: async () => null, // No audit entry either!
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      await assert.rejects(
        async () => {
          await service.approveRequest('req-no-baseline', superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictException);
          const resp: any = err.getResponse();
          assert.equal(resp.error, 'UNVERIFIABLE_BASELINE');
          assert.match(resp.message, /could not be verified from record or audit trail/);
          return true;
        }
      );
    });

    test('BookingRequestsService: getMyRequests and getAllRequests return null (not current Plot.price) when historical baseline is unrecorded', async () => {
      const mockReq = {
        id: 'req-legacy-no-base',
        plotId: 'plot-101',
        status: 'pending',
        price: 4500000,
        officialPriceAtSubmission: null,
        proposedPrice: 4500000,
        priceChangeReason: null,
        applicantName: 'Legacy Buyer',
        phone: '03001234567',
        city: 'Abbottabad',
        blockId: 'block-1',
        plot: {
          id: 'plot-101',
          plotNumber: '101',
          size: '1 Kanal',
          price: 5000000,
          blockId: 'block-1',
          status: 'available',
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockTx: any = {
        bookingRequest: {
          findMany: async () => [mockReq],
          count: async () => 1,
        },
        auditEntry: {
          findMany: async () => [], // No creation audit
        },
      };

      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      };

      const service = new BookingRequestsService(mockPrisma, mockRealtime);

      const superAdminSession = {
        adminId: 'super-admin-1',
        username: 'secretary',
        role: 'super_admin',
        permissions: {},
      };

      const allRes: any = await service.getAllRequests(superAdminSession, {});
      assert.ok(allRes.ok);
      assert.equal(allRes.requests.length, 1);
      assert.equal(
        allRes.requests[0].officialPriceAtSubmission,
        null,
        'Must return null when baseline is unrecorded, NOT today plot.price'
      );

      const myRes: any = await service.getMyRequests(superAdminSession, {});
      assert.ok(myRes.ok);
      assert.equal(myRes.requests.length, 1);
      assert.equal(
        myRes.requests[0].officialPriceAtSubmission,
        null,
        'Must return null when baseline is unrecorded, NOT today plot.price'
      );
    });
  });
});
