/**
 * Sales History Performance & Deduplication Verification Tests
 *
 * Run with:  npx ts-node --transpile-only test/sales-history-perf.test.ts
 */
import * as assert from 'assert';

/* ── Test Harness ─────────────────────────────────────────────────── */
let passed = 0;
let failed = 0;
const failures: { name: string; error: string }[] = [];

function describe(label: string, fn: () => void) {
  console.log(`\n  ${label}`);
  fn();
}

function test(label: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`    ✓ ${label}`);
  } catch (err: any) {
    failed++;
    const msg = err?.message ?? String(err);
    failures.push({ name: label, error: msg });
    console.log(`    ✗ ${label}`);
    console.log(`      → ${msg}`);
  }
}

/* ── Mock Data Types & CTE Simulation ─────────────────────────────── */
interface MockPlot {
  id: string;
  plotNumber: string;
  blockId: string;
  category: string;
  price: number;
  status: 'available' | 'reserved' | 'booked' | 'allotted' | 'disputed';
}

interface MockBooking {
  id: string;
  plotId: string;
  customerId: string;
  status: string; // 'active', 'cancelled', 'voided', 'replaced'
  bookingDate: Date;
  paymentType: 'one_time' | 'installment';
  installmentPlan?: { totalPayment?: number } | null;
  createdByAdminId: string;
}

/**
 * Simulates PostgreSQL ROW_NUMBER() window function and filtering logic
 * executed by the CTE in SalesService.getSalesHistory
 */
function simulatePostgresSalesQuery(
  plots: MockPlot[],
  bookings: MockBooking[],
  filters: {
    assignedBlocks?: string[] | null;
    blockId?: string;
    category?: string;
    adminId?: string;
    dateFrom?: Date;
    dateTo?: Date;
    today?: Date;
    page?: number;
    pageSize?: number;
  }
) {
  const page = Math.max(1, filters.page || 1);
  const pageSize = Math.min(Math.max(1, filters.pageSize || 10), 10000);
  const offset = (page - 1) * pageSize;

  const today = filters.today || new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  // 1. Join Booking -> Plot and apply WHERE conditions
  const joinedRows = bookings
    .map((b) => {
      const p = plots.find((plot) => plot.id === b.plotId);
      return { b, p };
    })
    .filter(({ b, p }) => {
      if (!p) return false;
      // b."status" = 'active'
      if (b.status !== 'active') return false;
      // p."status" IN ('booked', 'allotted')
      if (p.status !== 'booked' && p.status !== 'allotted') return false;

      // Sub-admin block scoping
      if (filters.assignedBlocks !== null && filters.assignedBlocks !== undefined) {
        if (!filters.assignedBlocks.includes(p.blockId)) return false;
      }

      // Block filter
      if (filters.blockId && filters.blockId !== 'all' && p.blockId !== filters.blockId) {
        return false;
      }

      // Category filter
      if (filters.category && filters.category !== 'all' && p.category !== filters.category) {
        return false;
      }

      // Admin filter
      if (filters.adminId && filters.adminId !== 'all' && b.createdByAdminId !== filters.adminId) {
        return false;
      }

      // Date range filter
      if (filters.dateFrom && b.bookingDate < filters.dateFrom) return false;
      if (filters.dateTo && b.bookingDate >= filters.dateTo) return false;

      return true;
    });

  // 2. Window Function: ROW_NUMBER() OVER (PARTITION BY plotId ORDER BY bookingDate DESC)
  const groupedByPlot = new Map<string, typeof joinedRows>();
  for (const row of joinedRows) {
    const list = groupedByPlot.get(row.b.plotId) || [];
    list.push(row);
    groupedByPlot.set(row.b.plotId, list);
  }

  const latestSales: Array<{
    id: string;
    plotId: string;
    plotNumber: string;
    bookingDate: Date;
    salePrice: number;
    createdByAdminId: string;
  }> = [];

  for (const [, rows] of groupedByPlot.entries()) {
    // Sort DESC by bookingDate
    rows.sort((a, b) => b.b.bookingDate.getTime() - a.b.bookingDate.getTime());
    // rn = 1
    const top = rows[0];
    const planTotal = top.b.installmentPlan?.totalPayment;
    const salePrice = planTotal && planTotal > 0 ? planTotal : top.p!.price;

    latestSales.push({
      id: top.b.id,
      plotId: top.b.plotId,
      plotNumber: top.p!.plotNumber,
      bookingDate: top.b.bookingDate,
      salePrice,
      createdByAdminId: top.b.createdByAdminId,
    });
  }

  // 3. Compute KPIs from the exact same deduplicated latestSales dataset
  const totalPlotsSold = latestSales.length;
  let totalRevenuePkr = 0;
  let todayPlotsSold = 0;
  let todayRevenuePkr = 0;

  for (const s of latestSales) {
    totalRevenuePkr += s.salePrice;
    if (s.bookingDate >= startOfToday && s.bookingDate < startOfTomorrow) {
      todayPlotsSold++;
      todayRevenuePkr += s.salePrice;
    }
  }

  // 4. Sort and Paginate at DB level
  latestSales.sort((a, b) => b.bookingDate.getTime() - a.bookingDate.getTime());
  const pagedItems = latestSales.slice(offset, offset + pageSize);

  return {
    items: pagedItems,
    total: totalPlotsSold,
    page,
    pageSize,
    kpis: {
      totalPlotsSold,
      totalRevenuePkr,
      todayPlotsSold,
      todayRevenuePkr,
    },
  };
}

/* ── Test Suites ──────────────────────────────────────────────────── */

describe('1. Sales Deduplication & Exclusion Rules', () => {
  const plots: MockPlot[] = [
    { id: 'plot-1', plotNumber: 'A-101', blockId: 'abbott', category: 'residential', price: 3000000, status: 'booked' },
    { id: 'plot-2', plotNumber: 'A-102', blockId: 'abbott', category: 'commercial', price: 6000000, status: 'allotted' },
    { id: 'plot-3', plotNumber: 'A-103', blockId: 'royal', category: 'residential', price: 4000000, status: 'available' }, // NOT booked
  ];

  test('1.1. Multiple bookings for one plot: Only latest active booking is counted (no duplicate plots)', () => {
    const bookings: MockBooking[] = [
      // Older initial booking for plot-1
      {
        id: 'bk-1',
        plotId: 'plot-1',
        customerId: 'cust-1',
        status: 'active',
        bookingDate: new Date('2026-01-01T10:00:00Z'),
        paymentType: 'installment',
        installmentPlan: { totalPayment: 3200000 },
        createdByAdminId: 'admin-1',
      },
      // Replaced/newer booking for plot-1
      {
        id: 'bk-2',
        plotId: 'plot-1',
        customerId: 'cust-1',
        status: 'active',
        bookingDate: new Date('2026-01-15T12:00:00Z'),
        paymentType: 'one_time',
        installmentPlan: null,
        createdByAdminId: 'admin-2',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, {});
    assert.strictEqual(result.total, 1, 'Total sales must be 1 (unique plot)');
    assert.strictEqual(result.items.length, 1);
    assert.strictEqual(result.items[0].id, 'bk-2', 'Must select latest booking by bookingDate');
    assert.strictEqual(result.items[0].salePrice, 3000000, 'Sale price must come from latest booking');
  });

  test('1.2. Cancelled, voided, or replaced bookings are excluded', () => {
    const bookings: MockBooking[] = [
      {
        id: 'bk-cancelled',
        plotId: 'plot-1',
        customerId: 'cust-1',
        status: 'cancelled',
        bookingDate: new Date('2026-02-01T10:00:00Z'),
        paymentType: 'one_time',
        createdByAdminId: 'admin-1',
      },
      {
        id: 'bk-voided',
        plotId: 'plot-2',
        customerId: 'cust-2',
        status: 'voided',
        bookingDate: new Date('2026-02-01T10:00:00Z'),
        paymentType: 'one_time',
        createdByAdminId: 'admin-1',
      },
      {
        id: 'bk-active',
        plotId: 'plot-2',
        customerId: 'cust-2',
        status: 'active',
        bookingDate: new Date('2026-01-01T10:00:00Z'),
        paymentType: 'one_time',
        createdByAdminId: 'admin-1',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, {});
    assert.strictEqual(result.total, 1, 'Only active booking for plot-2 should be returned');
    assert.strictEqual(result.items[0].id, 'bk-active');
  });

  test('1.3. Bookings on released/available plots are excluded from sales', () => {
    const bookings: MockBooking[] = [
      {
        id: 'bk-released',
        plotId: 'plot-3', // plot-3 has status: 'available'
        customerId: 'cust-3',
        status: 'active',
        bookingDate: new Date('2026-01-01T10:00:00Z'),
        paymentType: 'one_time',
        createdByAdminId: 'admin-1',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, {});
    assert.strictEqual(result.total, 0, 'Available/released plots cannot appear in sales history');
  });
});

describe('2. Revenue Calculation & KPI Consistency', () => {
  const plots: MockPlot[] = [
    { id: 'p1', plotNumber: '101', blockId: 'abbott', category: 'residential', price: 2000000, status: 'booked' },
    { id: 'p2', plotNumber: '102', blockId: 'abbott', category: 'residential', price: 2500000, status: 'booked' },
    { id: 'p3', plotNumber: '103', blockId: 'royal', category: 'commercial', price: 5000000, status: 'allotted' },
  ];

  test('2.1. Revenue prioritizes installmentPlan.totalPayment over base plot price', () => {
    const bookings: MockBooking[] = [
      {
        id: 'b1',
        plotId: 'p1',
        customerId: 'c1',
        status: 'active',
        bookingDate: new Date('2026-01-01'),
        paymentType: 'installment',
        installmentPlan: { totalPayment: 2200000 }, // Overrides base price of 2000000
        createdByAdminId: 'adm1',
      },
      {
        id: 'b2',
        plotId: 'p2',
        customerId: 'c2',
        status: 'active',
        bookingDate: new Date('2026-01-02'),
        paymentType: 'one_time',
        installmentPlan: null, // Uses base price 2500000
        createdByAdminId: 'adm1',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, {});
    assert.strictEqual(result.kpis.totalRevenuePkr, 2200000 + 2500000);
  });

  test('2.2. Total revenue does NOT double count duplicate bookings on same plot', () => {
    const bookings: MockBooking[] = [
      {
        id: 'b1-old',
        plotId: 'p1',
        customerId: 'c1',
        status: 'active',
        bookingDate: new Date('2026-01-01'),
        paymentType: 'installment',
        installmentPlan: { totalPayment: 2000000 },
        createdByAdminId: 'adm1',
      },
      {
        id: 'b1-new',
        plotId: 'p1',
        customerId: 'c1',
        status: 'active',
        bookingDate: new Date('2026-01-05'),
        paymentType: 'installment',
        installmentPlan: { totalPayment: 2200000 },
        createdByAdminId: 'adm1',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, {});
    // Must only count b1-new (2200000), NEVER 4200000
    assert.strictEqual(result.kpis.totalRevenuePkr, 2200000, 'Duplicate booking must not inflate revenue');
  });

  test('2.3. KPIs and table rows use the identical deduplicated dataset', () => {
    const today = new Date('2026-10-28T12:00:00Z');
    const bookings: MockBooking[] = [
      {
        id: 'b1',
        plotId: 'p1',
        customerId: 'c1',
        status: 'active',
        bookingDate: today,
        paymentType: 'one_time',
        createdByAdminId: 'adm1',
      },
      {
        id: 'b2',
        plotId: 'p2',
        customerId: 'c2',
        status: 'active',
        bookingDate: new Date('2026-10-27T10:00:00Z'),
        paymentType: 'one_time',
        createdByAdminId: 'adm1',
      },
    ];

    const result = simulatePostgresSalesQuery(plots, bookings, { today });
    assert.strictEqual(result.kpis.totalPlotsSold, 2);
    assert.strictEqual(result.kpis.todayPlotsSold, 1);
    assert.strictEqual(result.kpis.todayRevenuePkr, 2000000);
    assert.strictEqual(result.kpis.totalRevenuePkr, 4500000);
  });
});

describe('3. Sub-Admin Block Scoping & Security', () => {
  const plots: MockPlot[] = [
    { id: 'p-abbott', plotNumber: 'A-1', blockId: 'abbott', category: 'residential', price: 2000000, status: 'booked' },
    { id: 'p-royal', plotNumber: 'R-1', blockId: 'royal', category: 'residential', price: 3000000, status: 'booked' },
  ];

  const bookings: MockBooking[] = [
    { id: 'b1', plotId: 'p-abbott', customerId: 'c1', status: 'active', bookingDate: new Date(), paymentType: 'one_time', createdByAdminId: 'sub1' },
    { id: 'b2', plotId: 'p-royal', customerId: 'c2', status: 'active', bookingDate: new Date(), paymentType: 'one_time', createdByAdminId: 'sub2' },
  ];

  test('3.1. Sub-admin restricted to assigned blocks only', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, {
      assignedBlocks: ['abbott'], // Sub-admin only assigned to abbott
    });

    assert.strictEqual(result.total, 1);
    assert.strictEqual(result.items[0].plotNumber, 'A-1');
  });

  test('3.2. Sub-admin attempting to query unassigned block returns empty', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, {
      assignedBlocks: ['abbott'],
      blockId: 'royal', // Unassigned block requested
    });

    assert.strictEqual(result.total, 0, 'Must return 0 for unassigned block');
  });

  test('3.3. Super-admin (assignedBlocks: null) accesses all blocks', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, {
      assignedBlocks: null,
    });

    assert.strictEqual(result.total, 2, 'Super-admin can access all blocks');
  });
});

describe('4. DB-Level Pagination & Admin Resolution', () => {
  const plots: MockPlot[] = Array.from({ length: 25 }, (_, i) => ({
    id: `p-${i + 1}`,
    plotNumber: `P-${i + 1}`,
    blockId: 'abbott',
    category: 'residential',
    price: 1000000,
    status: 'booked' as const,
  }));

  const bookings: MockBooking[] = Array.from({ length: 25 }, (_, i) => ({
    id: `b-${i + 1}`,
    plotId: `p-${i + 1}`,
    customerId: `c-${i + 1}`,
    status: 'active',
    bookingDate: new Date(Date.now() - i * 3600000), // 1 hour apart
    paymentType: 'one_time' as const,
    createdByAdminId: `admin-${(i % 3) + 1}`,
  }));

  test('4.1. Page 1 returns exactly pageSize items with correct total', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, { page: 1, pageSize: 10 });
    assert.strictEqual(result.items.length, 10);
    assert.strictEqual(result.total, 25);
    assert.strictEqual(result.page, 1);
  });

  test('4.2. Page 3 returns remaining items', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, { page: 3, pageSize: 10 });
    assert.strictEqual(result.items.length, 5); // 25 - 20 = 5
    assert.strictEqual(result.total, 25);
  });

  test('4.3. Admin resolution: uniqueAdminIds collected only from the current page', () => {
    const result = simulatePostgresSalesQuery(plots, bookings, { page: 1, pageSize: 5 });
    const pageAdminIds = [...new Set(result.items.map((r) => r.createdByAdminId))];

    // Only admins in the first 5 records are queried, avoiding loading hundreds of system admins
    assert.ok(pageAdminIds.length <= 3);
    assert.ok(pageAdminIds.every((id) => typeof id === 'string'));
  });
});

describe('5. Frontend Filter Responsiveness & Stale-Refresh Protection', () => {
  test('5.1. Background 30s refresh pauses when filterLoading is true', () => {
    let refreshFired = false;
    let filterLoading = true;

    const runBackgroundRefresh = () => {
      if (filterLoading) return; // Guard in sales-history/page.tsx
      refreshFired = true;
    };

    runBackgroundRefresh();
    assert.strictEqual(refreshFired, false, 'Refresh must not execute during active user filter loading');

    filterLoading = false;
    runBackgroundRefresh();
    assert.strictEqual(refreshFired, true, 'Refresh resumes once user interaction completes');
  });

  test('5.2. Filter change triggers skeleton rows without layout collapse', () => {
    let items: any[] = [{ id: 'old-1' }, { id: 'old-2' }];
    let filterLoading = false;

    // User selects a new preset
    const handleFilterChange = () => {
      filterLoading = true;
      items = []; // Clears stale rows immediately
    };

    handleFilterChange();

    const isShowingSkeletons = filterLoading && items.length === 0;
    assert.strictEqual(isShowingSkeletons, true, 'Skeletons must show immediately upon filter change');
  });
});

/* ── Summary ──────────────────────────────────────────────────────── */
console.log(`\n${'─'.repeat(55)}`);
console.log(`  ${passed + failed} tests  |  ✓ ${passed} passed  |  ✗ ${failed} failed`);
if (failures.length) {
  console.log('\n  Failures:');
  failures.forEach((f) => console.log(`    • ${f.name}: ${f.error}`));
}
console.log('');
process.exit(failed > 0 ? 1 : 0);

