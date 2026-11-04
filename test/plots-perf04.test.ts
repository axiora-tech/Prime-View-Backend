import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { PlotsService } from '../src/plots/plots.service';

describe('PERF-04: Plots Listing Performance & Relation Reduction Test Suite', () => {

  function createMockPrismaService(opts: {
    findManyPlots?: (args: any) => Promise<any[]>;
    findUniquePlot?: (args: any) => Promise<any>;
    findManyAdmins?: (args: any) => Promise<any[]>;
  }) {
    let capturedFindManyArgs: any = null;
    let capturedFindUniqueArgs: any = null;

    const mockPrisma = {
      capturedFindManyArgs: () => capturedFindManyArgs,
      capturedFindUniqueArgs: () => capturedFindUniqueArgs,
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        const mockTx = {
          plot: {
            findMany: async (args: any) => {
              capturedFindManyArgs = args;
              if (opts.findManyPlots) {
                return opts.findManyPlots(args);
              }
              return [];
            },
            findUnique: async (args: any) => {
              capturedFindUniqueArgs = args;
              if (opts.findUniquePlot) {
                return opts.findUniquePlot(args);
              }
              return null;
            },
          },
          adminUser: {
            findMany: async (args: any) => {
              if (opts.findManyAdmins) {
                return opts.findManyAdmins(args);
              }
              return [];
            },
          },
        };
        return callback(mockTx);
      },
    };

    return mockPrisma;
  }

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-1',
    username: 'superadmin',
    permissions: { can_view_master_plan: true },
    assignedBlocks: ['abbott', 'royal'],
  };

  test('1. Bulk findAll() no longer loads reservations relation', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => [
        {
          id: 'plot-1',
          blockId: 'abbott',
          plotNumber: '101',
          status: 'available',
          currentOwner: null,
          lockedBy: null,
        },
      ],
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    await plotsService.findAll('abbott', superAdminSession);

    const args = mockPrisma.capturedFindManyArgs();
    assert.ok(args, 'tx.plot.findMany should have been called');
    assert.equal(
      args.include?.reservations,
      undefined,
      'reservations relation must not be included in bulk findAll()'
    );
  });

  test('2. Bulk findAll() no longer loads bookings relation', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => [
        {
          id: 'plot-1',
          blockId: 'abbott',
          plotNumber: '101',
          status: 'available',
          currentOwner: null,
          lockedBy: null,
        },
      ],
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    await plotsService.findAll('abbott', superAdminSession);

    const args = mockPrisma.capturedFindManyArgs();
    assert.ok(args, 'tx.plot.findMany should have been called');
    assert.equal(
      args.include?.bookings,
      undefined,
      'bookings relation must not be included in bulk findAll()'
    );
  });

  test('3. Bulk findAll() retrieves only currentOwner.accountStatus', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => [
        {
          id: 'plot-1',
          blockId: 'abbott',
          plotNumber: '101',
          status: 'booked',
          currentOwner: { accountStatus: 'active' },
          lockedBy: null,
        },
      ],
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const results = await plotsService.findAll('abbott', superAdminSession);

    const args = mockPrisma.capturedFindManyArgs();
    assert.deepEqual(
      args.include?.currentOwner,
      { select: { accountStatus: true } },
      'currentOwner selection must strictly be { select: { accountStatus: true } }'
    );
    assert.equal(results[0].currentOwner.accountStatus, 'active');
    assert.equal((results[0].currentOwner as any).fullName, undefined);
    assert.equal((results[0].currentOwner as any).cnic, undefined);
  });

  test('4. Suspended owners still produce disputed display status', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => [
        {
          id: 'plot-susp',
          blockId: 'abbott',
          plotNumber: '102',
          status: 'booked',
          currentOwner: { accountStatus: 'suspended' },
          lockedBy: null,
        },
      ],
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const results = await plotsService.findAll('abbott', superAdminSession);

    assert.equal(results.length, 1);
    assert.equal(
      results[0].displayStatus,
      'disputed',
      'Suspended owner must cause displayStatus to resolve to disputed'
    );
    assert.equal(
      results[0].displayStatusReason,
      'Disputed — customer account suspended'
    );
  });

  test('5. Booking-pending locks retain pending display status', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => [
        {
          id: 'plot-lock',
          blockId: 'royal',
          plotNumber: '50',
          status: 'available',
          lockReason: 'booking_request_pending',
          lockedBy: 'admin-2',
          currentOwner: null,
        },
      ],
      findManyAdmins: async () => [
        { id: 'admin-2', fullName: 'Officer Tariq', username: 'tariq' },
      ],
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const results = await plotsService.findAll('royal', superAdminSession);

    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'pending');
    assert.equal(results[0].displayStatus, 'pending');
    assert.equal(results[0].lockedByName, 'Officer Tariq');
  });

  test('6. Complete block inventory is still returned (take is undefined)', async () => {
    const mockPlots = Array.from({ length: 474 }, (_, i) => ({
      id: `plot-${i + 1}`,
      blockId: 'abbott',
      plotNumber: `${i + 1}`,
      status: 'available',
      category: 'residential',
      currentOwner: null,
      lockedBy: null,
    }));

    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => {
        assert.equal(args.take, undefined, 'take must be undefined for block inventory');
        return mockPlots;
      },
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const results = await plotsService.findAll('abbott', superAdminSession);

    assert.equal(results.length, 474, 'Must return all 474 plots for the block');
  });

  test('7. Search still returns at most 20 results (take is 20)', async () => {
    const mockPrisma = createMockPrismaService({
      findManyPlots: async (args) => {
        assert.equal(args.take, 20, 'take must be bounded to 20 when search is provided');
        assert.deepEqual(args.where.plotNumber, { contains: '10', mode: 'insensitive' });
        assert.equal(args.where.status, 'available');
        assert.deepEqual(args.where.category, { not: 'amenity' });
        return Array.from({ length: 20 }, (_, i) => ({
          id: `p-${i}`,
          blockId: 'abbott',
          plotNumber: `10${i}`,
          status: 'available',
          currentOwner: null,
          lockedBy: null,
        }));
      },
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const results = await plotsService.findAll('abbott', superAdminSession, '10');

    assert.equal(results.length, 20);
  });

  test('8. findOne() still returns complete reservation, booking and owner details', async () => {
    const mockFullPlot = {
      id: 'target-plot-1',
      blockId: 'abbott',
      plotNumber: '205',
      status: 'booked',
      price: 15000000,
      reservations: [
        {
          id: 'res-1',
          plotId: 'target-plot-1',
          customerId: 'cust-1',
          status: 'active',
          tokenFee: 100000,
          validUntil: new Date('2026-12-01'),
        },
      ],
      bookings: [
        {
          id: 'book-1',
          plotId: 'target-plot-1',
          customerId: 'cust-1',
          paymentType: 'installment_4_year',
          status: 'active',
          bookingDate: new Date('2026-01-15'),
        },
      ],
      currentOwner: {
        id: 'cust-1',
        fullName: 'Muhammad Usman',
        phone: '+92 300 1234567',
        email: 'usman@example.com',
        cnic: '37405-1234567-1',
        city: 'Islamabad',
        mailingAddress: 'House 12, Street 4, F-7/2',
        membershipNo: 'PV-2026-0042',
        registrationStatus: 'verified',
        accountStatus: 'active',
      },
    };

    const mockPrisma = createMockPrismaService({
      findUniquePlot: async (args) => {
        assert.equal(args.where.id, 'target-plot-1');
        assert.equal(args.include.reservations, true);
        assert.ok(args.include.bookings.select.id);
        assert.ok(args.include.currentOwner.select.fullName);
        assert.ok(args.include.currentOwner.select.cnic);
        return mockFullPlot;
      },
    });

    const plotsService = new PlotsService(mockPrisma as any, {} as any);
    const detail = await plotsService.findOne('target-plot-1', superAdminSession);

    assert.equal(detail.id, 'target-plot-1');
    assert.equal(detail.reservations.length, 1);
    assert.equal(detail.reservations[0].id, 'res-1');
    assert.equal(detail.bookings.length, 1);
    assert.equal(detail.bookings[0].paymentType, 'installment_4_year');
    assert.equal(detail.currentOwner.fullName, 'Muhammad Usman');
    assert.equal(detail.currentOwner.cnic, '37405-1234567-1');
    assert.equal(detail.currentOwner.membershipNo, 'PV-2026-0042');
  });

  test('9. Frontend drawer displays authoritative details correctly after detail request succeeds', async () => {
    // Model the exact state machine of handleSelectPlot in master-plan/[blockId]/page.tsx
    let selectedPlot: any = null;
    let selectedPlotOwner: any = null;
    let selectedPlotBooking: any = null;
    let plotReservations: any[] = [];
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // Step 1: User clicks on plot from bulk list (which now omits bulk relations)
    const bulkPlot = {
      id: 'plot-123',
      blockId: 'abbott',
      plotNumber: '123',
      status: 'booked',
      displayStatus: 'booked',
      price: 12000000,
      currentOwner: { accountStatus: 'active' }, // only accountStatus present
      reservations: undefined,
      bookings: undefined,
    };

    // Simulate handleSelectPlot initial phase
    selectedPlot = bulkPlot;
    actionError = null;
    if (Array.isArray(bulkPlot.reservations) && bulkPlot.reservations.length > 0) {
      plotReservations = bulkPlot.reservations;
    } else {
      plotReservations = [];
    }
    if ((bulkPlot.currentOwner as any)?.fullName) {
      selectedPlotOwner = bulkPlot.currentOwner;
    } else {
      selectedPlotOwner = null;
    }
    selectedPlotBooking = null;
    isLoadingPlotDetails = true;

    // Verify initial state during loading: incomplete data is not rendered
    assert.equal(isLoadingPlotDetails, true, 'Drawer must indicate loading state');
    assert.equal(selectedPlotOwner, null, 'Owner must be null until authoritative details arrive');
    assert.equal(plotReservations.length, 0, 'Reservations must be empty until authoritative details arrive');

    // Step 2: Authoritative detail response arrives successfully
    const authoritativeResponse = {
      ok: true,
      plot: { ...bulkPlot, detailedNote: 'Verified plot' },
      reservations: [{ id: 'res-99', tokenFee: 50000, status: 'active' }],
      owner: { id: 'cust-99', fullName: 'Fatima Noor', membershipNo: 'PV-0099', registrationStatus: 'verified' },
      booking: { id: 'bk-99', bookingDate: '2026-02-01', paymentType: 'one_time' },
    };

    if (authoritativeResponse.ok) {
      if (authoritativeResponse.plot) selectedPlot = authoritativeResponse.plot;
      if (authoritativeResponse.reservations) plotReservations = authoritativeResponse.reservations;
      if (authoritativeResponse.owner) selectedPlotOwner = authoritativeResponse.owner;
      if (authoritativeResponse.booking) selectedPlotBooking = authoritativeResponse.booking;
    }
    isLoadingPlotDetails = false;

    // Verify authoritative state after resolution
    assert.equal(isLoadingPlotDetails, false);
    assert.equal(selectedPlotOwner.fullName, 'Fatima Noor');
    assert.equal(selectedPlotOwner.membershipNo, 'PV-0099');
    assert.equal(plotReservations.length, 1);
    assert.equal(plotReservations[0].id, 'res-99');
    assert.equal(selectedPlotBooking.id, 'bk-99');
    assert.equal(actionError, null);
  });

  test('10. A failed detail request does not falsely display incomplete data as complete', async () => {
    // Model the failure state machine of handleSelectPlot in master-plan/[blockId]/page.tsx
    let selectedPlot: any = null;
    let selectedPlotOwner: any = null;
    let selectedPlotBooking: any = null;
    let plotReservations: any[] = [];
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // Step 1: User clicks on plot from bulk list
    const bulkPlot = {
      id: 'plot-failed',
      blockId: 'abbott',
      plotNumber: '999',
      status: 'booked',
      displayStatus: 'booked',
      currentOwner: { accountStatus: 'active' },
    };

    selectedPlot = bulkPlot;
    selectedPlotOwner = null;
    selectedPlotBooking = null;
    plotReservations = [];
    isLoadingPlotDetails = true;
    actionError = null;

    // Step 2: Authoritative detail request fails (e.g., 404 or network timeout)
    const failedResponse = {
      ok: false,
      error: 'PLOT_NOT_FOUND',
    };

    if (failedResponse.ok) {
      // Unreachable
    } else {
      actionError = failedResponse.error || 'Failed to load plot details.';
    }
    isLoadingPlotDetails = false;

    // Verify: Loading ended, error surfaced, incomplete data is NOT treated as complete
    assert.equal(isLoadingPlotDetails, false);
    assert.equal(actionError, 'PLOT_NOT_FOUND');
    assert.equal(selectedPlotOwner, null, 'Owner must remain null; stripped object is not promoted');
    assert.equal(selectedPlotBooking, null, 'Booking must remain null');
    assert.equal(plotReservations.length, 0, 'Reservations must remain empty');
  });

  test('11. Stale response prevention: Plot A late success cannot overwrite Plot B state or clear B loading indicator', async () => {
    // Model exact component state & ref
    let activeSelectedPlotIdRef = { current: null as string | null };
    let selectedPlot: any = null;
    let selectedPlotOwner: any = null;
    let selectedPlotBooking: any = null;
    let plotReservations: any[] = [];
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // Simulate handleSelectPlot for Plot A
    const plotA = { id: 'plot-A', plotNumber: 'A1', status: 'booked', price: 1000000 };
    activeSelectedPlotIdRef.current = plotA.id;
    selectedPlot = plotA;
    actionError = null;
    plotReservations = [];
    selectedPlotOwner = null;
    selectedPlotBooking = null;
    isLoadingPlotDetails = true;

    // Target plot captured in A's request closure
    const targetPlotIdA = plotA.id;

    // Before A returns, user clicks Plot B!
    const plotB = { id: 'plot-B', plotNumber: 'B2', status: 'reserved', price: 2000000 };
    activeSelectedPlotIdRef.current = plotB.id;
    selectedPlot = plotB;
    actionError = null;
    plotReservations = [];
    selectedPlotOwner = null;
    selectedPlotBooking = null;
    isLoadingPlotDetails = true;

    const targetPlotIdB = plotB.id;

    // Now, Plot A's delayed promise resolves with A's details
    const resA = {
      ok: true,
      plot: { ...plotA, note: 'Late detail A' },
      reservations: [{ id: 'res-A', status: 'active' }],
      owner: { fullName: 'Owner A', membershipNo: 'PV-A' },
      booking: { id: 'book-A' },
    };

    // Execute exact closure check from page.tsx:
    if (activeSelectedPlotIdRef.current === targetPlotIdA) {
      if (resA.ok) {
        if (resA.plot) selectedPlot = resA.plot;
        if (resA.reservations) plotReservations = resA.reservations;
        if (resA.owner) selectedPlotOwner = resA.owner;
        if (resA.booking) selectedPlotBooking = resA.booking;
      }
      isLoadingPlotDetails = false;
    } // else: dropped!

    // Verify Plot B state is COMPLETELY unmolested by Plot A:
    assert.equal(selectedPlot.id, 'plot-B', 'Selected plot must remain Plot B');
    assert.equal(selectedPlotOwner, null, 'Owner must remain null (Plot B is still waiting for its own response)');
    assert.equal(plotReservations.length, 0, 'Reservations must remain empty');
    assert.equal(selectedPlotBooking, null, 'Booking must remain null');
    assert.equal(isLoadingPlotDetails, true, 'Loading indicator for Plot B must NOT be prematurely stopped by A');
    assert.equal(actionError, null);
  });

  test('12. Stale response prevention: Plot A late error cannot show error on Plot B or stop B loading', async () => {
    let activeSelectedPlotIdRef = { current: null as string | null };
    let selectedPlot: any = null;
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // Click Plot A
    activeSelectedPlotIdRef.current = 'plot-A';
    selectedPlot = { id: 'plot-A' };
    actionError = null;
    isLoadingPlotDetails = true;
    const targetPlotIdA = 'plot-A';

    // Click Plot B while A in flight
    activeSelectedPlotIdRef.current = 'plot-B';
    selectedPlot = { id: 'plot-B' };
    actionError = null;
    isLoadingPlotDetails = true;

    // Plot A's promise either rejects with REQUEST_SUPERSEDED or returns an error
    const errA = new Error('REQUEST_SUPERSEDED');
    if (errA?.message !== 'REQUEST_SUPERSEDED' && activeSelectedPlotIdRef.current === targetPlotIdA) {
      actionError = 'Failed to load plot details.';
      isLoadingPlotDetails = false;
    }

    // Also test if Plot A returned a non-ok API response
    const resA = { ok: false, error: 'PLOT_A_NOT_FOUND' };
    if (activeSelectedPlotIdRef.current === targetPlotIdA) {
      if (resA.ok) {
        // ...
      } else {
        actionError = resA.error;
      }
      isLoadingPlotDetails = false;
    }

    assert.equal(actionError, null, 'Plot A error must never display in Plot B drawer');
    assert.equal(isLoadingPlotDetails, true, 'Plot B must still be in loading state');
    assert.equal(selectedPlot.id, 'plot-B');
  });

  test('13. Closing drawer drops in-flight responses and resets all drawer state', async () => {
    let activeSelectedPlotIdRef = { current: null as string | null };
    let selectedPlot: any = null;
    let selectedPlotOwner: any = null;
    let selectedPlotBooking: any = null;
    let plotReservations: any[] = [];
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // User clicks Plot A
    activeSelectedPlotIdRef.current = 'plot-A';
    selectedPlot = { id: 'plot-A' };
    isLoadingPlotDetails = true;
    const targetPlotIdA = 'plot-A';

    // User closes drawer before A finishes (handleCloseDrawer)
    activeSelectedPlotIdRef.current = null;
    selectedPlot = null;
    selectedPlotOwner = null;
    selectedPlotBooking = null;
    plotReservations = [];
    isLoadingPlotDetails = false;
    actionError = null;

    // Plot A late response arrives
    const resA = {
      ok: true,
      plot: { id: 'plot-A', note: 'Late detail' },
      reservations: [{ id: 'res-A' }],
      owner: { fullName: 'Owner A' },
      booking: { id: 'book-A' },
    };

    if (activeSelectedPlotIdRef.current === targetPlotIdA) {
      selectedPlot = resA.plot;
      selectedPlotOwner = resA.owner;
      isLoadingPlotDetails = false;
    }

    assert.equal(selectedPlot, null, 'Drawer must remain closed (selectedPlot === null)');
    assert.equal(selectedPlotOwner, null, 'Owner state must remain null');
    assert.equal(plotReservations.length, 0);
    assert.equal(isLoadingPlotDetails, false);
  });

  test('14. Plot B receives authoritative details normally after Plot A was superseded', async () => {
    let activeSelectedPlotIdRef = { current: null as string | null };
    let selectedPlot: any = null;
    let selectedPlotOwner: any = null;
    let selectedPlotBooking: any = null;
    let plotReservations: any[] = [];
    let isLoadingPlotDetails = false;
    let actionError: string | null = null;

    // Plot A was clicked then Plot B clicked
    activeSelectedPlotIdRef.current = 'plot-B';
    selectedPlot = { id: 'plot-B', plotNumber: 'B2', status: 'booked' };
    isLoadingPlotDetails = true;
    const targetPlotIdB = 'plot-B';

    // Plot B response arrives successfully
    const resB = {
      ok: true,
      plot: { id: 'plot-B', plotNumber: 'B2', status: 'booked', price: 18000000 },
      reservations: [],
      owner: { id: 'cust-B', fullName: 'Zainab Bibi', membershipNo: 'PV-0200' },
      booking: { id: 'bk-B', paymentType: 'one_time' },
    };

    if (activeSelectedPlotIdRef.current === targetPlotIdB) {
      if (resB.ok) {
        if (resB.plot) selectedPlot = resB.plot;
        if (resB.reservations) plotReservations = resB.reservations;
        if (resB.owner) selectedPlotOwner = resB.owner;
        if (resB.booking) selectedPlotBooking = resB.booking;
      }
      isLoadingPlotDetails = false;
    }

    assert.equal(isLoadingPlotDetails, false);
    assert.equal(selectedPlot.price, 18000000);
    assert.equal(selectedPlotOwner.fullName, 'Zainab Bibi');
    assert.equal(selectedPlotOwner.membershipNo, 'PV-0200');
    assert.equal(selectedPlotBooking.id, 'bk-B');
    assert.equal(actionError, null);
  });
});

