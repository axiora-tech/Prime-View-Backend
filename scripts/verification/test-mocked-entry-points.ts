import { PlotsService } from '../../src/plots/plots.service';
import { CustomersService } from '../../src/customers/customers.service';
import { STANDARD_INSTALLMENT_PLAN } from '../../src/common/installment-validation';
import { generateSchedule } from '../../src/common/schedule-calculator';
import { maybeAllotIfFullyPaid } from '../../src/plots/update-plot-status';
import { baselineV1Generator } from './test-v1-regression';
import { PlotStatus, PaymentType, PaymentStatus, FeeType } from '@prisma/client';
import { ForbiddenException, ConflictException } from '@nestjs/common';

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
    bookings: [],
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
  mockPlot.bookings = [mockBooking];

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
      update: async ({ data }: any) => {
        Object.assign(mockPlot, data);
        if (data.price !== undefined) {
          mockPlot.price = Number(data.price);
        }
        return mockPlot;
      },
      updateMany: async ({ where, data }: any) => {
        if (where?.status && mockPlot.status !== where.status) {
          return { count: 0 };
        }
        Object.assign(mockPlot, data);
        return { count: 1 };
      },
    },
    customer: {
      findUnique: async () => ({ ...mockCustomer }),
      findFirst: async () => null,
      create: async ({ data }: any) => ({ ...mockCustomer, ...data }),
      update: async ({ data }: any) => Object.assign(mockCustomer, data),
      delete: async () => ({ ...mockCustomer }),
    },
    booking: {
      findUnique: async () => ({ ...mockBooking, plot: mockPlot }),
      findFirst: async (args: any) => {
        if (args?.where?.plotId && args?.where?.status?.not === 'void') {
          return null;
        }
        return { ...mockBooking, plot: mockPlot };
      },
      create: async ({ data }: any) => {
        const b = { ...mockBooking, ...data, plot: mockPlot };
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
      findMany: async () => {
        if (mockBooking.payments && mockBooking.payments.length > 0) {
          return mockBooking.payments;
        }
        return recordedPaymentRows;
      },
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
      deleteMany: async () => {
        recordedPaymentRows.length = 0;
        return { count: 0 };
      },
      update: async ({ where, data }: any) => {
        const target = mockBooking.payments?.find((p: any) => p.id === where?.id);
        if (target) {
          Object.assign(target, data);
          return target;
        }
        return data;
      },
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
      updateMany: async () => ({ count: 0 }),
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
    mockTx,
  };
}

function verifySavedInstallmentPlan(booking: any, v: any, caller: string) {
  assert(booking != null, `${caller}: saved booking was not found`);
  const plan = booking.installmentPlan;
  assert(plan != null, `${caller}: saved booking has no installmentPlan`);

  // scheduleVersion: 2
  assert(plan.scheduleVersion === 2, `${caller}: installmentPlan.scheduleVersion expected 2, got ${plan.scheduleVersion}`);

  // downPaymentBp
  const expectedDownBp = Math.round(v.downPaymentPercent * 100);
  assert(plan.downPaymentBp === expectedDownBp, `${caller}: installmentPlan.downPaymentBp expected ${expectedDownBp}, got ${plan.downPaymentBp}`);

  // biannualBp
  const expectedBiBp = Math.round(v.biannualPercent * 100);
  assert(plan.biannualBp === expectedBiBp, `${caller}: installmentPlan.biannualBp expected ${expectedBiBp}, got ${plan.biannualBp}`);

  // possessionBp
  assert(plan.possessionBp === 800, `${caller}: installmentPlan.possessionBp expected 800, got ${plan.possessionBp}`);

  // monthlyBp
  const expectedMonthlyBp = 10000 - expectedDownBp - expectedBiBp - 800;
  assert(plan.monthlyBp === expectedMonthlyBp, `${caller}: installmentPlan.monthlyBp expected ${expectedMonthlyBp}, got ${plan.monthlyBp}`);

  // rowCount
  assert(plan.rowCount === v.expectedRows, `${caller}: installmentPlan.rowCount expected ${v.expectedRows}, got ${plan.rowCount}`);

  // monthly and bi-annual counts
  assert(plan.monthlyInstallmentCount === v.expectedMonthly, `${caller}: installmentPlan.monthlyInstallmentCount expected ${v.expectedMonthly}, got ${plan.monthlyInstallmentCount}`);
  assert(plan.biannualInstallmentCount === v.expectedBi, `${caller}: installmentPlan.biannualInstallmentCount expected ${v.expectedBi}, got ${plan.biannualInstallmentCount}`);
  assert(plan.numberOfInstallments === (v.expectedMonthly + v.expectedBi), `${caller}: installmentPlan.numberOfInstallments expected ${v.expectedMonthly + v.expectedBi}, got ${plan.numberOfInstallments}`);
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
  // AND the saved installmentPlan has scheduleVersion 2 and all required counts
  // =========================================================================
  console.log('--- CHECK 1: Section 5 Vectors & Saved installmentPlan verification across 5 entry points ---');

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
      const lastBooking = env.recordedBookings[env.recordedBookings.length - 1];
      verifySavedInstallmentPlan(lastBooking, v, 'plots.bookPlot');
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
      const lastBooking = env.recordedBookings[env.recordedBookings.length - 1];
      verifySavedInstallmentPlan(lastBooking, v, 'completeMemberRegistration');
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
      const lastBooking = env.recordedBookings[env.recordedBookings.length - 1];
      verifySavedInstallmentPlan(lastBooking, v, 'createCustomerWithBooking');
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
      const lastBooking = env.recordedBookings[env.recordedBookings.length - 1];
      verifySavedInstallmentPlan(lastBooking, v, 'addBookingToCustomer');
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
      const lastBooking = env.recordedBookings[env.recordedBookings.length - 1];
      verifySavedInstallmentPlan(lastBooking, v, 'setPaymentPlanForHeldPlot');
    }

    console.log(`  ✓ All 5 entry points matched rows and saved installmentPlan contract for ${v.name}`);
  }

  // =========================================================================
  // CHECK 2: Super Admin session with custom percentages succeeds
  // =========================================================================
  console.log('\n--- CHECK 2: Super Admin with custom percentages succeeds ---');
  const customPlan = {
    planYears: 3,
    downPaymentPercent: 20,
    biannualPercent: 10,
    expectedRows: 37,
    expectedMonthly: 29,
    expectedBi: 6,
  };

  {
    const env = createMockEnvironment();
    await env.plotsService.bookPlot('plot-123', { customerId: 'cust-123', paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom bookPlot failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], customPlan, 'plots.bookPlot (custom)');
    console.log('  ✓ plots.bookPlot: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.completeMemberRegistration('cust-123', { plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', membershipNo: 'PV-MEM-001', fatherOrHusbandName: 'F', phone: '03001234567', email: 'e@x.com', mailingAddress: 'A', nokName: 'N', nokCnic: '1234512345672', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom completeMemberRegistration failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], customPlan, 'completeMemberRegistration (custom)');
    console.log('  ✓ customers.completeMemberRegistration: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.createCustomerWithBooking({ fullName: 'N', membershipNo: 'PV-MEM-002', cnic: '1234512345678', phone: '03001234567', email: 'e@x.com', fatherOrHusbandName: 'F', mailingAddress: 'A', nokName: 'N', plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom createCustomerWithBooking failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], customPlan, 'createCustomerWithBooking (custom)');
    console.log('  ✓ customers.createCustomerWithBooking: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.addBookingToCustomer('cust-123', { plotId: 'plot-123', paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom addBookingToCustomer failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], customPlan, 'addBookingToCustomer (custom)');
    console.log('  ✓ customers.addBookingToCustomer: Super Admin succeeded with 20% down, 10% bi');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.setPaymentPlanForHeldPlot('cust-123', 'plot-123', { paymentType: 'installment', installmentPlan: customPlan } as any, superAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Super admin custom setPaymentPlanForHeldPlot failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], customPlan, 'setPaymentPlanForHeldPlot (custom)');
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
    expectedRows: 37,
    expectedMonthly: 29,
    expectedBi: 6,
  };

  {
    const env = createMockEnvironment();
    await env.plotsService.bookPlot('plot-123', { customerId: 'cust-123', paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard bookPlot failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], standardPlan, 'plots.bookPlot (standard)');
    console.log('  ✓ plots.bookPlot: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.completeMemberRegistration('cust-123', { plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', membershipNo: 'PV-MEM-001', fatherOrHusbandName: 'F', phone: '03001234567', email: 'e@x.com', mailingAddress: 'A', nokName: 'N', nokCnic: '1234512345672', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard completeMemberRegistration failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], standardPlan, 'completeMemberRegistration (standard)');
    console.log('  ✓ customers.completeMemberRegistration: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    await env.customersService.createCustomerWithBooking({ fullName: 'N', membershipNo: 'PV-MEM-004', cnic: '1234512345678', phone: '03001234567', email: 'e@x.com', fatherOrHusbandName: 'F', mailingAddress: 'A', nokName: 'N', plotId: 'plot-123', paymentType: 'installment', portalPassword: 'Password123!', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard createCustomerWithBooking failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], standardPlan, 'createCustomerWithBooking (standard)');
    console.log('  ✓ customers.createCustomerWithBooking: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.addBookingToCustomer('cust-123', { plotId: 'plot-123', paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard addBookingToCustomer failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], standardPlan, 'addBookingToCustomer (standard)');
    console.log('  ✓ customers.addBookingToCustomer: Sub-Admin succeeded with standard 25% / 28.8%');
  }
  {
    const env = createMockEnvironment();
    env.mockCustomer.registrationStatus = 'complete';
    await env.customersService.setPaymentPlanForHeldPlot('cust-123', 'plot-123', { paymentType: 'installment', installmentPlan: standardPlan } as any, subAdminSession);
    assert(env.recordedPaymentRows.length === 37, 'Sub-admin standard setPaymentPlanForHeldPlot failed');
    verifySavedInstallmentPlan(env.recordedBookings[env.recordedBookings.length - 1], standardPlan, 'setPaymentPlanForHeldPlot (standard)');
    console.log('  ✓ customers.setPaymentPlanForHeldPlot: Sub-Admin succeeded with standard 25% / 28.8%');
  }

  // =========================================================================
  // CHECK 5: Price-change regeneration in plots.service
  // =========================================================================
  console.log('\n--- CHECK 5: Price-change regeneration in plots.service ---');

  // 5a. CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS guard blocks price update
  {
    const env = createMockEnvironment();
    env.mockBooking.payments = [
      {
        id: 'pay-down-1',
        feeType: FeeType.plot_downpayment,
        paidAmount: 625000,
        amount: 625000,
        status: PaymentStatus.paid,
      },
    ];
    let threwConflict = false;
    try {
      await env.plotsService.updatePlotPrice('plot-123', { price: 3000000 }, superAdminSession);
    } catch (err: any) {
      assert(err instanceof ConflictException, `Expected ConflictException, got ${err}`);
      const res = err.getResponse();
      assert(res?.error === 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS', `Expected error CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS, got ${res?.error}`);
      threwConflict = true;
    }
    assert(threwConflict, 'Price change with paid records must throw CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS');
    console.log('  ✓ 5a: CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS correctly blocked price update when paid records exist');
  }

  // 5b. Legacy booking without scheduleVersion regenerates old shape (matches 1ec0ddb baseline)
  {
    const env = createMockEnvironment();
    const oldPrice = 2500000;
    const newPrice = 3000000;
    const legacyPlan = {
      planYears: 1,
      totalPayment: oldPrice,
      downpayment: 625000,
    };
    env.mockBooking.installmentPlan = legacyPlan;
    // Unpaid legacy payment records (12 rows for 1 year v1)
    const initialV1Schedule = baselineV1Generator({
      plotPriceRupees: oldPrice,
      planYears: 1,
      bookingDate: FIXED_BOOKING_DATE,
    });
    env.mockBooking.payments = initialV1Schedule.map((s, idx) => ({
      id: `legacy-${idx}`,
      feeType: s.feeType,
      installmentNumber: s.installmentNumber,
      dueDate: s.dueDate,
      amount: s.amount,
      paidAmount: 0,
      status: PaymentStatus.pending,
    }));

    await env.plotsService.updatePlotPrice('plot-123', { price: newPrice }, superAdminSession);

    // Verify booking installment plan does NOT have scheduleVersion 2
    const updatedBooking = env.mockBooking;
    assert(updatedBooking.installmentPlan.scheduleVersion !== 2, 'Legacy booking must not have scheduleVersion 2');
    assert(updatedBooking.installmentPlan.totalPayment === newPrice, `totalPayment must be ${newPrice}`);

    // Verify newly generated bills match baselineV1Generator for newPrice (3,000,000)
    const expectedV1Schedule = baselineV1Generator({
      plotPriceRupees: newPrice,
      planYears: 1,
      bookingDate: FIXED_BOOKING_DATE,
    });

    assert(env.recordedPaymentRows.length === expectedV1Schedule.length, `Regenerated rows count mismatch: expected ${expectedV1Schedule.length}, got ${env.recordedPaymentRows.length}`);
    for (let i = 0; i < expectedV1Schedule.length; i++) {
      const exp = expectedV1Schedule[i];
      const actual = env.recordedPaymentRows[i];
      assert(actual.feeType === exp.feeType, `Row ${i} feeType mismatch: expected ${exp.feeType}, got ${actual.feeType}`);
      assert(actual.installmentNumber === exp.installmentNumber, `Row ${i} installmentNumber mismatch`);
      assert(Math.abs(actual.amount - exp.amount) < 0.01, `Row ${i} amount mismatch: expected ${exp.amount}, got ${actual.amount}`);
      assert(actual.dueDate.toISOString() === exp.dueDate.toISOString(), `Row ${i} dueDate mismatch`);
    }
    console.log('  ✓ 5b: Legacy booking without scheduleVersion regenerated old shape exactly matching 1ec0ddb baseline (12 rows)');
  }

  // 5c. Version 2 booking uses stored percentages upon price change
  {
    const env = createMockEnvironment();
    const oldPrice = 2500000;
    const newPrice = 3000000;
    // Version 2 booking: 1 yr, 20% down, 0% bi-annual (downPaymentBp: 2000, biannualBp: 0)
    const v2Plan = {
      scheduleVersion: 2,
      planYears: 1,
      downPaymentBp: 2000,
      biannualBp: 0,
      possessionBp: 800,
      monthlyBp: 7200,
      totalPayment: oldPrice,
      downpayment: 500000,
      rowCount: 13,
      monthlyInstallmentCount: 11,
      biannualInstallmentCount: 0,
      numberOfInstallments: 11,
    };
    env.mockBooking.installmentPlan = v2Plan;
    // Unpaid v2 payment records (13 rows)
    const initialV2Schedule = generateSchedule({
      plotPriceRupees: oldPrice,
      planYears: 1,
      downPaymentBp: 2000,
      biannualBp: 0,
      bookingDate: FIXED_BOOKING_DATE,
      scheduleVersion: 2,
    });
    env.mockBooking.payments = initialV2Schedule.rows.map((s, idx) => ({
      id: `v2-${idx}`,
      feeType: s.feeType,
      installmentNumber: s.installmentNumber,
      dueDate: s.dueDate,
      amount: s.amount,
      paidAmount: 0,
      status: PaymentStatus.pending,
    }));

    await env.plotsService.updatePlotPrice('plot-123', { price: newPrice }, superAdminSession);

    const updatedBooking = env.mockBooking;
    const updatedPlan = updatedBooking.installmentPlan;
    assert(updatedPlan.scheduleVersion === 2, 'Version 2 booking must retain scheduleVersion 2');
    assert(updatedPlan.downPaymentBp === 2000, 'Version 2 booking must retain stored downPaymentBp');
    assert(updatedPlan.biannualBp === 0, 'Version 2 booking must retain stored biannualBp');
    assert(updatedPlan.possessionBp === 800, 'Version 2 booking must retain possessionBp');
    assert(updatedPlan.monthlyBp === 7200, 'Version 2 booking must retain monthlyBp');
    assert(updatedPlan.totalPayment === newPrice, `totalPayment must be ${newPrice}`);
    assert(updatedPlan.downpayment === 600000, `downpayment must be 600,000 (20%), got ${updatedPlan.downpayment}`);
    assert(updatedPlan.rowCount === 13, `rowCount must be 13, got ${updatedPlan.rowCount}`);

    // Verify regenerated payment records use stored percentages:
    assert(env.recordedPaymentRows.length === 13, `Expected 13 rows, got ${env.recordedPaymentRows.length}`);
    const sum = env.recordedPaymentRows.reduce((s, r) => s + r.amount, 0);
    assert(Math.abs(sum - newPrice) < 0.01, `Sum of regenerated rows must equal ${newPrice}, got ${sum}`);

    // Down payment row: 3,000,000 * 20% = 600,000
    assert(env.recordedPaymentRows[0].feeType === FeeType.plot_downpayment, 'Row 0 must be plot_downpayment');
    assert(Math.abs(env.recordedPaymentRows[0].amount - 600000) < 0.01, `Downpayment expected 600,000, got ${env.recordedPaymentRows[0].amount}`);

    // Possession row: 3,000,000 * 8% = 240,000
    const possRow = env.recordedPaymentRows[env.recordedPaymentRows.length - 1];
    assert(possRow.feeType === FeeType.plot_possession, 'Last row must be plot_possession');
    assert(Math.abs(possRow.amount - 240000) < 0.01, `Possession expected 240,000, got ${possRow.amount}`);

    // Monthly rows (11 rows): Pool = 3,000,000 * 72% = 2,160,000 -> 10 x 196,363.63, 1 x 196,363.70 (remainder: 216,000,000 - 10 * 19,636,363 = 19,636,370 paisa)
    const monthlyRows = env.recordedPaymentRows.filter((r) => r.feeType === FeeType.plot_installment);
    assert(monthlyRows.length === 11, `Expected 11 monthly rows, got ${monthlyRows.length}`);
    for (let i = 0; i < 10; i++) {
      assert(Math.abs(monthlyRows[i].amount - 196363.63) < 0.01, `Monthly row ${i} expected 196,363.63, got ${monthlyRows[i].amount}`);
    }
    assert(Math.abs(monthlyRows[10].amount - 196363.70) < 0.01, `Last monthly row expected 196,363.70, got ${monthlyRows[10].amount}`);

    console.log('  ✓ 5c: Version 2 booking regenerated using stored basis points (20% down, 0% bi, 72% monthly, 8% poss)');
  }

  // =========================================================================
  // CHECK 6: Real maybeAllotIfFullyPaid on 0% bi-annual plan (no bi-annual rows)
  // =========================================================================
  console.log('\n--- CHECK 6: Real maybeAllotIfFullyPaid on 0% bi-annual plan ---');
  {
    const env = createMockEnvironment();
    const plotPrice = 2500000;
    // Vector 3: 1 yr, 20% down, 0% bi-annual -> 13 rows (1 down, 11 monthly, 1 possession, 0 bi-annual)
    const scheduleRes = generateSchedule({
      plotPriceRupees: plotPrice,
      planYears: 1,
      downPaymentPercent: 20,
      biannualPercent: 0,
      bookingDate: FIXED_BOOKING_DATE,
      scheduleVersion: 2,
    });

    assert(scheduleRes.rowCount === 13, `Expected 13 rows, got ${scheduleRes.rowCount}`);
    assert(scheduleRes.biannualInstallmentCount === 0, 'Must have 0 bi-annual installments');

    const paymentRecords: any[] = scheduleRes.rows.map((row, idx) => ({
      id: `pay-row-${idx}`,
      bookingId: 'book-123',
      feeType: row.feeType,
      installmentNumber: row.installmentNumber,
      dueDate: row.dueDate,
      amount: row.amount,
      paidAmount: 0,
      status: PaymentStatus.pending,
      allocations: [],
    }));

    env.mockBooking.payments = paymentRecords;
    env.mockPlot.status = PlotStatus.booked;

    const mockTxForAllot: any = {
      booking: {
        findUnique: async () => ({
          ...env.mockBooking,
          plot: env.mockPlot,
        }),
      },
      paymentRecord: {
        findMany: async () => paymentRecords,
        update: async ({ where, data }: any) => {
          const rec = paymentRecords.find((r) => r.id === where.id);
          if (rec) Object.assign(rec, data);
          return rec;
        },
      },
      plot: {
        updateMany: async ({ where, data }: any) => {
          if (where?.status && env.mockPlot.status !== where.status) {
            return { count: 0 };
          }
          Object.assign(env.mockPlot, data);
          return { count: 1 };
        },
      },
      plotStatusHistory: {
        create: async () => ({ id: 'hist-1' }),
      },
    };

    // Stage 1: All rows pending. Plot must stay booked.
    let allotted = await maybeAllotIfFullyPaid(mockTxForAllot, 'book-123', 'admin-super');
    assert(allotted === false, 'Stage 1: Plot must not be allotted when all rows are unpaid');
    assert(env.mockPlot.status === PlotStatus.booked, 'Stage 1: Plot status must remain booked');
    console.log('  ✓ 6.1: Plot stays booked when payments are pending');

    // Stage 2: Down payment paid. Plot must stay booked.
    paymentRecords[0].status = PaymentStatus.paid;
    paymentRecords[0].paidAmount = paymentRecords[0].amount;
    allotted = await maybeAllotIfFullyPaid(mockTxForAllot, 'book-123', 'admin-super');
    assert(allotted === false, 'Stage 2: Plot must not be allotted when only downpayment is paid');
    assert(env.mockPlot.status === PlotStatus.booked, 'Stage 2: Plot status must remain booked');
    console.log('  ✓ 6.2: Plot stays booked when only down payment is paid');

    // Stage 3: Down payment + first 10 monthly installments paid. Plot must stay booked.
    for (let i = 1; i <= 10; i++) {
      paymentRecords[i].status = PaymentStatus.paid;
      paymentRecords[i].paidAmount = paymentRecords[i].amount;
    }
    allotted = await maybeAllotIfFullyPaid(mockTxForAllot, 'book-123', 'admin-super');
    assert(allotted === false, 'Stage 3: Plot must not be allotted when partial installments are paid');
    assert(env.mockPlot.status === PlotStatus.booked, 'Stage 3: Plot status must remain booked');
    console.log('  ✓ 6.3: Plot stays booked when down payment and partial installments are paid');

    // Stage 4: Down payment + ALL 11 monthly installments paid, BUT POSSESSION IS UNPAID. Plot must stay booked!
    paymentRecords[11].status = PaymentStatus.paid;
    paymentRecords[11].paidAmount = paymentRecords[11].amount;
    allotted = await maybeAllotIfFullyPaid(mockTxForAllot, 'book-123', 'admin-super');
    assert(allotted === false, 'Stage 4: Plot must not be allotted when possession is unpaid');
    assert(env.mockPlot.status === PlotStatus.booked, 'Stage 4: Plot status must remain booked');
    console.log('  ✓ 6.4: Plot stays booked when all installments are paid but possession is unpaid');

    // Stage 5: Possession paid! Now ALL rows are paid. Plot becomes allotted!
    paymentRecords[12].status = PaymentStatus.paid;
    paymentRecords[12].paidAmount = paymentRecords[12].amount;
    allotted = await maybeAllotIfFullyPaid(mockTxForAllot, 'book-123', 'admin-super');
    assert(allotted === true, 'Stage 5: maybeAllotIfFullyPaid must return true when all rows including possession are paid');
    assert(env.mockPlot.status === PlotStatus.allotted, `Stage 5: Plot status must transition to allotted, got ${env.mockPlot.status}`);
    console.log('  ✓ 6.5: Plot transitions to allotted when downpayment, all installments, and possession are paid on 0% bi-annual plan');
  }

  console.log('\n===============================================================');
  console.log('ALL 6 VERIFICATION GROUPS PASSED WITH FLYING COLORS!');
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
