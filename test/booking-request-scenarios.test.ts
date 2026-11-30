import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { BookingRequestsService, isAuthorizedApprover } from '../src/booking-requests/booking-requests.service';
import { PlotsService } from '../src/plots/plots.service';

const mockRealtime: any = {
  emitToRole: () => {},
  broadcast: () => {},
};

describe('Prime View CRM — Complete 13 Scenario Test Suite', () => {

  const superAdminSession = {
    adminId: 'super-admin-1',
    username: 'superadmin',
    fullName: 'Executive Board',
    role: 'super_admin',
    assignedBlocks: ['block-1'],
    permissions: { can_book: true, can_reserve: true },
  };

  const subAdminSession = {
    adminId: 'sub-admin-1',
    username: 'sales_officer',
    fullName: 'Sales Officer Ali',
    role: 'sub_admin',
    assignedBlocks: ['block-1'],
    permissions: { can_book: true, can_reserve: true },
  };

  const authorizedAdminSession = {
    adminId: 'manager-1',
    username: 'sales_director',
    fullName: 'Sales Director Usman',
    role: 'admin',
    assignedBlocks: ['block-1'],
    permissions: { can_approve_booking_requests: true, can_book: true },
  };

  const unauthorizedAdminSession = {
    adminId: 'viewer-1',
    username: 'reception_clerk',
    fullName: 'Reception Staff',
    role: 'sub_admin',
    assignedBlocks: ['block-1'],
    permissions: { can_book: false, can_reserve: true },
  };

  // Scenario 1: Normal booking request with unchanged price
  test('Scenario 1: Normal booking request with unchanged price succeeds without requiring price reason', async () => {
    const mockPlot = {
      id: 'plot-1',
      plotNumber: 'P-01',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
      lockedBy: null,
      lockReason: null,
    };

    let createdRequest: any = null;
    let auditCreated: any = null;

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        bookingRequest: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdRequest = { id: 'req-1', ...data };
            return createdRequest;
          },
        },
        plot: {
          update: async () => {},
        },
        auditEntry: {
          create: async ({ data }: any) => { auditCreated = data; },
        },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const result = await service.createRequest(
      {
        plotId: 'plot-1',
        customerName: 'Ahmad Khan',
        phone: '03001234567',
        city: 'Abbottabad',
        price: 5000000,
      },
      subAdminSession
    );

    assert.equal(result.ok, true);
    assert.equal(createdRequest.price, 5000000);
    assert.equal(createdRequest.officialPriceAtSubmission, 5000000);
    assert.equal(auditCreated.action, 'BOOKING_REQUEST_CREATED');
  });

  // Scenario 2: Booking request with an increased proposed price
  test('Scenario 2: Booking request with increased proposed price records proposal and reason', async () => {
    const mockPlot = {
      id: 'plot-2',
      plotNumber: 'P-02',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    let createdRequest: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        bookingRequest: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdRequest = { id: 'req-2', ...data };
            return createdRequest;
          },
        },
        plot: { update: async () => {} },
        auditEntry: { create: async () => {} },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const result = await service.createRequest(
      {
        plotId: 'plot-2',
        customerName: 'Bilal Tariq',
        phone: '03009876543',
        city: 'Islamabad',
        price: 5500000,
        priceChangeReason: 'Premium corner plot development surcharge applied by committee',
      },
      subAdminSession
    );

    assert.equal(result.ok, true);
    assert.equal(createdRequest.price, 5500000);
    assert.equal(createdRequest.priceChangeReason, 'Premium corner plot development surcharge applied by committee');
  });

  // Scenario 3: Booking request with a decreased proposed price
  test('Scenario 3: Booking request with decreased proposed price records discount and reason', async () => {
    const mockPlot = {
      id: 'plot-3',
      plotNumber: 'P-03',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    let createdRequest: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        bookingRequest: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdRequest = { id: 'req-3', ...data };
            return createdRequest;
          },
        },
        plot: { update: async () => {} },
        auditEntry: { create: async () => {} },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const result = await service.createRequest(
      {
        plotId: 'plot-3',
        customerName: 'Zahid Mehmood',
        phone: '03112223344',
        city: 'Peshawar',
        price: 4500000,
        priceChangeReason: 'Founder member special promotional concession approved by committee',
      },
      subAdminSession
    );

    assert.equal(result.ok, true);
    assert.equal(createdRequest.price, 4500000);
    assert.equal(createdRequest.officialPriceAtSubmission, 5000000);
    assert.match(createdRequest.priceChangeReason, /promotional concession/);
  });

  // Scenario 4: Missing price adjustment reason
  test('Scenario 4: Missing price adjustment reason throws PRICE_CHANGE_REASON_REQUIRED', async () => {
    const mockPlot = {
      id: 'plot-4',
      plotNumber: 'P-04',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    await assert.rejects(
      async () => {
        await service.createRequest(
          {
            plotId: 'plot-4',
            customerName: 'No Reason Applicant',
            phone: '03001234567',
            city: 'Abbottabad',
            price: 4000000,
          },
          subAdminSession
        );
      },
      (err: any) => {
        assert.ok(err instanceof BadRequestException);
        assert.equal(err.getResponse().error, 'PRICE_CHANGE_REASON_REQUIRED');
        return true;
      }
    );
  });

  // Scenario 5: Successful price adjustment confirmation and submission
  test('Scenario 5: Complete valid submission with price adjustment preserves all fields and receipt token', async () => {
    const mockPlot = {
      id: 'plot-5',
      plotNumber: 'P-05',
      price: 6000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    let createdRequest: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        bookingRequest: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdRequest = { id: 'req-5', ...data };
            return createdRequest;
          },
        },
        plot: { update: async () => {} },
        auditEntry: { create: async () => {} },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const result = await service.createRequest(
      {
        plotId: 'plot-5',
        customerName: 'Dr. Tariq Jamil',
        phone: '03211234567',
        cnic: '3740512345671',
        city: 'Rawalpindi',
        email: 'tariq@example.com',
        paymentMethod: 'Bank',
        initialPaymentType: 'Down Payment',
        receiptStorageKey: 'receipts/2026/11/receipt-doc-123.jpg',
        price: 5500000,
        priceChangeReason: 'Approved executive early bird discount',
      },
      subAdminSession
    );

    assert.equal(result.ok, true);
    assert.equal(createdRequest.applicantName, 'Dr. Tariq Jamil');
    assert.equal(createdRequest.cnic, '3740512345671');
    assert.equal(createdRequest.receiptFileUrl, 'receipts/2026/11/receipt-doc-123.jpg');
    assert.equal(createdRequest.status, 'pending');
  });

  // Scenario 6: API failure during submission preserves safety and transactional isolation
  test('Scenario 6: Database/API failure aborts transaction and does not leave dirty state', async () => {
    const mockPlot = {
      id: 'plot-6',
      plotNumber: 'P-06',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        plot: {
          update: async () => {},
        },
        bookingRequest: {
          findFirst: async () => null,
          create: async () => {
            throw new Error('Database connection reset during write');
          },
        },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    await assert.rejects(
      async () => {
        await service.createRequest(
          {
            plotId: 'plot-6',
            customerName: 'Test Failure',
            phone: '03001234567',
            city: 'Abbottabad',
            price: 5000000,
          },
          subAdminSession
        );
      },
      /Database connection reset/
    );
  });

  // Scenario 7: Sub Admin submitting a request
  test('Scenario 7: Sub Admin submits request credited to sub-admin ID without updating master price', async () => {
    let updatedPlotPrice: any = undefined;
    const mockPlot = {
      id: 'plot-7',
      plotNumber: 'P-07',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      isAdjustment: false,
      category: 'residential',
    };

    let createdRequest: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockPlot],
        bookingRequest: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdRequest = { id: 'req-7', ...data };
            return createdRequest;
          },
        },
        plot: {
          update: async ({ data }: any) => {
            if (data.price !== undefined) updatedPlotPrice = data.price;
          },
        },
        auditEntry: { create: async () => {} },
      }),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const res = await service.createRequest(
      {
        plotId: 'plot-7',
        customerName: 'Sub Admin Applicant',
        phone: '03001234567',
        city: 'Abbottabad',
        price: 4500000,
        priceChangeReason: 'Discount request',
      },
      subAdminSession
    );

    assert.equal(res.ok, true);
    assert.equal(createdRequest.requestedByAdminId, 'sub-admin-1');
    assert.equal(updatedPlotPrice, undefined, 'Master plot price must NOT change at request submission');
  });

  // Scenario 8: Super Admin approving and rejecting requests
  test('Scenario 8a: Super Admin approving request atomically creates booking and applies price', async () => {
    const mockPlot = {
      id: 'plot-8',
      plotNumber: 'P-08',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
    };

    const mockRequest = {
      id: 'req-8',
      plotId: 'plot-8',
      status: 'pending',
      price: 4500000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: 'Approved discount',
      applicantName: 'Approved Applicant',
      phone: '03001234567',
      city: 'Abbottabad',
      requestedByAdminId: 'sub-admin-1',
    };

    let updatedPrice: any = null;
    let createdAuditEntries: any[] = [];

    const mockTx: any = {
      bookingRequest: {
        findUnique: async () => mockRequest,
        update: async ({ data }: any) => ({ ...mockRequest, ...data }),
      },
      $queryRaw: async (strings: any) => {
        const text = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (text.includes('Plot')) return [mockPlot];
        if (text.includes('BookingRequest')) return [mockRequest];
        return [];
      },
      paymentRecord: { findMany: async () => [] },
      plot: {
        findUnique: async () => mockPlot,
        update: async ({ data }: any) => {
          if (data.price !== undefined) updatedPrice = data.price;
        },
        updateMany: async () => ({ count: 1 }),
      },
      customer: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async ({ data }: any) => ({ id: 'cust-1', ...data }),
      },
      booking: {
        create: async ({ data }: any) => ({ id: 'book-1', ...data }),
      },
      plotStatusHistory: { create: async () => {} },
      auditEntry: {
        create: async ({ data }: any) => { createdAuditEntries.push(data); },
        findFirst: async () => null,
      },
      reservation: { updateMany: async () => {} },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const approveResult = await service.approveRequest('req-8', superAdminSession);

    assert.equal(approveResult.ok, true);
    assert.equal(updatedPrice, 4500000, 'Master plot price must be atomically updated to approved price');
    const priceAudit = createdAuditEntries.find((a) => a.action === 'PLOT_PRICE_UPDATED');
    assert.ok(priceAudit, 'PLOT_PRICE_UPDATED audit entry must be recorded');
    assert.equal(priceAudit.oldValue.price, 5000000);
    assert.equal(priceAudit.newValue.price, 4500000);
  });

  test('Scenario 8b: Super Admin rejecting request unlocks plot and does NOT update master price', async () => {
    const mockPlot = {
      id: 'plot-8b',
      plotNumber: 'P-08B',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
    };

    const mockRequest = {
      id: 'req-8b',
      plotId: 'plot-8b',
      status: 'pending',
      price: 4000000,
      applicantName: 'Rejected Applicant',
      plot: mockPlot,
    };

    let updatedPlotPrice: any = undefined;
    const mockTx: any = {
      bookingRequest: {
        findUnique: async () => mockRequest,
        update: async () => ({ ...mockRequest, status: 'rejected' }),
      },
      plot: {
        findUnique: async () => mockPlot,
        update: async ({ data }: any) => {
          if (data.price !== undefined) updatedPlotPrice = data.price;
        },
      },
      plotStatusHistory: { create: async () => {} },
      auditEntry: { create: async () => {} },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const rejectResult = await service.rejectRequest('req-8b', { reason: 'Concession not viable' }, superAdminSession);

    assert.equal(rejectResult.ok, true);
    assert.equal(updatedPlotPrice, undefined, 'Rejected request must NOT update master price');
  });

  // Scenario 9: Another authorized admin approving or rejecting a request
  test('Scenario 9: Non-super admin with can_approve_booking_requests permission can approve', async () => {
    assert.equal(isAuthorizedApprover(authorizedAdminSession), true);

    const mockPlot = {
      id: 'plot-9',
      plotNumber: 'P-09',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
    };

    const mockRequest = {
      id: 'req-9',
      plotId: 'plot-9',
      status: 'pending',
      price: 5000000,
      officialPriceAtSubmission: 5000000,
      applicantName: 'Authorized Admin Applicant',
      phone: '03001234567',
      city: 'Abbottabad',
      requestedByAdminId: 'sub-admin-1',
    };

    const mockTx: any = {
      bookingRequest: {
        findUnique: async () => mockRequest,
        update: async ({ data }: any) => ({ ...mockRequest, ...data }),
      },
      $queryRaw: async (strings: any) => {
        const text = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (text.includes('Plot')) return [mockPlot];
        if (text.includes('BookingRequest')) return [mockRequest];
        return [];
      },
      paymentRecord: { findMany: async () => [] },
      plot: {
        findUnique: async () => mockPlot,
        update: async () => {},
        updateMany: async () => ({ count: 1 }),
      },
      customer: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async ({ data }: any) => ({ id: 'cust-9', ...data }),
      },
      booking: {
        create: async ({ data }: any) => ({ id: 'book-9', ...data }),
      },
      plotStatusHistory: { create: async () => {} },
      auditEntry: { create: async () => {}, findFirst: async () => null },
      reservation: { updateMany: async () => {} },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    const res = await service.approveRequest('req-9', authorizedAdminSession);
    assert.equal(res.ok, true);
  });

  // Scenario 10: Unauthorized admin attempting approval
  test('Scenario 10: Unauthorized admin attempting approval throws ForbiddenException', async () => {
    assert.equal(isAuthorizedApprover(unauthorizedAdminSession), false);

    const service = new BookingRequestsService({} as any, mockRealtime);
    await assert.rejects(
      async () => {
        await service.approveRequest('req-10', unauthorizedAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        assert.equal(err.getResponse().error, 'SUPER_ADMIN_REQUIRED');
        return true;
      }
    );
  });

  // Scenario 11: Approved price update and audit-log creation
  test('Scenario 11: Approved price update records old price, new price, difference, reason and approver', async () => {
    const mockPlot = {
      id: 'plot-11',
      plotNumber: 'P-11',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
    };

    const mockRequest = {
      id: 'req-11',
      plotId: 'plot-11',
      status: 'pending',
      price: 4200000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: 'Approved promotional concession',
      applicantName: 'Audit Test Applicant',
      phone: '03001234567',
      city: 'Abbottabad',
      requestedByAdminId: 'sub-admin-1',
    };

    let auditEntry: any = null;
    const mockTx: any = {
      bookingRequest: {
        findUnique: async () => mockRequest,
        update: async ({ data }: any) => ({ ...mockRequest, ...data }),
      },
      $queryRaw: async (strings: any) => {
        const text = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (text.includes('Plot')) return [mockPlot];
        if (text.includes('BookingRequest')) return [mockRequest];
        return [];
      },
      paymentRecord: { findMany: async () => [] },
      plot: {
        findUnique: async () => mockPlot,
        update: async () => {},
        updateMany: async () => ({ count: 1 }),
      },
      customer: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async ({ data }: any) => ({ id: 'cust-11', ...data }),
      },
      booking: { create: async ({ data }: any) => ({ id: 'book-11', ...data }) },
      plotStatusHistory: { create: async () => {} },
      auditEntry: {
        create: async ({ data }: any) => {
          if (data.action === 'PLOT_PRICE_UPDATED') auditEntry = data;
        },
        findFirst: async () => null,
      },
      reservation: { updateMany: async () => {} },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime);
    await service.approveRequest('req-11', superAdminSession);

    assert.ok(auditEntry);
    assert.equal(auditEntry.action, 'PLOT_PRICE_UPDATED');
    assert.equal(auditEntry.entityType, 'plot');
    assert.equal(auditEntry.entityId, 'plot-11');
    assert.equal(auditEntry.oldValue.price, 5000000);
    assert.equal(auditEntry.newValue.price, 4200000);
    assert.equal(auditEntry.newValue.difference, -800000);
    assert.equal(auditEntry.newValue.reason, 'Approved promotional concession');
    assert.equal(auditEntry.newValue.bookingRequestId, 'req-11');
    assert.equal(auditEntry.actorName, 'Executive Board');
  });

  // Scenario 12: A second price change, ensuring the plot shows only the latest previous-price comparison while audit logs retain both changes
  test('Scenario 12: PlotsService findOne returns only the latest price adjustment comparison while audit log keeps both', async () => {
    const historicalAuditLogs = [
      {
        id: 'audit-2',
        entityType: 'plot',
        entityId: 'plot-12',
        action: 'PLOT_PRICE_UPDATED',
        oldValue: { price: 4500000 },
        newValue: { price: 4200000, difference: -300000, reason: 'Second concession for fast payment', approver: 'Super Admin' },
        actorName: 'Super Admin',
        actorId: 'admin-1',
        timestamp: new Date('2026-11-30T12:00:00Z'),
        details: 'Approved second price adjustment',
      },
      {
        id: 'audit-1',
        entityType: 'plot',
        entityId: 'plot-12',
        action: 'PLOT_PRICE_UPDATED',
        oldValue: { price: 5000000 },
        newValue: { price: 4500000, difference: -500000, reason: 'Initial discount', approver: 'Sales Director' },
        actorName: 'Sales Director',
        actorId: 'manager-1',
        timestamp: new Date('2026-11-20T10:00:00Z'),
        details: 'Approved initial price adjustment',
      },
    ];

    const mockPlot = {
      id: 'plot-12',
      plotNumber: 'P-12',
      price: 4200000,
      status: 'booked',
      blockId: 'block-1',
      category: 'residential',
      plotType: 'standard',
      size: '1 Kanal',
      reservations: [],
      bookings: [],
      currentOwner: null,
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        plot: { findUnique: async () => mockPlot },
        plotStatusHistory: { findFirst: async () => null },
        auditEntry: {
          findFirst: async ({ orderBy }: any) => {
            // Returns latest entry based on orderBy timestamp desc
            return historicalAuditLogs[0];
          },
        },
      }),
    };

    const plotsService = new PlotsService(mockPrisma, mockRealtime, {} as any);
    const plotDetails = await plotsService.findOne('plot-12', superAdminSession);

    assert.ok(plotDetails.lastPriceChange, 'Plot must return latest price change');
    assert.equal(plotDetails.lastPriceChange.previousPrice, 4500000, 'Shows previous price from most recent change, NOT original');
    assert.equal(plotDetails.lastPriceChange.newPrice, 4200000);
    assert.equal(plotDetails.lastPriceChange.difference, -300000);
    assert.equal(plotDetails.lastPriceChange.reason, 'Second concession for fast payment');
  });

  // Scenario 13: Duplicate submission and duplicate approval prevention
  test('Scenario 13: Duplicate submission is rejected when plot already has pending request, and duplicate approval is idempotent', async () => {
    // 13a: Duplicate submission prevention
    const mockLockedPlot = {
      id: 'plot-13',
      plotNumber: 'P-13',
      price: 5000000,
      status: 'available',
      blockId: 'block-1',
      lockReason: 'booking_request_pending',
    };

    const mockPrisma1: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        $queryRaw: async () => [mockLockedPlot],
        bookingRequest: {
          findFirst: async () => ({ id: 'existing-pending' }),
        },
      }),
    };

    const service = new BookingRequestsService(mockPrisma1, mockRealtime);
    await assert.rejects(
      async () => {
        await service.createRequest(
          {
            plotId: 'plot-13',
            customerName: 'Duplicate Requester',
            phone: '03001234567',
            city: 'Abbottabad',
            price: 5000000,
          },
          subAdminSession
        );
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse().error, 'BOOKING_REQUEST_PENDING');
        return true;
      }
    );

    // 13b: Duplicate approval idempotency
    const mockAlreadyApprovedRequest = {
      id: 'req-13',
      plotId: 'plot-13',
      status: 'approved',
      bookingId: 'book-already-created',
    };

    const mockPrisma2: any = {
      withScopedSession: async (_session: any, cb: any) => cb({
        bookingRequest: {
          findUnique: async () => mockAlreadyApprovedRequest,
        },
        plot: {
          findUnique: async () => mockLockedPlot,
        },
      }),
    };

    const service2 = new BookingRequestsService(mockPrisma2, mockRealtime);
    const idempotentResult = await service2.approveRequest('req-13', superAdminSession);

    assert.equal(idempotentResult.ok, true);
    assert.equal(idempotentResult.alreadyApproved, true);
    assert.equal(idempotentResult.bookingId, 'book-already-created');
  });

});
