import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { CustomersService } from '../src/customers/customers.service';

describe('PERF-06: Customer Directory Filter Composition Regression Test Suite', () => {
  function createMockPrismaService(opts: {
    totalCount?: number;
    customers?: any[];
    rawAggs?: any[];
  } = {}) {
    let capturedCountArgs: any = null;
    let capturedFindManyArgs: any = null;
    let capturedQueryRawArgs: any = null;

    const mockTx = {
      customer: {
        count: async (args: any) => {
          if (!capturedCountArgs) capturedCountArgs = args;
          return opts.totalCount !== undefined ? opts.totalCount : (opts.customers ? opts.customers.length : 0);
        },
        findMany: async (args: any) => {
          capturedFindManyArgs = args;
          return opts.customers || [];
        },
      },
      $queryRaw: async (query: any, ...params: any[]) => {
        capturedQueryRawArgs = { query, params };
        return opts.rawAggs || [];
      },
    };

    const mockPrisma = {
      getCapturedCountArgs: () => capturedCountArgs,
      getCapturedFindManyArgs: () => capturedFindManyArgs,
      getCapturedQueryRawArgs: () => capturedQueryRawArgs,
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        return callback(mockTx);
      },
    };

    return mockPrisma;
  }

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'super-admin-uuid',
    username: 'superadmin',
  };

  const subAdminSession = {
    role: 'sub_admin',
    adminId: 'sub-admin-uuid',
    username: 'subadmin',
    assignedBlocks: ['abbott', 'royal'],
  };

  test('1. "strikes" without search preserves the existing strikes filter', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'strikes',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(where, 'where clause must exist');
    assert.ok(Array.isArray(where.AND), 'where clause must use AND composition');
    assert.equal(where.AND.length, 1);

    const strikesCondition = where.AND[0];
    assert.deepEqual(strikesCondition, {
      OR: [
        { strikeCount: { gt: 0 } },
        { strikes: { some: {} } },
      ],
    });
  });

  test('2. "strikes" with search preserves BOTH the strikes condition and search alternatives', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'strikes',
      search: 'Ali',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(where, 'where clause must exist');
    assert.ok(Array.isArray(where.AND), 'where clause must use AND composition');
    assert.equal(where.AND.length, 2, 'Must contain both strikes filter and search filter');

    // Condition 0: Strikes filter
    assert.deepEqual(where.AND[0], {
      OR: [
        { strikeCount: { gt: 0 } },
        { strikes: { some: {} } },
      ],
    });

    // Condition 1: Search filter
    assert.ok(Array.isArray(where.AND[1].OR), 'Search condition must have OR array');
    assert.deepEqual(where.AND[1], {
      OR: [
        { id: 'Ali' },
        { fullName: { contains: 'Ali', mode: 'insensitive' } },
        { membershipNo: { contains: 'Ali', mode: 'insensitive' } },
        { cnic: { contains: 'Ali', mode: 'insensitive' } },
        { phone: { contains: 'Ali', mode: 'insensitive' } },
        { email: { contains: 'Ali', mode: 'insensitive' } },
        { bookings: { some: { plot: { plotNumber: { contains: 'Ali', mode: 'insensitive' } } } } },
        { bookings: { some: { plot: { blockId: { contains: 'Ali', mode: 'insensitive' } } } } },
      ],
    });

    // Ensure count query receives identical composed conditions
    const countWhere = mockPrisma.getCapturedCountArgs().where;
    assert.deepEqual(countWhere, where, 'Count query must use identical composed where clause');
  });

  test('3. "active" with search preserves both conditions', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'active',
      search: '03001234567',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 2);

    // Active status filter
    assert.deepEqual(where.AND[0], {
      accountStatus: 'active',
      registrationStatus: 'complete',
    });

    // Search filter
    assert.equal(where.AND[1].OR.length, 8);
    assert.equal(where.AND[1].OR[4].phone.contains, '03001234567');
  });

  test('4. "suspended" with search preserves both conditions', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'suspended',
      search: '37405',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 2);

    assert.deepEqual(where.AND[0], {
      accountStatus: 'suspended',
    });

    assert.equal(where.AND[1].OR.length, 8);
    assert.equal(where.AND[1].OR[3].cnic.contains, '37405');
  });

  test('5. "needs_registration" with search preserves both conditions', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'needs_registration',
      search: 'PV-',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 2);

    assert.deepEqual(where.AND[0], {
      registrationStatus: 'minimal',
    });

    assert.equal(where.AND[1].OR.length, 8);
    assert.equal(where.AND[1].OR[2].membershipNo.contains, 'PV-');
  });

  test('6. Search without a status filter preserves existing search behavior', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      search: 'P-101',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 1);

    assert.equal(where.AND[0].OR.length, 8);
    assert.deepEqual(where.AND[0].OR[6], {
      bookings: { some: { plot: { plotNumber: { contains: 'P-101', mode: 'insensitive' } } } },
    });
  });

  test('7. Status "all" with search preserves existing search behavior', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'all',
      search: 'test@example.com',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 1);

    assert.equal(where.AND[0].OR.length, 8);
    assert.deepEqual(where.AND[0].OR[5], {
      email: { contains: 'test@example.com', mode: 'insensitive' },
    });
  });

  test('8. Assigned-block restrictions remain present for non-super-admin sessions', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    // Sub-admin with status and search
    await service.findAll(subAdminSession, {
      page: 1,
      pageSize: 25,
      status: 'strikes',
      search: 'Hassan',
    });

    const where = mockPrisma.getCapturedFindManyArgs().where;
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 3, 'Must contain assigned-block scope, strikes filter, and search filter');

    // Condition 0: Sub-admin assigned blocks scope
    assert.deepEqual(where.AND[0], {
      bookings: {
        some: {
          plot: {
            blockId: { in: ['abbott', 'royal'] },
          },
        },
      },
    });

    // Condition 1: Strikes filter
    assert.deepEqual(where.AND[1], {
      OR: [
        { strikeCount: { gt: 0 } },
        { strikes: { some: {} } },
      ],
    });

    // Condition 2: Search filter
    assert.equal(where.AND[2].OR[1].fullName.contains, 'Hassan');
  });

  test('9. Pagination and page size remain unchanged', async () => {
    const mockPrisma = createMockPrismaService();
    const service = new CustomersService(mockPrisma as any, {} as any);

    await service.findAll(superAdminSession, {
      page: 3,
      pageSize: 15,
      status: 'active',
      search: 'Ahmed',
    });

    const findManyArgs = mockPrisma.getCapturedFindManyArgs();
    assert.equal(findManyArgs.skip, (3 - 1) * 15);
    assert.equal(findManyArgs.take, 15);
  });

  test('10. The response shape and total count behavior remain unchanged', async () => {
    const dummyCustomer = {
      id: 'cust-1',
      membershipNo: 'PV-101',
      fullName: 'Muhammad Ali',
      phone: '03001234567',
      cnic: '37405-1234567-1',
      email: 'ali@example.com',
      fatherOrHusbandName: 'Father Ali',
      nokName: 'NOK Ali',
      nokCnic: '37405-7654321-1',
      mailingAddress: 'House 1, Street 2',
      city: 'Islamabad',
      createdDate: new Date('2026-01-15T10:00:00Z'),
      accountStatus: 'active',
      registrationStatus: 'complete',
      credentialsPending: false,
      documents: [{ fileUrl: 'https://cdn.example.com/photo.jpg' }],
      strikes: [{ id: 'st-1', reason: 'Late payment', assignedAt: new Date('2026-02-01T10:00:00Z'), assignedBy: 'Super Admin' }],
      _count: { strikes: 1, bookings: 1 },
      bookings: [
        {
          id: 'booking-1',
          paymentType: 'installment',
          bookingDate: new Date('2026-01-20T10:00:00Z'),
          installmentPlan: { totalPayment: 2500000 },
          paperInstallmentRef: null,
          plot: {
            id: 'plot-1',
            blockId: 'royal',
            plotNumber: 'R-101',
            size: '5 Marla',
            price: 2500000,
            category: 'residential',
            block: { name: 'Royal Block' },
          },
        },
      ],
    };

    const mockPrisma = createMockPrismaService({
      totalCount: 42,
      customers: [dummyCustomer],
      rawAggs: [
        {
          bookingId: 'booking-1',
          billsCount: 5,
          totalPaid: 500000,
          installmentsPaidCount: 2,
          installmentsDueCount: 3,
        },
      ],
    });

    const service = new CustomersService(mockPrisma as any, {} as any);

    const result = await service.findAll(superAdminSession, {
      page: 2,
      pageSize: 10,
      status: 'active',
      search: 'Ali',
    });

    assert.equal(result.total, 42);
    assert.equal(result.page, 2);
    assert.equal(result.pageSize, 10);
    assert.equal(result.customers.length, 1);

    const c = result.customers[0];
    assert.equal(c.id, 'cust-1');
    assert.equal(c.membershipNo, 'PV-101');
    assert.equal(c.fullName, 'Muhammad Ali');
    assert.equal(c.phone, '03001234567');
    assert.equal(c.cnic, '37405-1234567-1');
    assert.equal(c.applicantPhotoUrl, 'https://cdn.example.com/photo.jpg');
    assert.equal(c.plotCount, 1);
    assert.equal(c.totalPaid, 500000);
    assert.equal(c.outstandingTotal, 2000000);
    assert.equal(c.installmentsPaidCount, 2);
    assert.equal(c.installmentsDueCount, 3);
    assert.equal(c.plots[0].plotNumber, 'R-101');
    assert.equal(c.plots[0].blockName, 'Royal Block');
  });
});

