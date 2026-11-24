import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import * as bcrypt from 'bcrypt';
import { ForbiddenException, BadRequestException } from '@nestjs/common';

import { AuthService } from '../src/auth/auth.service';
import { CustomersService } from '../src/customers/customers.service';
import { SalesService } from '../src/sales/sales.service';
import { StorageService } from '../src/storage/storage.service';
import { AdminService } from '../src/admin/admin.service';
import { SweepService } from '../src/sweep/sweep.service';
import { ReservationsService } from '../src/reservations/reservations.service';

describe('Portal Reliability Audit & Security Scoping Regression Suite (Backend)', () => {
  test('1. AuthService.memberLogin performs case-insensitive trimmed membershipNo lookup', async () => {
    const hash = await bcrypt.hash('MemberPass123!', 10);
    let capturedWhere: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          customer: {
            findFirst: async (args: any) => {
              capturedWhere = args.where;
              return {
                id: 'cust-088',
                membershipNo: 'PV-2026-088',
                fullName: 'Audit Member',
                email: 'm88@primeview.pk',
                passwordHash: hash,
                accountStatus: 'active',
                failedLoginAttempts: 0,
                lockedUntil: null,
              };
            },
            update: async () => ({}),
          },
          auditEntry: { create: async () => ({}) },
        }),
    };
    const mockJwt: any = { sign: () => 'jwt-token-088' };
    const authService = new AuthService(mockPrisma, mockJwt);

    const res = await authService.memberLogin(' pv-2026-088 ', 'MemberPass123!');
    assert.equal(res.access_token, 'jwt-token-088');
    assert.deepEqual(capturedWhere, {
      membershipNo: {
        equals: 'pv-2026-088',
        mode: 'insensitive',
      },
    });
  });

  test('2. CustomersService.findOne strips passwordHash, failedLoginAttempts, and lockedUntil before returning', async () => {
    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          customer: {
            findUnique: async () => ({
              id: 'cust-1',
              fullName: 'Salman Member',
              membershipNo: 'PV-2026-088',
              passwordHash: '$2b$10$secret',
              failedLoginAttempts: 2,
              lockedUntil: new Date(),
              accountStatus: 'active',
              bookings: [],
              documents: [],
              strikes: [],
            }),
          },
          customerStrike: {
            findMany: async () => [],
          },
        }),
    };
    const mockStorage: any = {
      generateSignedViewUrl: async () => ({ viewUrl: '' }),
    };
    const customersService = new CustomersService(mockPrisma, mockStorage, { broadcast: () => {} } as any);

    const customer = await customersService.findOne('cust-1', {
      role: 'customer',
      customerId: 'cust-1',
    });

    assert.equal(customer.id, 'cust-1');
    assert.equal('passwordHash' in customer, false, 'passwordHash must never be exposed');
    assert.equal('failedLoginAttempts' in customer, false, 'failedLoginAttempts must never be exposed');
    assert.equal('lockedUntil' in customer, false, 'lockedUntil must never be exposed');
  });

  test('3. SalesService.getSalesHistory propagates database failures instead of converting errors to HTTP 200 empty results', async () => {
    const dbError = new Error('Simulated connection pool timeout');
    const mockPrisma: any = {
      withScopedSession: async () => {
        throw dbError;
      },
    };
    const salesService = new SalesService(mockPrisma);

    await assert.rejects(
      () =>
        salesService.getSalesHistory(
          {
            role: 'super_admin',
            adminId: 'admin-1',
            assignedBlocks: [],
            permissions: {},
          },
          {}
        ),
      (err: any) => err === dbError
    );
  });

  test('4. StorageService.verifyDocumentAccessAuthorization enforces owner, super_admin, and sub_admin block scoping on member-documents', async () => {
    const makePrisma = (blockId: string) => ({
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          societyDocument: {
            findFirst: async () => ({
              id: 'doc-1',
              customerId: 'cust-owner',
              booking: { plot: { blockId } },
            }),
          },
          customerDocument: {
            findFirst: async () => null,
          },
        }),
    });

    const serviceElite = new StorageService(makePrisma('elite') as any);

    // Owner member allowed
    await (serviceElite as any).verifyDocumentAccessAuthorization('member-documents', 'allotment-1.pdf', {
      role: 'customer',
      customerId: 'cust-owner',
    });

    // Cross-member access rejected with 403
    await assert.rejects(
      () =>
        (serviceElite as any).verifyDocumentAccessAuthorization('member-documents', 'allotment-1.pdf', {
          role: 'customer',
          customerId: 'cust-intruder',
        }),
      ForbiddenException
    );

    // Sub-admin without customer permissions rejected with 403
    await assert.rejects(
      () =>
        (serviceElite as any).verifyDocumentAccessAuthorization('member-documents', 'allotment-1.pdf', {
          role: 'sub_admin',
          adminId: 'sub-noperms',
          assignedBlocks: ['elite'],
          permissions: { can_verify_receipts: true },
        }),
      ForbiddenException
    );

    // Sub-admin out-of-scope block rejected with 403
    await assert.rejects(
      () =>
        (serviceElite as any).verifyDocumentAccessAuthorization('member-documents', 'allotment-1.pdf', {
          role: 'sub_admin',
          adminId: 'sub-royal',
          assignedBlocks: ['royal'],
          permissions: { can_view_customers: true },
        }),
      ForbiddenException
    );

    // Sub-admin in-scope block with can_view_customers allowed
    await (serviceElite as any).verifyDocumentAccessAuthorization('member-documents', 'allotment-1.pdf', {
      role: 'sub_admin',
      adminId: 'sub-elite',
      assignedBlocks: ['elite'],
      permissions: { can_view_customers: true },
    });
  });

  test('5. AdminService.getAuditLogs uses deterministic timestamp+id sorting for stable pagination', async () => {
    let capturedOrderBy: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          auditEntry: {
            findMany: async (args: any) => {
              capturedOrderBy = args.orderBy;
              return [];
            },
            count: async () => 0,
          },
        }),
    };
    const adminService = new AdminService(mockPrisma, { broadcast: () => {} } as any);

    await adminService.getAuditLogs({ role: 'super_admin', adminId: 'sa-1' }, { page: 2, pageSize: 10 });
    assert.deepEqual(capturedOrderBy, [{ timestamp: 'desc' }, { id: 'asc' }]);
  });

  test('6. SweepService defaults to >= 60s interval and expired reservations still fail confirmation immediately', async () => {
    const prevEnv = process.env.SWEEP_INTERVAL_MS;
    try {
      delete process.env.SWEEP_INTERVAL_MS;
      const sweep = new SweepService({} as any, { broadcast: () => {} } as any);
      assert.ok((sweep as any).intervalMs >= 60000, 'Default sweep interval must be >= 60000ms');

      const expiredReservation = {
        id: 'res-expired-1',
        plotId: 'plot-e1',
        status: 'active',
        validUntil: new Date(Date.now() - 10_000),
        plot: { id: 'plot-e1', status: 'reserved', blockId: 'elite' },
      };
      const mockPrisma: any = {
        withScopedSession: async (_session: any, fn: any) =>
          fn({
            reservation: { findUnique: async () => expiredReservation },
          }),
      };
      const reservations = new ReservationsService(
        mockPrisma,
        { broadcast: () => {} } as any,
        { bookPlot: async () => { throw new Error('Should not reach bookPlot'); } } as any
      );

      await assert.rejects(
        () => reservations.confirm('res-expired-1', { role: 'super_admin', adminId: 'sa-1' }),
        (err: any) => err instanceof BadRequestException && (err?.getResponse?.() as any)?.error === 'RESERVATION_EXPIRED'
      );
    } finally {
      if (prevEnv !== undefined) {
        process.env.SWEEP_INTERVAL_MS = prevEnv;
      } else {
        delete process.env.SWEEP_INTERVAL_MS;
      }
    }
  });

  test('7. StorageService member-documents excludes cancelled bookings when checking customer block scope', async () => {
    let capturedBookingsWhere: any = null;
    const mockPrisma: any = {
      withScopedSession: async (_session: any, fn: any) =>
        fn({
          societyDocument: { findFirst: async () => null },
          customerDocument: {
            findFirst: async (args: any) => {
              capturedBookingsWhere = args?.include?.customer?.include?.bookings?.where;
              return {
                id: 'cd-1',
                customerId: 'cust-1',
                customer: { bookings: [{ plot: { blockId: 'elite' } }] },
              };
            },
          },
        }),
    };
    const storage = new StorageService(mockPrisma);

    await assert.rejects(
      () =>
        (storage as any).verifyDocumentAccessAuthorization('member-documents', 'cnic-1.jpg', {
          role: 'sub_admin',
          adminId: 'sub-royal',
          assignedBlocks: ['royal'],
          permissions: { can_view_customers: true },
        }),
      ForbiddenException
    );
    assert.deepEqual(capturedBookingsWhere, { status: { notIn: ['cancelled', 'released', 'void'] } });
  });
});
