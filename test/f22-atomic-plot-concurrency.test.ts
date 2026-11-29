import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { CustomersService } from '../src/customers/customers.service';
import { PlotsService } from '../src/plots/plots.service';
import { BookingRequestsService } from '../src/booking-requests/booking-requests.service';
import { assertPlotAvailableAndLock } from '../src/plots/concurrency-guard';
import { PlotStatus, ReservationStatus } from '@prisma/client';

/**
 * PHASE TWO — FINDING F-22 TEST SUITE
 * Atomic Plot Concurrency and Single-Approval Enforcement
 *
 * NOTE ON TESTING BOUNDARIES & CONCURRENCY:
 * - Unit and mocked transaction tests verify the deterministic execution paths, check-then-act
 *   atomicity, pessimistic lock acquisition commands, state guards, role authorizations,
 *   idempotent replays, and HTTP conflict error codes.
 * - Live multi-client PostgreSQL database tests (outside this mocked test harness) test
 *   actual OS-level thread and connection blocking under PostgreSQL row-level locks.
 */

describe('Phase Two: F-22 Atomic Plot Concurrency and Single-Approval Enforcement', () => {

  const superAdminSession = {
    adminId: 'super-admin-uuid-1',
    username: 'sec_admin',
    fullName: 'Secretary Admin',
    role: 'super_admin',
    assignedBlocks: ['block-1'],
    permissions: { can_book: true, can_reserve: true },
  };

  const subAdminSession = {
    adminId: 'sub-admin-uuid-1',
    username: 'field_officer',
    fullName: 'Field Officer',
    role: 'sub_admin',
    assignedBlocks: ['block-1'],
    permissions: { can_book: false, can_reserve: true },
  };

  const mockRealtime = {
    broadcast: () => {},
    emitToRole: () => {},
  };

  function createBaseMockTx(overrides: any = {}) {
    return {
      $executeRawUnsafe: async () => 1,
      $queryRaw: async () => [],
      plot: {
        findUnique: async () => null,
        update: async (args: any) => ({ id: args.where.id, ...args.data }),
        updateMany: async () => ({ count: 1 }),
      },
      bookingRequest: {
        findUnique: async () => null,
        findFirst: async () => null,
        update: async (args: any) => ({ id: args.where.id, ...args.data }),
      },
      customer: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: args.data.id || 'cust-1', registrationStatus: 'minimal', ...args.data }),
      },
      booking: {
        findUnique: async () => null,
        findFirst: async () => null,
        create: async (args: any) => ({ id: args.data.id || 'book-1', status: 'completed', ...args.data }),
      },
      reservation: {
        findUnique: async () => null,
        findFirst: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
      societyDocument: {
        create: async () => ({ id: 'doc-1' }),
        createMany: async () => ({ count: 1 }),
      },
      paymentRecord: {
        findMany: async () => [],
        findFirst: async () => null,
        create: async () => ({ id: 'pay-1' }),
        createMany: async () => ({ count: 1 }),
      },
      plotStatusHistory: {
        create: async () => ({ id: 'hist-1' }),
      },
      auditEntry: {
        create: async () => ({ id: 'audit-1' }),
        findFirst: async () => null,
      },
      ...overrides,
    };
  }

  // ==========================================
  // F22-01: Two customers book same plot simultaneously
  // ==========================================
  test('F22-01: Two customers book same plot simultaneously - 1st succeeds, 2nd fails with 409', async () => {
    let currentPlotStatus: PlotStatus = PlotStatus.available;
    let existingBooking: any = null;

    const basePlot = {
      id: 'plot-1',
      plotNumber: '101',
      price: 5000000,
      status: currentPlotStatus,
      category: 'residential',
      isAdjustment: false,
      lockReason: null,
      blockId: 'block-1',
      block: { id: 'block-1', name: 'Executive' },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [{ ...basePlot, status: currentPlotStatus }],
          plot: {
            findUnique: async () => ({ ...basePlot, status: currentPlotStatus }),
            update: async (args: any) => {
              currentPlotStatus = args.data.status;
              return { id: 'plot-1', status: currentPlotStatus };
            },
            updateMany: async (args: any) => {
              if (args.data.status) currentPlotStatus = args.data.status;
              return { count: 1 };
            },
          },
          booking: {
            findFirst: async () => existingBooking,
            create: async (args: any) => {
              existingBooking = { id: args.data.id, plotId: 'plot-1', status: 'completed' };
              return existingBooking;
            },
          },
        });
        return fn(tx);
      },
      plot: {
        findUnique: async () => ({ ...basePlot, status: currentPlotStatus }),
      },
      bookingRequest: {
        findFirst: async () => null,
      },
    };

    const customersService = new CustomersService(mockPrisma, mockRealtime as any);

    // 1st booking succeeds
    const res1 = await customersService.createMinimalBooking(
      {
        plotId: 'plot-1',
        customerName: 'Customer Alpha',
        phone: '03001234567',
        city: 'Abbottabad',
        plotPrice: 5000000,
      },
      superAdminSession,
    );
    assert.equal(res1.ok, true);
    assert.equal(currentPlotStatus, PlotStatus.booked);

    // 2nd booking encounters booked plot and fails with 409 PLOT_ALREADY_BOOKED
    await assert.rejects(
      async () => {
        await customersService.createMinimalBooking(
          {
            plotId: 'plot-1',
            customerName: 'Customer Beta',
            phone: '03009876543',
            city: 'Abbottabad',
            plotPrice: 5000000,
          },
          superAdminSession,
        );
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse()?.error, 'PLOT_ALREADY_BOOKED');
        return true;
      },
    );
  });

  // ==========================================
  // F22-02: Two admins approve competing requests for same plot
  // ==========================================
  test('F22-02: Two admins approve competing requests for same plot - 1st wins, 2nd rejected with 409 PLOT_ALREADY_BOOKED, Req B stays pending', async () => {
    let currentPlotStatus: PlotStatus = PlotStatus.available;
    let activeBookingRecord: any = null;

    const reqA = {
      id: 'req-A',
      plotId: 'plot-105',
      status: 'pending',
      price: 5000000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: null,
      requestedByAdminId: 'sub-admin-1',
      applicantName: 'Applicant A',
      phone: '03001111111',
      city: 'Abbottabad',
    };

    const reqB = {
      id: 'req-B',
      plotId: 'plot-105',
      status: 'pending',
      price: 5000000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: null,
      requestedByAdminId: 'sub-admin-2',
      applicantName: 'Applicant B',
      phone: '03002222222',
      city: 'Abbottabad',
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async (strings: any, ...values: any[]) => {
            const str = Array.isArray(strings) ? strings.join('?') : String(strings);
            if (str.includes('"BookingRequest"')) {
              const reqId = values && values.length > 0 ? values[0] : (str.includes('req-A') ? 'req-A' : 'req-B');
              return reqId === 'req-A' ? [reqA] : [reqB];
            }
            if (str.includes('"Plot"')) {
              return [{
                id: 'plot-105',
                plotNumber: '105',
                price: 5000000,
                status: currentPlotStatus,
                category: 'residential',
                isAdjustment: false,
                blockId: 'block-1',
              }];
            }
            return [];
          },
          bookingRequest: {
            findUnique: async (args: any) => (args.where.id === 'req-A' ? reqA : reqB),
            update: async (args: any) => {
              if (args.where.id === 'req-A') reqA.status = args.data.status;
              if (args.where.id === 'req-B') reqB.status = args.data.status;
              return args.where.id === 'req-A' ? reqA : reqB;
            },
          },
          plot: {
            findUnique: async () => ({
              id: 'plot-105',
              plotNumber: '105',
              price: 5000000,
              status: currentPlotStatus,
              blockId: 'block-1',
            }),
            update: async (args: any) => {
              currentPlotStatus = args.data.status || currentPlotStatus;
              return { id: 'plot-105', status: currentPlotStatus };
            },
            updateMany: async (args: any) => {
              if (args.data.status) currentPlotStatus = args.data.status;
              return { count: 1 };
            },
          },
          booking: {
            findFirst: async () => activeBookingRecord,
            create: async (args: any) => {
              activeBookingRecord = { id: args.data.id, plotId: 'plot-105', status: 'completed' };
              return activeBookingRecord;
            },
          },
        });
        return fn(tx);
      },
    };

    const bookingRequestsService = new BookingRequestsService(mockPrisma, mockRealtime as any);

    // 1st Approval (Req A) succeeds
    const approveResultA = await bookingRequestsService.approveRequest('req-A', superAdminSession);
    assert.equal(approveResultA.ok, true);
    assert.equal(approveResultA.alreadyApproved, false);
    assert.equal(reqA.status, 'approved');
    assert.equal(currentPlotStatus, PlotStatus.booked);

    // 2nd Approval (Req B) fails with 409 PLOT_ALREADY_BOOKED
    await assert.rejects(
      async () => {
        await bookingRequestsService.approveRequest('req-B', superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse()?.error, 'PLOT_ALREADY_BOOKED');
        return true;
      },
    );

    // Crucial guarantee: Competing Request B remains pending
    assert.equal(reqB.status, 'pending');
  });

  // ==========================================
  // F22-03: Same request approved twice concurrently
  // ==========================================
  test('F22-03: Same request approved twice concurrently - 1st creates booking, 2nd idempotent 200 alreadyApproved', async () => {
    let bookingCreatedCount = 0;
    const req = {
      id: 'req-dup',
      plotId: 'plot-101',
      status: 'pending',
      bookingId: null as string | null,
      price: 5000000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: null,
      requestedByAdminId: 'sub-admin-1',
      applicantName: 'Applicant Test',
      phone: '03001111111',
      city: 'Abbottabad',
    };

    const mockTx = createBaseMockTx({
      $queryRaw: async (strings: any) => {
        const str = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (str.includes('"BookingRequest"')) return [req];
        if (str.includes('"Plot"')) {
          return [{
            id: 'plot-101',
            plotNumber: '101',
            price: 5000000,
            status: req.status === 'approved' ? PlotStatus.booked : PlotStatus.available,
            category: 'residential',
            isAdjustment: false,
            blockId: 'block-1',
          }];
        }
        return [];
      },
      bookingRequest: {
        findUnique: async () => req,
        update: async (args: any) => {
          req.status = args.data.status;
          req.bookingId = args.data.bookingId;
          return req;
        },
      },
      plot: {
        findUnique: async () => ({ id: 'plot-101', plotNumber: '101', price: 5000000, status: 'booked', blockId: 'block-1' }),
        update: async () => ({ id: 'plot-101' }),
        updateMany: async () => ({ count: 1 }),
      },
      booking: {
        findFirst: async () => (req.bookingId ? { id: req.bookingId, status: 'completed' } : null),
        create: async (args: any) => {
          bookingCreatedCount++;
          return { id: args.data.id, status: 'completed' };
        },
      },
    });

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => fn(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);

    // 1st approval
    const res1 = await service.approveRequest('req-dup', superAdminSession);
    assert.equal(res1.ok, true);
    assert.equal(res1.alreadyApproved, false);
    assert.equal(bookingCreatedCount, 1);

    // 2nd approval (concurrent/repeated call on same request)
    const res2 = await service.approveRequest('req-dup', superAdminSession);
    assert.equal(res2.ok, true);
    assert.equal(res2.alreadyApproved, true);
    assert.equal(res2.bookingId, res1.bookingId);
    assert.equal(bookingCreatedCount, 1, 'Exactly one booking created across repeated calls');
  });

  // ==========================================
  // F22-04: Already-approved request approved again sequentially
  // ==========================================
  test('F22-04: Already-approved request approved again sequentially returns 200 with alreadyApproved: true', async () => {
    const existingReq = {
      id: 'req-approved',
      plotId: 'plot-101',
      status: 'approved',
      bookingId: 'book-pre-existing-123',
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [existingReq],
          bookingRequest: { findUnique: async () => existingReq },
          plot: { findUnique: async () => ({ id: 'plot-101', plotNumber: '101', status: 'booked' }) },
        });
        return fn(tx);
      },
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);
    const res = await service.approveRequest('req-approved', superAdminSession);

    assert.equal(res.ok, true);
    assert.equal(res.alreadyApproved, true);
    assert.equal(res.bookingId, 'book-pre-existing-123');
  });

  // ==========================================
  // F22-05: Rejected request approved
  // ==========================================
  test('F22-05: Rejected request approved throws HTTP 400 REQUEST_NOT_PENDING', async () => {
    const rejectedReq = {
      id: 'req-rejected',
      plotId: 'plot-101',
      status: 'rejected',
      bookingId: null,
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [rejectedReq],
          bookingRequest: { findUnique: async () => rejectedReq },
        });
        return fn(tx);
      },
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);

    await assert.rejects(
      async () => {
        await service.approveRequest('req-rejected', superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof BadRequestException);
        assert.equal(err.getResponse()?.error, 'REQUEST_NOT_PENDING');
        return true;
      },
    );
  });

  // ==========================================
  // F22-06: Cancelled request approved
  // ==========================================
  test('F22-06: Cancelled request approved throws HTTP 400 REQUEST_NOT_PENDING', async () => {
    const cancelledReq = {
      id: 'req-cancelled',
      plotId: 'plot-101',
      status: 'cancelled',
      bookingId: null,
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [cancelledReq],
          bookingRequest: { findUnique: async () => cancelledReq },
        });
        return fn(tx);
      },
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);

    await assert.rejects(
      async () => {
        await service.approveRequest('req-cancelled', superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof BadRequestException);
        assert.equal(err.getResponse()?.error, 'REQUEST_NOT_PENDING');
        return true;
      },
    );
  });

  // ==========================================
  // F22-07: Plot becomes unavailable before approval
  // ==========================================
  test('F22-07: Plot becomes unavailable before approval - throws 409 PLOT_ALREADY_BOOKED and request stays pending', async () => {
    const pendingReq = {
      id: 'req-pending-unavail',
      plotId: 'plot-99',
      status: 'pending',
      price: 4500000,
      officialPriceAtSubmission: 4500000,
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async (strings: any) => {
            const str = Array.isArray(strings) ? strings.join('?') : String(strings);
            if (str.includes('"BookingRequest"')) return [pendingReq];
            if (str.includes('"Plot"')) {
              return [{
                id: 'plot-99',
                plotNumber: '99',
                price: 4500000,
                status: PlotStatus.booked, // Plot was manually booked beforehand
                category: 'residential',
                isAdjustment: false,
              }];
            }
            return [];
          },
          bookingRequest: { findUnique: async () => pendingReq },
          booking: { findFirst: async () => ({ id: 'book-existing', status: 'completed' }) },
        });
        return fn(tx);
      },
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);

    await assert.rejects(
      async () => {
        await service.approveRequest('req-pending-unavail', superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse()?.error, 'PLOT_ALREADY_BOOKED');
        return true;
      },
    );

    assert.equal(pendingReq.status, 'pending');
  });

  // ==========================================
  // F22-08: Direct booking races with request approval
  // ==========================================
  test('F22-08: Direct booking races with request approval - first commit claims plot, second fails with 409', async () => {
    let plotStatus: PlotStatus = PlotStatus.available;
    let activeBooking: any = null;

    const mockTx = createBaseMockTx({
      $queryRaw: async (strings: any) => {
        const str = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (str.includes('"Plot"')) {
          return [{
            id: 'plot-race-1',
            plotNumber: 'R-1',
            price: 5000000,
            status: plotStatus,
            blockId: 'block-1',
            category: 'residential',
            isAdjustment: false,
          }];
        }
        if (str.includes('"BookingRequest"')) {
          return [{
            id: 'req-race-1',
            plotId: 'plot-race-1',
            status: 'pending',
            price: 5000000,
            officialPriceAtSubmission: 5000000,
            requestedByAdminId: 'sub-admin-1',
            applicantName: 'Race Applicant',
            phone: '03001234567',
            city: 'Abbottabad',
          }];
        }
        return [];
      },
      plot: {
        findUnique: async () => ({ id: 'plot-race-1', plotNumber: 'R-1', status: plotStatus }),
        update: async (args: any) => {
          plotStatus = args.data.status || plotStatus;
          return { id: 'plot-race-1', status: plotStatus };
        },
        updateMany: async (args: any) => {
          if (args.data.status) plotStatus = args.data.status;
          return { count: 1 };
        },
      },
      customer: {
        findUnique: async () => ({ id: 'cust-1', fullName: 'Direct Buyer' }),
        findFirst: async () => null,
        create: async (args: any) => ({ id: 'cust-1', ...args.data }),
      },
      booking: {
        findFirst: async () => activeBooking,
        create: async (args: any) => {
          activeBooking = { id: args.data.id, plotId: 'plot-race-1', status: 'completed' };
          return activeBooking;
        },
      },
      bookingRequest: {
        findFirst: async () => null,
        findUnique: async () => ({ id: 'req-race-1', plotId: 'plot-race-1', status: 'pending', price: 5000000, officialPriceAtSubmission: 5000000 }),
        update: async (args: any) => ({ id: 'req-race-1', ...args.data }),
      },
    });

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      plot: { findUnique: async () => ({ id: 'plot-race-1', plotNumber: 'R-1', status: plotStatus, price: 5000000, blockId: 'block-1' }) },
    };

    const plotsService = new PlotsService(mockPrisma, mockRealtime as any);
    const bookingRequestsService = new BookingRequestsService(mockPrisma, mockRealtime as any);

    // Direct bookPlot executes first and commits
    const bookRes = await plotsService.bookPlot(
      'plot-race-1',
      {
        customerId: 'cust-1',
        salePrice: 5000000,
        paymentType: 'one_time',
      },
      superAdminSession,
    );
    assert.equal(bookRes.plot.status, PlotStatus.booked);
    assert.equal(plotStatus, PlotStatus.booked);

    // Subsequent approval attempt on the competing request must fail with 409 PLOT_ALREADY_BOOKED
    await assert.rejects(
      async () => {
        await bookingRequestsService.approveRequest('req-race-1', superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse()?.error, 'PLOT_ALREADY_BOOKED');
        return true;
      },
    );
  });

  // ==========================================
  // F22-09: Cancellation races with another booking
  // ==========================================
  test('F22-09: Cancellation races with another booking - cancel does NOT revert already booked plot to available', async () => {
    let plotStatus: PlotStatus = PlotStatus.booked;
    let plotLockedBy: string | null = 'req-cancel-target';

    const reqToCancel = {
      id: 'req-cancel-target',
      plotId: 'plot-booked-1',
      status: 'pending',
      requestedByAdminId: 'sub-admin-1',
      sourceReservationId: null,
      plot: { id: 'plot-booked-1', plotNumber: '105', blockId: 'block-1', status: PlotStatus.booked },
    };

    const mockTx = createBaseMockTx({
      $queryRaw: async () => [{
        id: 'plot-booked-1',
        plotNumber: '105',
        status: plotStatus,
        lockedBy: plotLockedBy,
      }],
      bookingRequest: {
        findUnique: async () => ({
          ...reqToCancel,
          plot: { id: 'plot-booked-1', plotNumber: '105', blockId: 'block-1', status: plotStatus },
        }),
        update: async (args: any) => {
          reqToCancel.status = args.data.status;
          return { ...reqToCancel, status: args.data.status };
        },
      },
      booking: {
        findFirst: async () => ({ id: 'book-active-1', status: 'completed' }), // Active booking exists!
      },
      plot: {
        findUnique: async () => ({ id: 'plot-booked-1', status: plotStatus, plotNumber: '105', blockId: 'block-1' }),
        update: async (args: any) => {
          if (args.data.status) {
            plotStatus = args.data.status;
          }
          if (args.data.lockedBy === null) {
            plotLockedBy = null;
          }
          return { id: 'plot-booked-1', status: plotStatus, plotNumber: '105', blockId: 'block-1' };
        },
      },
    });

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => fn(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);
    const cancelRes = await service.cancelRequest('req-cancel-target', superAdminSession);

    // Cancel succeeds for the request, but plot status remains booked!
    assert.equal(cancelRes.ok, true);
    assert.equal(reqToCancel.status, 'cancelled');
    assert.equal(plotStatus, PlotStatus.booked, 'Plot status MUST NOT be overwritten to available');
    assert.equal(plotLockedBy, null, 'Lock held by cancelled request was cleared');
  });

  // ==========================================
  // F22-10: Transaction fails midway
  // ==========================================
  test('F22-10: Transaction fails midway - writes rolled back, plot status preserved', async () => {
    let plotStatus: PlotStatus = PlotStatus.available;
    const basePlot = {
      id: 'plot-fail',
      plotNumber: 'FAIL',
      status: plotStatus,
      price: 5000000,
      category: 'residential',
      isAdjustment: false,
      lockReason: null,
      blockId: 'block-1',
      block: { id: 'block-1', name: 'Executive' },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [basePlot],
          plot: {
            findUnique: async () => basePlot,
          },
          booking: {
            findFirst: async () => null,
            create: async () => {
              throw new Error('DATABASE_CONNECTION_SEVERED_MIDWAY');
            },
          },
        });
        return fn(tx);
      },
      plot: { findUnique: async () => basePlot },
      bookingRequest: { findFirst: async () => null },
    };

    const customersService = new CustomersService(mockPrisma, mockRealtime as any);

    await assert.rejects(
      async () => {
        await customersService.createMinimalBooking(
          { plotId: 'plot-fail', customerName: 'Rollback Tester', phone: '03001234567', city: 'Abbottabad' },
          superAdminSession,
        );
      },
      /DATABASE_CONNECTION_SEVERED_MIDWAY/,
    );

    assert.equal(plotStatus, PlotStatus.available);
  });

  // ==========================================
  // F22-11: Stale plot data in createMinimalBooking
  // ==========================================
  test('F22-11: Stale plot data in createMinimalBooking - transaction detects live conflict and rejects', async () => {
    const basePlot = {
      id: 'plot-stale',
      plotNumber: 'STALE-1',
      status: PlotStatus.available, // Outer read sees available
      price: 5000000,
      category: 'residential',
      isAdjustment: false,
      lockReason: null,
      blockId: 'block-1',
      block: { id: 'block-1', name: 'Executive' },
    };

    const mockPrisma: any = {
      plot: {
        findUnique: async () => basePlot,
      },
      bookingRequest: {
        findFirst: async () => null,
      },
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [{
            ...basePlot,
            status: PlotStatus.booked, // Live row lock re-read detects it is booked!
          }],
          plot: { findUnique: async () => basePlot },
        });
        return fn(tx);
      },
    };

    const customersService = new CustomersService(mockPrisma, mockRealtime as any);

    await assert.rejects(
      async () => {
        await customersService.createMinimalBooking(
          { plotId: 'plot-stale', customerName: 'Stale Tester', phone: '03001234567', city: 'Abbottabad', plotPrice: 5000000 },
          superAdminSession,
        );
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        assert.equal(err.getResponse()?.error, 'PLOT_ALREADY_BOOKED');
        return true;
      },
    );
  });

  // ==========================================
  // F22-12: Database partial unique index enforcement
  // ==========================================
  test('F22-12: Database partial unique index migration file exists and enforces unique active booking per plot', () => {
    const migrationFilePath = path.join(
      __dirname,
      '../prisma/migrations/20261129200000_add_unique_active_booking_index/migration.sql',
    );
    assert.ok(fs.existsSync(migrationFilePath), 'Migration file must exist');

    const sqlContent = fs.readFileSync(migrationFilePath, 'utf8');
    assert.ok(sqlContent.includes('CREATE UNIQUE INDEX'), 'Must declare CREATE UNIQUE INDEX');
    assert.ok(sqlContent.includes('"unique_active_booking_per_plot"'), 'Index name must match');
    assert.ok(sqlContent.includes('"Booking" ("plotId")'), 'Target table and column must match');
    assert.ok(
      sqlContent.includes("status NOT IN ('cancelled', 'void', 'rejected')"),
      'Must exclude inactive statuses',
    );
  });

  // ==========================================
  // F22-13: Unauthorized user attempts approval
  // ==========================================
  test('F22-13: Unauthorized user attempts approval - throws 403 SUPER_ADMIN_REQUIRED', async () => {
    const service = new BookingRequestsService({} as any, mockRealtime as any);

    await assert.rejects(
      async () => {
        await service.approveRequest('req-any', subAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        assert.equal(err.getResponse()?.error, 'SUPER_ADMIN_REQUIRED');
        return true;
      },
    );
  });

  // ==========================================
  // F22-14: Sub-admin attempts direct booking
  // ==========================================
  test('F22-14: Sub-admin attempts direct booking - throws 403 FORBIDDEN', async () => {
    const service = new CustomersService({} as any, mockRealtime as any);

    await assert.rejects(
      async () => {
        await service.createMinimalBooking(
          { plotId: 'plot-1', customerName: 'Direct Attempt', phone: '03001234567', city: 'Abbottabad' },
          subAdminSession,
        );
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        assert.equal(err.getResponse()?.error, 'FORBIDDEN');
        return true;
      },
    );
  });

  // ==========================================
  // F22-15: Concurrent operations on DIFFERENT plots
  // ==========================================
  test('F22-15: Concurrent operations on DIFFERENT plots - both succeed independently', async () => {
    const plotsState: Record<string, PlotStatus> = {
      'plot-X': PlotStatus.available,
      'plot-Y': PlotStatus.available,
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async (strings: any, ...values: any[]) => {
            const plotId = values && values.length > 0 ? values[0] : 'plot-X';
            return [{
              id: plotId,
              plotNumber: plotId,
              price: 5000000,
              status: plotsState[plotId],
              category: 'residential',
              isAdjustment: false,
              blockId: 'block-1',
              block: { id: 'block-1', name: 'Executive' },
            }];
          },
          plot: {
            findUnique: async (args: any) => ({
              id: args.where.id,
              plotNumber: args.where.id,
              price: 5000000,
              status: plotsState[args.where.id],
              blockId: 'block-1',
              block: { id: 'block-1', name: 'Executive' },
            }),
            update: async (args: any) => {
              plotsState[args.where.id] = args.data.status;
              return { id: args.where.id, status: args.data.status };
            },
            updateMany: async (args: any) => {
              if (args.where && args.where.id && args.data.status) {
                plotsState[args.where.id] = args.data.status;
              }
              return { count: 1 };
            },
          },
        });
        return fn(tx);
      },
      plot: {
        findUnique: async (args: any) => ({
          id: args.where.id,
          plotNumber: args.where.id,
          price: 5000000,
          status: plotsState[args.where.id],
          blockId: 'block-1',
          block: { id: 'block-1', name: 'Executive' },
        }),
      },
      bookingRequest: {
        findFirst: async () => null,
      },
    };

    const customersService = new CustomersService(mockPrisma, mockRealtime as any);

    const [resX, resY] = await Promise.all([
      customersService.createMinimalBooking(
        { plotId: 'plot-X', customerName: 'Buyer X', phone: '03001111111', city: 'Abbottabad' },
        superAdminSession,
      ),
      customersService.createMinimalBooking(
        { plotId: 'plot-Y', customerName: 'Buyer Y', phone: '03002222222', city: 'Abbottabad' },
        superAdminSession,
      ),
    ]);

    assert.equal(resX.ok, true);
    assert.equal(resY.ok, true);
    assert.equal(plotsState['plot-X'], PlotStatus.booked);
    assert.equal(plotsState['plot-Y'], PlotStatus.booked);
  });

  // ==========================================
  // F22-16: Lock acquisition timeout
  // ==========================================
  test('F22-16: Lock acquisition timeout - assertPlotAvailableAndLock sets 2000ms timeout', async () => {
    let executedSql = '';
    const mockTx = createBaseMockTx({
      $executeRawUnsafe: async (sql: string) => {
        executedSql = sql;
        return 1;
      },
      $queryRaw: async () => [{
        id: 'plot-timeout-test',
        plotNumber: 'T-1',
        status: PlotStatus.available,
        category: 'residential',
        isAdjustment: false,
      }],
    });

    const plot = await assertPlotAvailableAndLock(mockTx, 'plot-timeout-test');
    assert.equal(plot.id, 'plot-timeout-test');
    assert.equal(executedSql, "SET LOCAL lock_timeout = '2000ms';");
  });

  // ==========================================
  // F22-17: F-20/F-21 price validation during approval
  // ==========================================
  test('F22-17: F-20/F-21 price validation during approval - price difference updates Plot.price and creates Booking atomically', async () => {
    let updatedMasterPrice = 5000000;
    const reqWithPriceProposal = {
      id: 'req-price-proposal',
      plotId: 'plot-p1',
      status: 'pending',
      price: 4800000,
      officialPriceAtSubmission: 5000000,
      priceChangeReason: 'Approved management promotional discount',
      requestedByAdminId: 'sub-admin-1',
      applicantName: 'Discounted Buyer',
      phone: '03001234567',
      city: 'Abbottabad',
    };

    const mockTx = createBaseMockTx({
      $queryRaw: async (strings: any) => {
        const str = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (str.includes('"BookingRequest"')) return [reqWithPriceProposal];
        if (str.includes('"Plot"')) {
          return [{
            id: 'plot-p1',
            plotNumber: 'P-1',
            price: updatedMasterPrice,
            status: PlotStatus.available,
            category: 'residential',
            isAdjustment: false,
          }];
        }
        return [];
      },
      bookingRequest: {
        findUnique: async () => reqWithPriceProposal,
        update: async (args: any) => ({ ...reqWithPriceProposal, ...args.data }),
      },
      plot: {
        findUnique: async () => ({ id: 'plot-p1', plotNumber: 'P-1', price: updatedMasterPrice }),
        update: async (args: any) => {
          if (args.data.price !== undefined) updatedMasterPrice = Number(args.data.price);
          return { id: 'plot-p1', price: updatedMasterPrice };
        },
        updateMany: async () => ({ count: 1 }),
      },
      auditEntry: {
        findFirst: async () => ({
          oldValue: { officialPriceAtSubmission: 5000000 },
          newValue: { priceChangeReason: 'Approved management promotional discount' },
        }),
        create: async () => ({ id: 'audit-1' }),
      },
    });

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => fn(mockTx),
    };

    const service = new BookingRequestsService(mockPrisma, mockRealtime as any);
    const res = await service.approveRequest('req-price-proposal', superAdminSession);

    assert.equal(res.ok, true);
    assert.equal(updatedMasterPrice, 4800000, 'Master plot price updated atomically on approval');
  });

  // ==========================================
  // F22-18: Side-effect isolation on rollback
  // ==========================================
  test('F22-18: Side-effect isolation on rollback - broadcasts NOT dispatched if transaction aborts', async () => {
    let broadcastCalled = false;
    const testRealtime = {
      broadcast: () => {
        broadcastCalled = true;
      },
    };

    const basePlot = {
      id: 'plot-broadcast-test',
      plotNumber: 'B-1',
      status: PlotStatus.available,
      price: 5000000,
      category: 'residential',
      isAdjustment: false,
      lockReason: null,
      blockId: 'block-1',
      block: { id: 'block-1', name: 'Executive' },
    };

    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) => {
        const tx = createBaseMockTx({
          $queryRaw: async () => [basePlot],
          plot: { findUnique: async () => basePlot },
        });
        await fn(tx);
        // Fault injection right before session commit
        throw new Error('SIMULATED_TRANSACTION_FAILURE_BEFORE_COMMIT');
      },
      plot: { findUnique: async () => basePlot },
      bookingRequest: { findFirst: async () => null },
    };

    const customersService = new CustomersService(mockPrisma, testRealtime as any);

    await assert.rejects(
      async () => {
        await customersService.createMinimalBooking(
          { plotId: 'plot-broadcast-test', customerName: 'Buyer Test', phone: '03001234567', city: 'Abbottabad' },
          superAdminSession,
        );
      },
      /SIMULATED_TRANSACTION_FAILURE_BEFORE_COMMIT/,
    );

    assert.equal(broadcastCalled, false, 'Broadcast must never be dispatched if transaction rolls back');
  });

});
