import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { CustomersService } from '../src/customers/customers.service';
import { CustomersController } from '../src/customers/customers.controller';

describe('Customer Directory: Multi-Page Pagination & Record Progression Test Suite', () => {
  // Generate 25 distinct mock customers
  const totalMockRecords = 25;
  const mockCustomerDb = Array.from({ length: totalMockRecords }, (_, i) => {
    const idx = i + 1;
    return {
      id: `cust-uuid-${String(idx).padStart(3, '0')}`,
      membershipNo: `PV-2026-${String(idx).padStart(4, '0')}`,
      fullName: `Member Number ${idx}`,
      phone: `0300${String(1000000 + idx)}`,
      cnic: `37405-${String(1000000 + idx)}-1`,
      email: `member${idx}@primeview.pk`,
      city: idx % 2 === 0 ? 'Abbottabad' : 'Islamabad',
      createdDate: new Date(Date.now() - (totalMockRecords - idx) * 86400000),
      accountStatus: 'active',
      registrationStatus: 'complete',
      credentialsPending: false,
      strikeCount: 0,
      documents: [],
      strikes: [],
      _count: { strikes: 0, bookings: 1 },
      bookings: [
        {
          id: `book-${idx}`,
          paymentType: 'installment',
          bookingDate: new Date('2026-02-01T10:00:00Z'),
          installmentPlan: { totalPayment: 3000000 },
          paperInstallmentRef: `REF-${idx}`,
          plot: {
            id: `plot-${idx}`,
            blockId: 'block-a',
            plotNumber: `A-${idx}`,
            size: '1 Kanal',
            price: 3000000,
            category: 'residential',
            block: { name: 'Block A' },
          },
        },
      ],
    };
  });

  function createPaginatedPrismaService(records: any[]) {
    let capturedQueries: any[] = [];

    const mockTx = {
      customer: {
        count: async (args: any) => {
          capturedQueries.push({ op: 'count', args });
          // If where has conditions, filter
          if (args?.where?.AND) {
            return records.length;
          }
          return records.length;
        },
        findMany: async (args: any) => {
          capturedQueries.push({ op: 'findMany', args });
          const skip = args?.skip || 0;
          const take = args?.take || 10;
          return records.slice(skip, skip + take);
        },
      },
      booking: {
        count: async () => 0,
      },
      auditEntry: {
        findMany: async () => [],
      },
      $queryRaw: async () => [],
    };

    return {
      withScopedSession: async (_session: any, fn: any) => fn(mockTx),
      getCapturedQueries: () => capturedQueries,
    };
  }

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'super-admin-1',
    username: 'superadmin',
  };

  test('Page 1 returns the first 10 records (index 0 to 9)', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);

    const res = await service.findAll(superAdminSession, {
      page: 1,
      pageSize: 10,
    });

    assert.equal(res.total, 25);
    assert.equal(res.page, 1);
    assert.equal(res.pageSize, 10);
    assert.equal(res.customers.length, 10);
    assert.equal(res.customers[0].id, 'cust-uuid-001');
    assert.equal(res.customers[0].fullName, 'Member Number 1');
    assert.equal(res.customers[9].id, 'cust-uuid-010');
    assert.equal(res.customers[9].fullName, 'Member Number 10');
  });

  test('Page 2 returns the next 10 records (index 10 to 19) with ZERO overlap from Page 1', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);

    const page1Res = await service.findAll(superAdminSession, { page: 1, pageSize: 10 });
    const page2Res = await service.findAll(superAdminSession, { page: 2, pageSize: 10 });

    assert.equal(page2Res.total, 25);
    assert.equal(page2Res.page, 2);
    assert.equal(page2Res.pageSize, 10);
    assert.equal(page2Res.customers.length, 10);
    assert.equal(page2Res.customers[0].id, 'cust-uuid-011');
    assert.equal(page2Res.customers[0].fullName, 'Member Number 11');
    assert.equal(page2Res.customers[9].id, 'cust-uuid-020');
    assert.equal(page2Res.customers[9].fullName, 'Member Number 20');

    // Verification: Absolutely zero overlap between page 1 and page 2 records
    const page1Ids = new Set(page1Res.customers.map((c) => c.id));
    const page2Ids = new Set(page2Res.customers.map((c) => c.id));
    for (const id of page2Ids) {
      assert.equal(page1Ids.has(id), false, `Record ID ${id} on Page 2 must NOT appear on Page 1`);
    }
  });

  test('Page 3 returns the final 5 records (index 20 to 24)', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);

    const page3Res = await service.findAll(superAdminSession, { page: 3, pageSize: 10 });

    assert.equal(page3Res.total, 25);
    assert.equal(page3Res.page, 3);
    assert.equal(page3Res.customers.length, 5);
    assert.equal(page3Res.customers[0].id, 'cust-uuid-021');
    assert.equal(page3Res.customers[0].fullName, 'Member Number 21');
    assert.equal(page3Res.customers[4].id, 'cust-uuid-025');
    assert.equal(page3Res.customers[4].fullName, 'Member Number 25');
  });

  test('Page 4 beyond bounds returns empty customer list while preserving total count', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);

    const page4Res = await service.findAll(superAdminSession, { page: 4, pageSize: 10 });

    assert.equal(page4Res.total, 25);
    assert.equal(page4Res.page, 4);
    assert.equal(page4Res.customers.length, 0);
  });

  test('Controller correctly parses string query params for page and pageSize', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);
    const controller = new CustomersController(service);

    const res = await controller.findAll(superAdminSession, '2', '10', undefined, undefined);

    assert.equal(res.page, 2);
    assert.equal(res.pageSize, 10);
    assert.equal(res.customers.length, 10);
    assert.equal(res.customers[0].id, 'cust-uuid-011');
  });

  test('Controller defaults invalid or negative page numbers safely to 1', async () => {
    const mockPrisma = createPaginatedPrismaService(mockCustomerDb);
    const service = new CustomersService(mockPrisma as any, {} as any);
    const controller = new CustomersController(service);

    const resNegative = await controller.findAll(superAdminSession, '-5', '10', undefined, undefined);
    assert.equal(resNegative.page, 1);
    assert.equal(resNegative.customers[0].id, 'cust-uuid-001');

    const resInvalid = await controller.findAll(superAdminSession, 'abc', '10', undefined, undefined);
    assert.equal(resInvalid.page, 1);
    assert.equal(resInvalid.customers[0].id, 'cust-uuid-001');
  });
});
