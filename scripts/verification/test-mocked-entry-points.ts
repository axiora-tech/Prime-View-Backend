import { PlotsService } from '../../src/plots/plots.service';
import { CustomersService } from '../../src/customers/customers.service';
import { STANDARD_INSTALLMENT_PLAN } from '../../src/common/installment-validation';
import { PlotStatus, PaymentType, PaymentStatus, FeeType } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`[ENTRY POINT TEST FAIL] ${msg}`);
  }
}

// Fixed booking date anchor for exact parity
const FIXED_BOOKING_DATE = new Date('2026-10-26T10:00:00.000Z');

// Reference vectors from Section 5 (for PKR 2,500,000)
const SECTION_5_VECTORS = [
  {
    name: 'Vector 1: 1 yr, 25% down, 28.8% bi',
    planYears: 1,
    downPaymentPercent: 25,
    biannualPercent: 28.8,
    expectedRows: 13,
    expectedMonthly: 9,
    expectedBi: 2,
    downAmount: 625000,
    monthlyBase: 106111.11,
    monthlyLast: 106111.12,
    biAmount: 360000,
    possession: 200000,
  },
  {
    name: 'Vector 2: 3 yr, 25% down, 28.8% bi',
    planYears: 3,
    downPaymentPercent: 25,
    biannualPercent: 28.8,
    expectedRows: 37,
    expectedMonthly: 29,
    expectedBi: 6,
    downAmount: 625000,
    monthlyBase: 32931.03,
    monthlyLast: 32931.16,
    biAmount: 120000,
    possession: 200000,
  },
  {
    name: 'Vector 3: 1 yr, 20% down, 0% bi',
    planYears: 1,
    downPaymentPercent: 20,
    biannualPercent: 0,
    expectedRows: 13,
    expectedMonthly: 11,
    expectedBi: 0,
    downAmount: 500000,
    monthlyBase: 163636.36,
    monthlyLast: 163636.40,
    biAmount: 0,
    possession: 200000,
  },
  {
    name: 'Vector 4: 3 yr, 20% down, 0% bi',
    planYears: 3,
    downPaymentPercent: 20,
    biannualPercent: 0,
    expectedRows: 37,
    expectedMonthly: 35,
    expectedBi: 0,
    downAmount: 500000,
    monthlyBase: 51428.57,
    monthlyLast: 51428.62,
    biAmount: 0,
    possession: 200000,
  },
  {
    name: 'Vector 5: 4 yr, 25% down, 0% bi',
    planYears: 4,
    downPaymentPercent: 25,
    biannualPercent: 0,
    expectedRows: 49,
    expectedMonthly: 47,
    expectedBi: 0,
    downAmount: 625000,
    monthlyBase: 35638.29,
    monthlyLast: 35638.66,
    biAmount: 0,
    possession: 200000,
  },
];

function createMockEnvironment() {
  const recordedPaymentRows: any[] = [];
  const recordedBookings: any[] = [];

  const mockPlot: any = {
    id: 'plot-123',
    plotNumber: 'PV-001',
    blockId: 'block-a',
    size: '5 Marla',
    category: 'residential',
    price: 2500000,
    status: PlotStatus.available,
    currentOwnerId: null,
    lockedBy: null,
    lockedByName: null,
    lockedAt: null,
    lockReason: null,
    block: { id: 'block-a', name: 'Block A' },
  };

  const mockBooking: any = {
    id: 'book-123',
    customerId: 'cust-123',
    plotId: 'plot-123',
    paymentType: PaymentType.installment,
    status: 'completed',
    registrationStatus: 'minimal',
    bookingDate: FIXED_BOOKING_DATE,
    confirmationDate: FIXED_BOOKING_DATE,
    installmentPlan: null,
    paperInstallmentRef: null,
    payments: [],
    plot: mockPlot,
  };

  const mockCustomer: any = {
    id: 'cust-123',
    membershipNo: 'PV-MEM-001',
    fullName: 'Test Customer',
    fatherOrHusbandName: 'Father Name',
    cnic: '1234512345671',
    phone: '03001234567',
    email: 'test@example.com',
    mailingAddress: '123 Street',
    nokName: 'NOK Name',
    nokCnic: '1234512345672',
    registrationStatus: 'minimal',
    accountStatus: 'active',
    bookings: [mockBooking],
  };

  const mockTx: any = {
    $queryRaw: async () => [{ ...mockPlot }],
    plot: {
      findUnique: async () => ({ ...mockPlot }),
      findFirst: async () => ({ ...mockPlot }),
      update: async ({ data }: any) => Object.assign(mockPlot, data),
      updateMany: async () => ({ count: 1 }),
    },
    customer: {
      findUnique: async () => ({ ...mockCustomer }),
      findFirst: async () => null,
      create: async ({ data }: any) => ({ ...mockCustomer, ...data }),
      update: async ({ data }: any) => Object.assign(mockCustomer, data),
      delete: async () => ({ ...mockCustomer }),
    },
    booking: {
      findUnique: async () => ({ ...mockBooking }),
      findFirst: async (args: any) => {
        if (args?.where?.plotId && args?.where?.status?.not === 'void') {
          return null;
        }
        return { ...mockBooking };
      },
      create: async ({ data }: any) => {
        const b = { ...mockBooking, ...data };
        recordedBookings.push(b);
        return b;
      },
      update: async ({ data }: any) => {
        Object.assign(mockBooking, data);
        recordedBookings.push({ ...mockBooking });
        return mockBooking;
      },
      count: async () => 0,
    },
    paymentRecord: {
      findMany: async () => [],
      findFirst: async () => null,
      count: async () => 0,
      create: async ({ data }: any) => {
        recordedPaymentRows.push(data);
        return data;
      },
      createMany: async ({ data }: any) => {
        recordedPaymentRows.push(...data);
        return { count: data.length };
      },
      deleteMany: async () => ({ count: 0 }),
    },
    reservation: {
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
    customerDocument: {
      count: async () => 0,
      create: async () => ({ id: 'doc-1' }),
      createMany: async () => ({ count: 0 }),
      deleteMany: async () => ({ count: 0 }),
      upsert: async () => ({ id: 'doc-1' }),
    },
    societyDocument: {
      count: async () => 0,
      create: async () => ({ id: 'doc-1' }),
      createMany: async () => ({ count: 0 }),
      deleteMany: async () => ({ count: 0 }),
      upsert: async () => ({ id: 'doc-1' }),
    },
    auditEntry: {
      create: async () => ({ id: 'audit-1' }),
      deleteMany: async () => ({ count: 0 }),
    },
    statusChangeHistory: {
      create: async () => ({ id: 'hist-1' }),
    },
    plotStatusHistory: {
      create: async () => ({ id: 'hist-1' }),
    },
  };

  const mockPrisma: any = {
    withScopedSession: async (_session: any, fn: any) => fn(mockTx),
    plot: mockTx.plot,
    customer: mockTx.customer,
    booking: mockTx.booking,
    paymentRecord: mockTx.paymentRecord,
    reservation: mockTx.reservation,
  };

  const mockRealtime: any = {
    emitPlotUpdate: () => {},
    emitCustomerUpdate: () => {},
    broadcast: async () => {},
  };

  const plotsService = new PlotsService(mockPrisma, mockRealtime);
  const customersService = new CustomersService(mockPrisma, mockRealtime);

  return {
    plotsService,
    customersService,
    recordedPaymentRows,
    recordedBookings,
    mockPlot,
    mockCustomer,
    mockBooking,
  };
}

async function runMockedTests() {
  console.log('===============================================================');
  console.log('TESTING 5 ENTRY POINTS WITH MOCKED PRISMA (NO DATABASE TOUCHED)');
  console.log('===============================================================\n');

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-super',
    username: 'superadmin',
  };

  const subAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub',
    username: 'subadmin',
    permissions: {
      can_book: true,
      can_reserve: true,
      can_create_customer: true,
      can_view_customers: true,
    },
    assignedBlocks: ['block-a'],
  };

  // =========================================================================
  // CHECK 1: The rows equal the section 5 vectors for all 5 entry points
  // =========================================================================
  console.log('--- CHECK 1: Section 5 Vectors verification across 5 entry points ---');

  for (let vIdx = 0; vIdx < SECTION_5_VECTORS.length; vIdx++) {
    const v = SECTION_5_VECTORS[vIdx];
    console.log(`Verifying ${v.name}...`);

    const installmentPlanPayload = {
      planYears: v.planYears,
      downPaymentPercent: v.downPaymentPercent,
      biannualPercent: v.biannualPercent,
    };

    // 1. Entry Point: plots.bookPlot
    {
      const env = createMockEnvironment();
      await env.plotsService.bookPlot(
        'plot-123',
        {
          customerId: 'cust-123',
          paymentType: 'installment',
          installmentPlan: installmentPlanPayload,
        } as any,
        superAdminSession
      );

      assert(env.recordedPaymentRows.length === v.expectedRows, `plots.bookPlot rows count mismatch: expected ${v.expectedRows}, got ${env.recordedPaymentRows.length}`);
      verifyRowsAgainstVector(env.recordedPaymentRows, v, 'plots.bookPlot');
    }

    // 2. Entry Point: customers.completeMemberRegistration
    {
      const env = createMockEnvironment();
      await env.customersService.completeMemberRegistration(
        'cust-123',
        {
          plotId: 'plot-123',
          paymentType: 'installment',
          portalPassword: 'Password123!',
          membershipNo: 'PV-MEM-001',
          fatherOrHusbandName: 'Father',
          phone: '03001234567',
          email: 'test@example.com',
          mailingAddress: '123 St',
          nokName: 'NOK',
          nokCnic: '1234512345672',
          installmentPlan: installmentPlanPayload,
        } as any,
        superAdminSession
      );
      assert(env.recordedPaymentRows.length === v.expectedRows, `completeMemberRegistration rows count mismatch`);
      verifyRowsAgainstVector(env.recordedPaymentRows, v, 'completeMemberRegistration');
    }

    // 3. Entry Point: customers.createCustomerWithBooking
    {
      const env = createMockEnvironment();
      await env.customersService.createCustomerWithBooking(
        {
          fullName: 'New Customer',
          membershipNo: 'PV-MEM-NEW',
          cnic: '1234512345678',
          phone: '03001234567',
          email: 'new@example.com',
          fatherOrHusbandName: 'Father',
          mailingAddress: '123 St',
          nokName: 'NOK',
          plotId: 'plot-123',
          paymentType: 'installment',
          portalPassword: 'Password123!',
          installmentPlan: installmentPlanPayload,
        } as any,
        superAdminSession
      );
      assert(env.recordedPaymentRows.length === v.expectedRows, `createCustomerWithBooking rows count mismatch`);
      verifyRowsAgainstVector(env.recordedPaymentRows, v, 'createCustomerWithBooking');
    }

    // 4. Entry Point: customers.addBookingToCustomer
    {
      const env = createMockEnvironment();
      env.mockCustomer.registrationStatus = 'complete';
      await env.customersService.addBookingToCustomer(
        'cust-123',
        {
          plotId: 'plot-123',
          paymentType: 'installment',
          installmentPlan: installmentPlanPayload,
        } as any,
        superAdminSession
      );
      assert(env.recordedPaymentRows.length === v.expectedRows, `addBookingToCustomer rows count mismatch`);
      verifyRowsAgainstVector(env.recordedPaymentRows, v, 'addBookingToCustomer');
    }

    // 5. Entry Point: customers.setPaymentPlanForHeldPlot
    {
      const env = createMockEnvironment();
      env.mockCustomer.registrationStatus = 'complete';
      await env.customersService.setPaymentPlanForHeldPlot(
        'cust-123',
        'plot-123',
        {
          paymentType: 'installment',
          installmentPlan: installmentPlanPayload,
        } as any,
        superAdminSession
      );
      assert(env.recordedPaymentRows.length === v.expectedRows, `setPaymentPlanForHeldPlot rows count mismatch`);
      verifyRowsAgainstVector(env.recordedPaymentRows, v, 'setPaymentPlanForHeldPlot');
    }

    console.log(`  ✓ All 5 entry points matched ${v.name}`);
  }

  // =========================================================================
  // CHECK 2: Super Admin session with custom percentages succeeds
  // =========================================================================
  console.log('\n--- CHECK 2: Super Admin with custom percentages succeeds ---');
  const customPlan = {
    planYears: 3,
    downPaymentPercent: 20,
    biannualPercent: 10,
  };

  {
    const env = createMockEnvironment();
    await env.plotsService.bookPlot('plot-123', { customerId: 'cust-123', paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom bookPlot failed');
    console.log('  ✓ plots.bookPlot: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.completeMemberRegistration('cust-123', { plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', membershipNo: 'PV-MEM-001', fatherOrHusbandName: 'F', phone: '03001234567', email: 'e@x.com', mailingAddress: 'A', nokName: 'N', nokCnic: '1234512345672', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom completeMemberRegistration failed');
    console.log('  ✓ customers.completeMemberRegistration: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.createCustomerWithBooking({ fullName: 'N', membershipNo: 'PV-MEM-002', cnic: '1234512345678', phone: '03001234567', email: 'e@x.com', fatherOrHusbandName: 'F', mailingAddress: 'A', nokName: 'N', plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom createCustomerWithBooking failed');
    console.log('  ✓ customers.createCustomerWithBooking: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.addBookingToCustomer('cust-123', { plotId: 'plot-123', paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom addBookingToCustomer failed');
    console.log('  ✓ customers.addBookingToCustomer: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.setPaymentPlanForHeldPlot('cust-123', 'plot-123', { paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom setPaymentPlanForHeldPlot failed');
    console.log('  ✓ customers.setPaymentPlanForHeldPlot: Super Admin succeeded with 20% down, 10% bi');
  }

  // =========================================================================
  // CHECK 3: Sub-Admin session with custom percentages gets 403
  // =========================================================================
  console.log('\n--- CHECK 3: Sub-admin session with custom percentages gets 403 CUSTOM_PERCENTAGES_SUPER_ADMIN_ONLY ---');

  async function expect403(fn: () => Promise<any>, entryPointName: string) {
    try {
      await fn();
      throw new Error(`Expected 403 for ${entryPointName}, but it succeeded!`);
    } catch (err: any) {
      assert(err instanceof ForbiddenException, `${entryPointName}: Expected ForbiddenException, got ${err}`);
      const res = err.getResponse();
      assert(res?.error === 'CUSTOM_PERCENTAGES_SUPER_ADMIN_ONLY', `${entryPointName}: Expected error code CUSTOM_PERCENTAGES_SUPER_ADMIN_ONLY, got ${res?.error}`);
      console.log(`  ✓ ${entryPointName}: correctly threw 403 CUSTOM_PERCENTAGES_SUPER_ADMIN_ONLY`);
    }
  }

  {
    const env = createMockEnvironment();
    await expect403(
      () => env.plotsService.bookPlot('plot-123', { customerId: 'cust-123', paymentType: 'installment', installmentPlan: customPlan } as any, subAdminSession),
      'plots.bookPlot'
    );
  }
  {
    const env = createMockEnvironment();
    await expect403(
      () => env.customersService.completeMemberRegistration('cust-123', { plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', membershipNo: 'PV-MEM-001', fatherOrHusbandName: 'F', phone: '03001234567', email: 'e@x.com', mailingAddress: 'A', nokName: 'N', nokCnic: '1234512345672', installmentPlan: customPlan } as any, subAdminSession),
      'customers.completeMemberRegistration'
    );
  }
  {
    const env = createMockEnvironment();
    await expect403(
      () => env.customersService.createCustomerWithBooking({ fullName: 'N', membershipNo: 'PV-MEM-003', cnic: '1234512345678', phone: '03001234567', email: 'e@x.com', fatherOrHusbandName: 'F', mailingAddress: 'A', nokName: 'N', plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', installmentPlan: customPlan } as any, subAdminSession),
      'customers.createCustomerWithBooking'
    );
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await expect403(
      () => env.customersService.addBookingToCustomer('cust-123', { plotId: 'plot-123', paymentType: 'installment', installmentPlan: customPlan } as any, subAdminSession),
      'customers.addBookingToCustomer'
    );
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await expect403(
      () => env.customersService.setPaymentPlanForHeldPlot('cust-123', 'plot-123', { paymentType: 'installment', installmentPlan: customPlan } as any, subAdminSession),
      'customers.setPaymentPlanForHeldPlot'
    );
  }

  // =========================================================================
  // CHECK 4: Sub-Admin session with standard 25% / 28.8% succeeds
  // =========================================================================
  console.log('\n--- CHECK 4: Sub-admin session with standard 25% / 28.8% succeeds ---');
  const standardPlan = {
    planYears: 3,
    downPaymentPercent: STANDARD_INSTALLMENT_PLAN.DOWN_PAYMENT_PERCENT,
    biannualPercent: STANDARD_INSTALLMENT_PLAN.BIANNUAL_PERCENT,
  };

  {
    const env = createMockEnvironment();
    await env.plotsService.bookPlot('plot-123', { customerId: 'cust-123', paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard bookPlot failed');
    console.log('  ✓ plots.bookPlot: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.completeMemberRegistration('cust-123', { plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', membershipNo: 'PV-MEM-001', fatherOrHusbandName: 'F', phone: '03001234567', email: 'e@x.com', mailingAddress: 'A', nokName: 'N', nokCnic: '1234512345672', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard completeMemberRegistration failed');
    console.log('  ✓ customers.completeMemberRegistration: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.createCustomerWithBooking({ fullName: 'N', membershipNo: 'PV-MEM-004', cnic: '1234512345678', phone: '03001234567', email: 'e@x.com', fatherOrHusbandName: 'F', mailingAddress: 'A', nokName: 'N', plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard createCustomerWithBooking failed');
    console.log('  ✓ customers.createCustomerWithBooking: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.addBookingToCustomer('cust-123', { plotId: 'plot-123', paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard addBookingToCustomer failed');
    console.log('  ✓ customers.addBookingToCustomer: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.setPaymentPlanForHeldPlot('cust-123', 'plot-123', { paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard setPaymentPlanForHeldPlot failed');
    console.log('  ✓ customers.setPaymentPlanForHeldPlot: Sub-Admin succeeded with standard 25% / 28.8%');
  }

  console.log('\n===============================================================');
  console.log('ALL 4 CHECK GROUPS PASSED WITH FLYING COLORS!');
  console.log('===============================================================\n');
}

function verifyRowsAgainstVector(rows: any[], v: any, caller: string) {
  // 1. Total row sum
  const sum = rows.reduce((s, r) => s + r.amount, 0);
  assert(Math.abs(sum - 2500000) < 0.01, `${caller}: sum must be 2,500,000, got ${sum}`);

  // 2. Down payment
  const downRow = rows[0];
  assert(downRow.feeType === FeeType.plot_downpayment, `${caller}: Row 1 must be downpayment`);
  assert(Math.abs(downRow.amount - v.downAmount) < 0.01, `${caller}: downpayment amount expected ${v.downAmount}, got ${downRow.amount}`);

  // 3. Possession row
  const possRow = rows[rows.length - 1];
  assert(possRow.feeType === FeeType.plot_possession, `${caller}: Last row must be possession`);
  assert(Math.abs(possRow.amount - v.possession) < 0.01, `${caller}: possession amount expected ${v.possession}, got ${possRow.amount}`);

  // 4. Bi-annual rows
  const biRows = rows.filter((r) => r.feeType === FeeType.plot_biannual);
  assert(biRows.length === v.expectedBi, `${caller}: biRows count expected ${v.expectedBi}, got ${biRows.length}`);
  if (v.expectedBi > 0) {
    for (const b of biRows) {
      assert(Math.abs(b.amount - v.biAmount) < 0.01, `${caller}: biRow amount expected ${v.biAmount}, got ${b.amount}`);
    }
  }

  // 5. Monthly installment rows
  const monthlyRows = rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows.length === v.expectedMonthly, `${caller}: monthlyRows count expected ${v.expectedMonthly}, got ${monthlyRows.length}`);
  for (let i = 0; i < monthlyRows.length - 1; i++) {
    assert(Math.abs(monthlyRows[i].amount - v.monthlyBase) < 0.01, `${caller}: monthly base amount expected ${v.monthlyBase}, got ${monthlyRows[i].amount}`);
  }
  const lastMonthly = monthlyRows[monthlyRows.length - 1];
  assert(Math.abs(lastMonthly.amount - v.monthlyLast) < 0.01, `${caller}: last monthly amount expected ${v.monthlyLast}, got ${lastMonthly.amount}`);
}

runMockedTests().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
