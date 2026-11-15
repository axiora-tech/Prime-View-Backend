import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { PrismaService } from '../src/prisma/prisma.service';
import { CustomersService } from '../src/customers/customers.service';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { RealtimeService } from '../src/realtime/realtime.service';

describe('Customer Strike Revocation & RLS Immutability Suite', () => {
  let prisma: PrismaService;
  let customersService: CustomersService;
  let receiptsService: ReceiptsService;
  let testCustomerId: string;
  const testBlockId = 'abbott';
  let testPlotId: string;
  let testBookingId: string;
  let testStrikeId: string;
  let testStrikeId2: string;

  const mockRealtime = {
    broadcast: () => Promise.resolve(),
    emitToUser: () => Promise.resolve(),
  } as unknown as RealtimeService;

  before(async () => {
    prisma = new PrismaService();
    await prisma.onModuleInit();
    customersService = new CustomersService(prisma, mockRealtime);
    receiptsService = new ReceiptsService(prisma, mockRealtime);

    const timestamp = Date.now();
    testPlotId = `test-plot-strike-${timestamp}`;
    testCustomerId = `test-cust-strike-${timestamp}`;
    testBookingId = `test-bk-strike-${timestamp}`;
    testStrikeId = `test-strk-${timestamp}-1`;
    testStrikeId2 = `test-strk-${timestamp}-2`;

    await prisma.withScopedSession({ role: 'super_admin' }, async (tx) => {
      await tx.plot.create({
        data: {
          id: testPlotId,
          plotNumber: `TST-${timestamp}`,
          blockId: testBlockId,
          size: '10 Marla',
          category: 'residential',
          plotType: 'residential',
          status: 'booked',
          price: 1000000,
        },
      });

      await tx.customer.create({
        data: {
          id: testCustomerId,
          membershipNo: `MEM-${timestamp}`,
          fullName: 'Test Strike Member',
          phone: `+92300${String(timestamp).slice(-7)}`,
          cnic: `${String(timestamp).slice(0, 5)}-${String(timestamp).slice(5, 12)}-1`,
          accountStatus: 'suspended', // Start suspended to verify revoking strike NEVER reinstates!
          registrationStatus: 'complete',
          strikeCount: 2,
        },
      });

      await tx.booking.create({
        data: {
          id: testBookingId,
          plotId: testPlotId,
          customerId: testCustomerId,
          bookingDate: new Date(),
          paymentType: 'installment',
          createdByAdminId: 'admin-1',
          status: 'active',
        },
      });

      // Insert 2 initial strikes
      await tx.customerStrike.create({
        data: {
          id: testStrikeId,
          customerId: testCustomerId,
          reason: 'Initial test infraction note',
          assignedBy: 'Super Administrator',
          status: 'active',
        },
      });

      await tx.customerStrike.create({
        data: {
          id: testStrikeId2,
          customerId: testCustomerId,
          reason: 'Second test infraction note',
          assignedBy: 'Super Administrator',
          status: 'active',
        },
      });
    });
  });

  after(async () => {
    try {
      await prisma.withScopedSession({ role: 'super_admin' }, async (tx) => {
        await tx.customerStrike.deleteMany({ where: { customerId: testCustomerId } });
        await tx.receiptSubmission.deleteMany({ where: { customerId: testCustomerId } });
        await tx.booking.deleteMany({ where: { customerId: testCustomerId } });
        await tx.plot.deleteMany({ where: { id: testPlotId } });
        await tx.customer.deleteMany({ where: { id: testCustomerId } });
      });
    } catch {
      // Ignore cleanup error
    }
    await prisma.$disconnect();
  });

  it('1. Rejects strike revocation with empty or whitespace reason', async () => {
    const session = {
      role: 'super_admin',
      adminId: 'admin-1',
      fullName: 'Super Administrator',
    };

    await assert.rejects(
      async () => {
        await customersService.revokeStrike(testCustomerId, testStrikeId, { reason: '   ' }, session);
      },
      (err: any) => {
        assert.equal(err?.response?.error, 'REASON_REQUIRED');
        return true;
      }
    );
  });

  it('2. Rejects unauthorized sub-admin outside assigned blocks', async () => {
    // admin-1794571515632-jso5 is assigned to overseas, commercial, elite (NOT abbott)
    const unauthorizedSession = {
      role: 'sub_admin',
      adminId: 'admin-1794571515632-jso5',
      fullName: 'Umer (Sub Admin)',
      username: 'umer',
      permissions: { can_view_customers: true },
      assignedBlocks: ['overseas', 'commercial', 'elite'],
    };

    await assert.rejects(
      async () => {
        await customersService.revokeStrike(
          testCustomerId,
          testStrikeId,
          { reason: 'Attempted unauthorized revocation' },
          unauthorizedSession
        );
      },
      (err: any) => {
        assert.equal(err?.response?.error, 'OUT_OF_SCOPE');
        return true;
      }
    );
  });

  it('3. Successfully revokes individual strike with super_admin session', async () => {
    const session = {
      role: 'super_admin',
      adminId: 'admin-1',
      fullName: 'Super Administrator',
      username: 'admin',
    };

    const result = await customersService.revokeStrike(
      testCustomerId,
      testStrikeId,
      { reason: 'Customer provided valid verification slip at secretariat' },
      session
    );

    assert.equal(result.ok, true);
    assert.equal(result.strike.status, 'revoked');
    assert.equal(result.strike.revokedById, 'admin-1');
    assert.equal(result.strike.revokedByName, 'Super Administrator');
    assert.equal(result.strike.revokedReason, 'Customer provided valid verification slip at secretariat');
    assert.equal(result.strikeCount, 1); // Started at 2, now 1 active strike

    // Verify Customer record in database
    const customerInDb = await prisma.customer.findUnique({ where: { id: testCustomerId } });
    assert.equal(customerInDb?.strikeCount, 1);
    // Requirement 10: accountStatus remains suspended (never reinstated automatically)
    assert.equal(customerInDb?.accountStatus, 'suspended');

    // Verify original strike issuance fields were preserved
    const strikeInDb = await prisma.customerStrike.findUnique({ where: { id: testStrikeId } });
    assert.equal(strikeInDb?.reason, 'Initial test infraction note');
    assert.equal(strikeInDb?.assignedBy, 'Super Administrator');
    assert.equal(strikeInDb?.status, 'revoked');

    // Verify AuditEntry
    const audit = await prisma.auditEntry.findFirst({
      where: { action: 'STRIKE_REVOKED', entityId: testStrikeId },
    });
    assert.ok(audit, 'AuditEntry for STRIKE_REVOKED must exist');
    assert.equal(audit?.actorId, 'admin-1');
  });

  it('4. Rejects duplicate revocation on already revoked strike', async () => {
    const session = {
      role: 'super_admin',
      adminId: 'admin-1',
      fullName: 'Super Administrator',
    };

    await assert.rejects(
      async () => {
        await customersService.revokeStrike(
          testCustomerId,
          testStrikeId,
          { reason: 'Trying to revoke again' },
          session
        );
      },
      (err: any) => {
        assert.equal(err?.response?.error, 'STRIKE_ALREADY_REVOKED');
        return true;
      }
    );
  });

  it('5. Successfully revokes strike with authorized sub-admin (assigned block)', async () => {
    // admin-1794498805179-aenj is assigned to abbott
    const authorizedSubAdmin = {
      role: 'sub_admin',
      adminId: 'admin-1794498805179-aenj',
      fullName: 'Taifoor Farid',
      username: 'taifoorfarid',
      permissions: { can_view_customers: true },
      assignedBlocks: ['abbott', 'royal'],
    };

    const result = await customersService.revokeStrike(
      testCustomerId,
      testStrikeId2,
      { reason: 'Authorized block admin resolved compliance dispute' },
      authorizedSubAdmin
    );

    assert.equal(result.ok, true);
    assert.equal(result.strike.status, 'revoked');
    assert.equal(result.strike.revokedById, 'admin-1794498805179-aenj');
    assert.equal(result.strike.revokedByName, 'Taifoor Farid');
    assert.equal(result.strikeCount, 0); // Now 0 active strikes

    const customerInDb = await prisma.customer.findUnique({ where: { id: testCustomerId } });
    assert.equal(customerInDb?.strikeCount, 0);
    assert.equal(customerInDb?.accountStatus, 'suspended'); // Still suspended
  });

  it('6. PostgreSQL Trigger: Blocks changing original issuance fields', async () => {
    await assert.rejects(
      async () => {
        await prisma.$executeRawUnsafe(
          `UPDATE "CustomerStrike" SET "reason" = 'Tampered reason' WHERE id = '${testStrikeId}';`
        );
      },
      (err: any) => {
        const msg = String(err?.message || '');
        assert.ok(
          msg.includes('CustomerStrike historical issuance fields are immutable') ||
          err?.code === 'P2010',
          `Expected immutability check error, got: ${msg}`
        );
        return true;
      }
    );
  });

  it('7. PostgreSQL Trigger: Blocks reactivating a revoked strike', async () => {
    await assert.rejects(
      async () => {
        await prisma.$executeRawUnsafe(
          `UPDATE "CustomerStrike" SET "status" = 'active' WHERE id = '${testStrikeId}';`
        );
      },
      (err: any) => {
        const msg = String(err?.message || '');
        assert.ok(
          msg.includes('Revoked strikes are immutable and cannot be modified or reinstated') ||
          err?.code === 'P2010',
          `Expected cannot reinstate error, got: ${msg}`
        );
        return true;
      }
    );
  });

  it('8. PostgreSQL Trigger: Blocks modifying revocation reason/admin/timestamp after revocation', async () => {
    await assert.rejects(
      async () => {
        await prisma.$executeRawUnsafe(
          `UPDATE "CustomerStrike" SET "revokedReason" = 'Changed later by someone' WHERE id = '${testStrikeId}';`
        );
      },
      (err: any) => {
        const msg = String(err?.message || '');
        assert.ok(
          msg.includes('Revoked strikes are immutable and cannot be modified or reinstated') ||
          err?.code === 'P2010',
          `Expected cannot modify revoked metadata error, got: ${msg}`
        );
        return true;
      }
    );
  });

  it('9. PostgreSQL Trigger: Blocks updating revocation metadata without valid active-to-revoked transition', async () => {
    // Create an active strike
    const tempActiveStrikeId = `test-strk-temp-${Date.now()}`;
    await prisma.customerStrike.create({
      data: {
        id: tempActiveStrikeId,
        customerId: testCustomerId,
        reason: 'Temporary active strike',
        assignedBy: 'Admin',
        status: 'active',
      },
    });

    try {
      await assert.rejects(
        async () => {
          // Attempt to set revokedReason while keeping status = 'active'
          await prisma.$executeRawUnsafe(
            `UPDATE "CustomerStrike" SET "revokedReason" = 'Sneaky metadata' WHERE id = '${tempActiveStrikeId}';`
          );
        },
        (err: any) => {
          const msg = String(err?.message || '');
          assert.ok(
            msg.includes('Cannot set revocation metadata without revoking the strike') ||
            err?.code === 'P2010',
            `Expected active-to-revoked transition error, got: ${msg}`
          );
          return true;
        }
      );
    } finally {
      await prisma.customerStrike.deleteMany({ where: { id: tempActiveStrikeId } });
    }
  });

  it('10. PostgreSQL RLS: Blocks customer/member role from updating CustomerStrike', async () => {
    const memberSession = {
      role: 'customer',
      customerId: testCustomerId,
    };

    // Under member scoped session, UPDATE CustomerStrike should fail or affect 0 rows
    const res = await prisma.withScopedSession(memberSession, async (tx) => {
      return tx.$executeRawUnsafe(
        `UPDATE "CustomerStrike" SET "status" = 'revoked', "revokedReason" = 'Bypass' WHERE id = '${testStrikeId2}';`
      );
    });

    // Affected rows must be 0 because member has no UPDATE privilege under RLS
    assert.equal(res, 0, 'Member session must affect 0 rows under RLS');
  });

  it('11. Concurrency: Simultaneous strike assignments, receipt rejections, and revocations keep strikeCount consistent', async () => {
    const session = {
      role: 'super_admin',
      adminId: 'admin-1',
      fullName: 'Super Administrator',
      username: 'admin',
    };

    // Prepare 2 new active strikes for this concurrency test
    const strikeA = `test-c-strk-${Date.now()}-A`;
    const strikeB = `test-c-strk-${Date.now()}-B`;
    await prisma.customerStrike.createMany({
      data: [
        { id: strikeA, customerId: testCustomerId, reason: 'Concurrent target A', assignedBy: 'Admin', status: 'active' },
        { id: strikeB, customerId: testCustomerId, reason: 'Concurrent target B', assignedBy: 'Admin', status: 'active' },
      ],
    });
    await prisma.customer.update({
      where: { id: testCustomerId },
      data: { strikeCount: 2 },
    });

    // Create a dummy receipt submission for the rejectReceipt path
    const testReceiptId = `test-rcpt-c-${Date.now()}`;
    await prisma.receiptSubmission.create({
      data: {
        id: testReceiptId,
        bookingId: testBookingId,
        customerId: testCustomerId,
        amount: 50000,
        submissionDate: new Date(),
        status: 'pending',
        receiptNumber: `R-C-${Date.now()}`,
      },
    });

    // Launch simultaneous operations in parallel:
    // Op 1: assignStrike
    // Op 2: revokeStrike (strikeA)
    // Op 3: rejectReceipt with assignStrike: true
    // Op 4: revokeStrike (strikeB)
    const p1 = customersService.assignStrike(testCustomerId, { reason: 'Concurrent assignment 1' }, session);
    const p2 = customersService.revokeStrike(testCustomerId, strikeA, { reason: 'Concurrent revocation A' }, session);
    const p3 = receiptsService.rejectReceipt(testReceiptId, { rejectionReason: 'Invalid deposit', assignStrike: true, strikeReason: 'Bounced deposit' }, session);
    const p4 = customersService.revokeStrike(testCustomerId, strikeB, { reason: 'Concurrent revocation B' }, session);

    const results = await Promise.all([p1, p2, p3, p4]);
    assert.equal(results.length, 4);

    // After all 4 concurrent operations resolve:
    // Net change: Started with 2 strikes (strikeA, strikeB).
    // Revoked: strikeA (-1), strikeB (-1) -> 0
    // Assigned: p1 (+1), p3 (+1) -> 2 active strikes.
    // Query actual active strikes from DB directly
    const actualActiveStrikesCount = await prisma.customerStrike.count({
      where: { customerId: testCustomerId, status: 'active' },
    });

    const customerInDb = await prisma.customer.findUnique({
      where: { id: testCustomerId },
    });

    // Invariant verification: Customer.strikeCount must EXACTLY equal actual active CustomerStrike count!
    assert.equal(
      customerInDb?.strikeCount,
      actualActiveStrikesCount,
      `Invariant violation: Customer.strikeCount (${customerInDb?.strikeCount}) !== actual active strikes (${actualActiveStrikesCount})`
    );
    assert.equal(actualActiveStrikesCount, 2);
  });
});
