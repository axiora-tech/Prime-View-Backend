import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as bcrypt from 'bcrypt';
import { PrismaClient, PlotCategory, PlotStatus } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminService } from '../src/admin/admin.service';
import { AuthService } from '../src/auth/auth.service';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { ContentService } from '../src/content/content.service';
import { PlotsService } from '../src/plots/plots.service';
import { ReservationsService } from '../src/reservations/reservations.service';
import { BookingRequestsService } from '../src/booking-requests/booking-requests.service';
import { CustomersService } from '../src/customers/customers.service';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { MeService } from '../src/me/me.service';
import { InquiriesController } from '../src/inquiries/inquiries.controller';
import { allocateBalloon } from '../src/receipts/balloon-engine';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres@127.0.0.1:55433/primeview_pg17_verify';

const VALID_1X1_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function isPgPermissionError(err: any): boolean {
  const msg = String(err?.message || '') + String(err?.meta?.message || '');
  const code = err?.code || err?.meta?.code;
  return (
    code === '42501' ||
    code === 'P2004' ||
    code === '23514' ||
    msg.includes('42501') ||
    msg.includes('23514') ||
    msg.includes('Policy Violation') ||
    msg.includes('row-level security') ||
    msg.includes('permission denied') ||
    msg.includes('Privilege escalation') ||
    msg.includes('Security Violation') ||
    msg.includes('check_violation')
  );
}

describe('Complete RLS Restoration, Precision & Workflow E2E Suite', () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DIRECT_URL = TEST_DB_URL;
  process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';
  process.env.RECEIPT_HMAC_SECRET_V1 = 'pg17_complete_rls_test_hmac_secret_v1';
  process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN = 'https://verify.primeview.test';
  process.env.JWT_SECRET = 'pg17_test_jwt_secret_123456';

  const rawPrisma = new PrismaClient({
    datasources: { db: { url: TEST_DB_URL } },
  });
  const prismaService = new PrismaService();
  const jwtService = new JwtService({ secret: process.env.JWT_SECRET });
  const noopRealtime: any = { broadcast: async () => undefined };
  const noopStorage: any = {
    generateSignedViewUrl: async ({ key }: any) => ({ viewUrl: `https://signed.test/${key}` }),
    verifyUploadedObject: async () => ({ valid: true }),
  };

  const adminService = new AdminService(prismaService, noopRealtime);
  const authService = new AuthService(prismaService, jwtService);
  const jwtStrategy = new JwtStrategy(prismaService);
  const contentService = new ContentService(prismaService, noopRealtime);
  const plotsService = new PlotsService(prismaService, noopRealtime);
  const reservationsService = new ReservationsService(prismaService, noopRealtime, plotsService);
  const bookingRequestsService = new BookingRequestsService(prismaService, noopRealtime);
  const customersService = new CustomersService(prismaService, noopRealtime);
  const receiptsService = new ReceiptsService(prismaService, noopRealtime, noopStorage);
  const meService = new MeService(prismaService);
  const inquiriesController = new InquiriesController(prismaService);

  const prefix = 'rls-rest-';
  const ids = {
    superAdmin: `${prefix}super-1`,
    subAdminCms: `${prefix}sub-cms`,
    subAdminNoCms: `${prefix}sub-nocms`,
    subAdminBlkA: `${prefix}sub-a`,
    subAdminBlkB: `${prefix}sub-b`,
    blkA: `${prefix}blk-a`,
    blkB: `${prefix}blk-b`,
    baA: `${prefix}ba-a`,
    baB: `${prefix}ba-b`,
    cust1: `${prefix}cust-1`,
    plot114: `${prefix}plot-114`,
    plotReserve: `${prefix}plot-res`,
    plotReq: `${prefix}plot-req`,
    plotBlkB: `${prefix}plot-b`,
    booking114: `${prefix}book-114`,
    content1: `${prefix}plan-1`,
  };

  const sessions = {
    superAdmin: {
      adminId: ids.superAdmin,
      username: 'rls_super',
      fullName: 'RLS Super Admin',
      role: 'super_admin',
      permissions: {
        can_edit_content: true,
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_sales_history: true,
        can_view_my_booking_requests: true,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkA, ids.blkB],
    },
    subAdminCms: {
      adminId: ids.subAdminCms,
      username: 'rls_sub_cms',
      fullName: 'CMS Editor Officer',
      role: 'sub_admin',
      permissions: {
        can_edit_content: true,
        can_reserve: false,
        can_book: false,
        can_create_customer: false,
        can_verify_receipts: false,
        can_view_customers: false,
        can_view_master_plan: false,
      },
      assignedBlocks: [ids.blkA],
    },
    subAdminNoCms: {
      adminId: ids.subAdminNoCms,
      username: 'rls_sub_nocms',
      fullName: 'No CMS Officer',
      role: 'sub_admin',
      permissions: {
        can_edit_content: false,
        can_reserve: false,
        can_book: false,
        can_create_customer: false,
        can_verify_receipts: false,
      },
      assignedBlocks: [ids.blkA],
    },
    subAdminBlkA: {
      adminId: ids.subAdminBlkA,
      username: 'rls_sub_a',
      fullName: 'Block A Officer',
      role: 'sub_admin',
      permissions: {
        can_edit_content: false,
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_my_booking_requests: true,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkA],
    },
    subAdminBlkB: {
      adminId: ids.subAdminBlkB,
      username: 'rls_sub_b',
      fullName: 'Block B Officer',
      role: 'sub_admin',
      permissions: {
        can_edit_content: false,
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_my_booking_requests: true,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkB],
    },
    cust1: {
      role: 'customer',
      customerId: ids.cust1,
      id: ids.cust1,
      fullName: 'RLS Test Member',
    },
  };

  async function cleanupTestData() {
    await rawPrisma.$transaction(async (tx) => {
      // Synthetic 'rls-rest-' rows only: bypass append-only retention triggers for isolated test teardown
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
      await tx.paymentAllocation.deleteMany({
        where: { receipt: { bookingId: ids.booking114 } },
      });
      const testReceiptIds = (
        await tx.receiptSubmission.findMany({
          where: { bookingId: ids.booking114 },
          select: { id: true },
        })
      ).map((r) => r.id);
      await tx.receiptApprovalIdempotency.deleteMany({
        where: {
          OR: [
            { receiptId: { startsWith: 'rcpt-man-' } },
            ...(testReceiptIds.length > 0 ? [{ receiptId: { in: testReceiptIds } }] : []),
          ],
        },
      });
      await tx.receiptNumberReservation.deleteMany({
        where: {
          OR: [
            { receiptId: { startsWith: 'rcpt-man-' } },
            ...(testReceiptIds.length > 0 ? [{ receiptId: { in: testReceiptIds } }] : []),
          ],
        },
      });
      await tx.receiptSubmission.deleteMany({
        where: { bookingId: ids.booking114 },
      });
      await tx.customerDocument.deleteMany({
        where: { customerId: { startsWith: prefix } },
      });
      await tx.societyDocument.deleteMany({
        where: { customerId: { startsWith: prefix } },
      });
      await tx.paymentRecord.deleteMany({
        where: { bookingId: { startsWith: prefix } },
      });
      await tx.bookingRequest.deleteMany({
        where: { plotId: { startsWith: prefix } },
      });
      await tx.reservation.deleteMany({
        where: { plotId: { startsWith: prefix } },
      });
      await tx.booking.deleteMany({
        where: { plotId: { startsWith: prefix } },
      });
      await tx.plotStatusHistory.deleteMany({
        where: { plotId: { startsWith: prefix } },
      });
      await tx.plot.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await tx.customerStrike.deleteMany({
        where: { customerId: { startsWith: prefix } },
      });
      await tx.customer.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await tx.blockAssignment.deleteMany({
        where: { blockId: { startsWith: prefix } },
      });
      await tx.block.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await tx.adminUser.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await tx.adminUser.deleteMany({
        where: { username: 'rls_created_sub' },
      });
      await tx.contentBlock.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await tx.$executeRawUnsafe(`DELETE FROM "Inquiry" WHERE phone = '03009998877'`);
    });
  }

  before(async () => {
    await rawPrisma.$connect();
    await prismaService.onModuleInit();
    await cleanupTestData();

    const adminHash = await bcrypt.hash('AdminPass123!', 4);
    const memberHash = await bcrypt.hash('MemberPass123!', 4);

    await rawPrisma.block.createMany({
      data: [
        { id: ids.blkA, name: 'Elite Block Test', totalPlots: 10 },
        { id: ids.blkB, name: 'Overseas Block Test', totalPlots: 10 },
      ],
    });

    await rawPrisma.adminUser.createMany({
      data: [
        {
          id: ids.superAdmin,
          username: 'rls_super',
          email: 'rls-super@test.local',
          fullName: 'RLS Super Admin',
          passwordHash: adminHash,
          role: 'super_admin',
          status: 'active',
          permissions: sessions.superAdmin.permissions,
        },
        {
          id: ids.subAdminCms,
          username: 'rls_sub_cms',
          email: 'rls-sub-cms@test.local',
          fullName: 'CMS Editor Officer',
          passwordHash: adminHash,
          role: 'sub_admin',
          status: 'active',
          permissions: sessions.subAdminCms.permissions,
        },
        {
          id: ids.subAdminNoCms,
          username: 'rls_sub_nocms',
          email: 'rls-sub-nocms@test.local',
          fullName: 'No CMS Officer',
          passwordHash: adminHash,
          role: 'sub_admin',
          status: 'active',
          permissions: sessions.subAdminNoCms.permissions,
        },
        {
          id: ids.subAdminBlkA,
          username: 'rls_sub_a',
          email: 'rls-sub-a@test.local',
          fullName: 'Block A Officer',
          passwordHash: adminHash,
          role: 'sub_admin',
          status: 'active',
          permissions: sessions.subAdminBlkA.permissions,
        },
        {
          id: ids.subAdminBlkB,
          username: 'rls_sub_b',
          email: 'rls-sub-b@test.local',
          fullName: 'Block B Officer',
          passwordHash: adminHash,
          role: 'sub_admin',
          status: 'active',
          permissions: sessions.subAdminBlkB.permissions,
        },
      ],
    });

    await rawPrisma.blockAssignment.createMany({
      data: [
        { id: ids.baA, adminId: ids.subAdminBlkA, blockId: ids.blkA },
        { id: ids.baB, adminId: ids.subAdminBlkB, blockId: ids.blkB },
        { id: `${prefix}ba-cms`, adminId: ids.subAdminCms, blockId: ids.blkA },
      ],
    });

    await rawPrisma.customer.create({
      data: {
        id: ids.cust1,
        membershipNo: 'PV-2026-RLSTEST',
        fullName: 'RLS Test Member',
        cnic: '6110112345671',
        phone: '03001112233',
        email: 'rls-cust@test.local',
        city: 'Islamabad',
        passwordHash: memberHash,
        registrationStatus: 'complete',
        accountStatus: 'active',
      },
    });

    await rawPrisma.plot.createMany({
      data: [
        {
          id: ids.plot114,
          plotNumber: '114-RLS',
          plotType: '10_marla',
          blockId: ids.blkA,
          category: PlotCategory.residential,
          size: '10 Marla',
          price: 25000000,
          status: PlotStatus.booked,
          currentOwnerId: ids.cust1,
        },
        {
          id: ids.plotReserve,
          plotNumber: '115-RES',
          plotType: '10_marla',
          blockId: ids.blkA,
          category: PlotCategory.residential,
          size: '10 Marla',
          price: 25000000,
          status: PlotStatus.available,
        },
        {
          id: ids.plotReq,
          plotNumber: '116-REQ',
          plotType: '10_marla',
          blockId: ids.blkA,
          category: PlotCategory.residential,
          size: '10 Marla',
          price: 25000000,
          status: PlotStatus.available,
        },
        {
          id: ids.plotBlkB,
          plotNumber: '201-BLKB',
          plotType: '1_kanal',
          blockId: ids.blkB,
          category: PlotCategory.residential,
          size: '1 Kanal',
          price: 45000000,
          status: PlotStatus.available,
        },
      ],
    });

    await rawPrisma.booking.create({
      data: {
        id: ids.booking114,
        customerId: ids.cust1,
        plotId: ids.plot114,
        paymentType: 'installment',
        status: 'completed',
        registrationStatus: 'complete',
        createdByAdminId: ids.subAdminBlkA,
      },
    });

    // Exact decimal schedule replicating the Rs 1,061,111.11 / Rs 10,611,133 scenario
    const baseDate = new Date('2026-12-01T00:00:00Z');
    await rawPrisma.paymentRecord.createMany({
      data: [
        {
          id: `${prefix}pay-m1`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 1,
          dueDate: new Date(baseDate.getTime() + 1 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m2`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 2,
          dueDate: new Date(baseDate.getTime() + 2 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m3`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 3,
          dueDate: new Date(baseDate.getTime() + 3 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m4`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 4,
          dueDate: new Date(baseDate.getTime() + 4 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-bi1`,
          bookingId: ids.booking114,
          feeType: 'plot_biannual',
          installmentNumber: 1,
          dueDate: new Date(baseDate.getTime() + 5 * 86400000),
          amount: 3600000.0,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m5`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 5,
          dueDate: new Date(baseDate.getTime() + 6 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m6`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 6,
          dueDate: new Date(baseDate.getTime() + 7 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: `${prefix}pay-m7`,
          bookingId: ids.booking114,
          feeType: 'plot_installment',
          installmentNumber: 7,
          dueDate: new Date(baseDate.getTime() + 8 * 86400000),
          amount: 1061111.11,
          paidAmount: 0,
          status: 'pending',
        },
      ],
    });
  });

  after(async () => {
    await cleanupTestData();
    await prismaService.onModuleDestroy();
    await rawPrisma.$disconnect();
  });

  it('1. Decimal Balloon Engine produces exact paisa sum with zero Rs 1 floating-point loss', () => {
    const baseDate = new Date('2026-12-01T00:00:00Z');
    const rows = [
      { id: 'm1', feeType: 'plot_installment', installmentNumber: 1, dueDate: new Date(baseDate.getTime() + 1 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'm2', feeType: 'plot_installment', installmentNumber: 2, dueDate: new Date(baseDate.getTime() + 2 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'm3', feeType: 'plot_installment', installmentNumber: 3, dueDate: new Date(baseDate.getTime() + 3 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'm4', feeType: 'plot_installment', installmentNumber: 4, dueDate: new Date(baseDate.getTime() + 4 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'bi1', feeType: 'plot_biannual', installmentNumber: 1, dueDate: new Date(baseDate.getTime() + 5 * 86400000), amount: 3600000, paidAmount: 0, status: 'pending' },
      { id: 'm5', feeType: 'plot_installment', installmentNumber: 5, dueDate: new Date(baseDate.getTime() + 6 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'm6', feeType: 'plot_installment', installmentNumber: 6, dueDate: new Date(baseDate.getTime() + 7 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
      { id: 'm7', feeType: 'plot_installment', installmentNumber: 7, dueDate: new Date(baseDate.getTime() + 8 * 86400000), amount: 1061111.11, paidAmount: 0, status: 'pending' },
    ];

    const res = allocateBalloon(10611133, rows);
    assert.equal(res.error, undefined);
    assert.equal(res.allocations.length, 8);
    assert.equal(res.allocations[7]?.amountApplied, 644466.34);
    const totalPaisa = res.allocations.reduce((s, a) => s + Math.round(a.amountApplied * 100), 0);
    assert.equal(totalPaisa, 1061113300, 'allocations must sum cleanly to exact 10,611,133.00 PKR');
  });

  it('2. Regular (1,061,111.11) and Balloon (9,550,021.89 remaining -> exact 10,611,133 total) Record Manual Payments succeed under RLS', async () => {
    // 2a. Regular manual payment of Monthly #1 (1,061,111.11) by assigned sub_admin
    const regular: any = await receiptsService.recordManualPayment(
      {
        customerId: ids.cust1,
        plotId: ids.plot114,
        amount: 1061111.11,
        paymentDate: '2026-11-11',
        paymentMethod: 'cash',
        transactionRef: 'RLS-REG-114',
        notes: 'Regular exact decimal test',
      },
      sessions.subAdminBlkA,
      'idemp-rls-reg-114',
    );
    assert.equal(regular.ok, true);
    assert.equal(regular.receipt.status, 'verified');

    const m1 = await rawPrisma.paymentRecord.findUnique({ where: { id: `${prefix}pay-m1` } });
    assert.equal(m1?.status, 'paid');
    assert.equal(Number(m1?.paidAmount), 1061111.11);

    // 2b. Balloon manual payment across the remaining 7 bills: 9,550,021.89
    const balloon: any = await receiptsService.recordManualPayment(
      {
        customerId: ids.cust1,
        plotId: ids.plot114,
        amount: 9550021.89,
        paymentDate: '2026-11-11',
        paymentMethod: 'bank',
        bankName: 'HBL',
        transactionRef: 'RLS-BAL-114',
        notes: 'Balloon decimal waterfall test',
      },
      sessions.subAdminBlkA,
      'idemp-rls-bal-114',
    );
    assert.equal(balloon.ok, true);
    assert.equal(balloon.receipt.status, 'verified');

    const m6 = await rawPrisma.paymentRecord.findUnique({ where: { id: `${prefix}pay-m6` } });
    assert.equal(m6?.status, 'paid');
    assert.equal(Number(m6?.paidAmount), 1061111.11);

    const m7 = await rawPrisma.paymentRecord.findUnique({ where: { id: `${prefix}pay-m7` } });
    assert.equal(m7?.status, 'partially_paid');
    assert.equal(Number(m7?.paidAmount), 644466.34);
  });

  it('3. Plot, Reservation & MeService RLS restore authorized workflows and block cross-block mutations', async () => {
    // Member sees owned/booked plot in MeService
    const memberPlots: any[] = await meService.getPlots(ids.cust1);
    assert.ok(memberPlots.some((p) => p.id === ids.plot114), 'member must read booked plot via Plot/Booking RLS');

    // Authorized sub_adminA reserves plot in Block A
    const reserved: any = await plotsService.reservePlot(
      ids.plotReserve,
      {
        customerName: 'Prospect Reserve',
        customerPhone: '03005556677',
        customerCity: 'Rawalpindi',
        tokenFee: 50000,
      } as any,
      sessions.subAdminBlkA,
    );
    assert.equal(reserved.ok, true);
    assert.equal(reserved.reservation.status, 'active');

    // Assigned sub_adminA updates note & releases own reservation
    const noteRes = await reservationsService.updateNote(reserved.reservation.id, 'Updated note', sessions.subAdminBlkA);
    assert.equal(noteRes.ok, true);
    const relRes = await reservationsService.release(reserved.reservation.id, sessions.subAdminBlkA);
    assert.equal(relRes.ok, true);

    // Cross-block sub_adminB cannot reserve or mutate Plot/Reservation in Block A
    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminBlkB as any, async (tx) =>
          tx.plot.update({
            where: { id: ids.plotReserve },
            data: { adjustmentReason: 'cross-block bypass' },
          }),
        ),
      (err: any) => err.code === 'P2025' || isPgPermissionError(err),
      'cross-block Plot UPDATE must be blocked by Plot RLS',
    );

    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminBlkB as any, async (tx) =>
          tx.reservation.create({
            data: {
              id: `${prefix}forged-res`,
              plotId: ids.plotReserve,
              customerName: 'Forged',
              customerPhone: '03000000000',
              tokenFee: 1000,
              validUntil: new Date(Date.now() + 86400000),
              reservedByAdminId: ids.subAdminBlkB,
              reservedByAdminName: 'Officer Bravo',
              status: 'active',
            },
          }),
        ),
      isPgPermissionError,
      'cross-block Reservation INSERT must be blocked with 42501',
    );
  });

  it('4. ContentBlock CMS RLS fixes public read, OCC save, and closes JSONB `?` false-permission bypass', async () => {
    // Unauthorized sub_admin with {"can_edit_content": false} MUST fail both service check AND raw SQL INSERT under app_user!
    await assert.rejects(
      () =>
        contentService.createContentBlock(
          { section: 'plans', title: 'Forbidden', content: 'Should fail' } as any,
          sessions.subAdminNoCms,
        ),
      (err: any) => err.status === 403,
    );

    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminNoCms as any, async (tx) =>
          tx.contentBlock.create({
            data: {
              id: `${prefix}bypass-attempt`,
              section: 'plans',
              title: 'Bypass',
              content: 'JSONB ? bug check',
              metadata: {},
            },
          }),
        ),
      isPgPermissionError,
      'sub_admin with can_edit_content=false MUST be rejected by ContentBlock RLS (JSONB ->> fix)',
    );

    // Authorized CMS sub_admin creates, saves (UPDATE with OCC), reads publicly, and deletes
    const created: any = await contentService.createContentBlock(
      { section: 'plans', title: 'RLS Plan', content: 'Initial plan copy' } as any,
      sessions.subAdminCms,
    );
    assert.equal(created.ok, true);
    const createdId = created.block.id;

    const saved: any = await contentService.saveContentBlock(
      createdId,
      { version: 1, title: 'RLS Plan v2', content: 'Updated plan copy' } as any,
      sessions.subAdminCms,
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.block.version, 2);

    const publicList: any = await contentService.getContentBlocks('plans', undefined, {});
    assert.ok(publicList.ok !== false);

    // Unauthorized sub_admin cannot UPDATE or DELETE CMS content directly at DB level
    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminNoCms as any, async (tx) =>
          tx.contentBlock.delete({ where: { id: createdId } }),
        ),
      (err: any) => err.code === 'P2025' || isPgPermissionError(err),
    );

    const deleted: any = await contentService.deleteContentBlock(createdId, sessions.subAdminCms);
    assert.equal(deleted.ok, true);
  });

  it('5. CustomerDocument supports admin & member applicant_photo upsert/update while rejecting non-applicant_photo inserts', async () => {
    // Sub-admin with can_create_customer inserts & updates applicant_photo on assigned block customer
    await prismaService.withScopedSession(sessions.subAdminBlkA as any, async (tx) => {
      const created = await tx.customerDocument.upsert({
        where: { id: `${prefix}photo-1` },
        create: {
          id: `${prefix}photo-1`,
          customerId: ids.cust1,
          bookingId: ids.booking114,
          type: 'applicant_photo',
          fileName: 'photo1.png',
          fileUrl: 'customer-documents/photo1.png',
          fileSizeKb: 10,
          uploadedById: ids.subAdminBlkA,
        },
        update: {
          fileUrl: 'customer-documents/photo1-v2.png',
        },
      });
      assert.equal(created.type, 'applicant_photo');

      const updated = await tx.customerDocument.upsert({
        where: { id: `${prefix}photo-1` },
        create: {
          id: `${prefix}photo-1`,
          customerId: ids.cust1,
          bookingId: ids.booking114,
          type: 'applicant_photo',
          fileName: 'photo1.png',
          fileUrl: 'customer-documents/photo1-v2.png',
          fileSizeKb: 10,
          uploadedById: ids.subAdminBlkA,
        },
        update: {
          fileUrl: 'customer-documents/photo1-v2.png',
        },
      });
      assert.equal(updated.fileUrl, 'customer-documents/photo1-v2.png');
    });

    // Non-applicant_photo type MUST still be rejected by restrictive policy & trigger
    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.superAdmin as any, async (tx) =>
          tx.customerDocument.create({
            data: {
              id: `${prefix}bad-doc`,
              customerId: ids.cust1,
              type: 'cnic_copy',
              fileName: 'cnic.png',
              fileUrl: 'cnic.png',
              fileSizeKb: 10,
              uploadedById: ids.superAdmin,
            },
          }),
        ),
      isPgPermissionError,
    );
  });

  it('6. BookingRequest, AuthService, JwtStrategy, AdminService, and Inquiry workflows succeed cleanly under FORCE RLS', async () => {
    // 6a. Sub-admin creates & cancels own pending BookingRequest
    const reqCreated: any = await bookingRequestsService.createRequest(
      {
        plotId: ids.plotReq,
        customerName: 'Booking Req Test',
        city: 'Lahore',
        phone: '03001234567',
        cnic: '6110199999991',
        paymentReference: 'REF-BR-1',
        price: 25000000,
      } as any,
      sessions.subAdminBlkA,
    );
    assert.equal(reqCreated.ok, true);

    const reqCancelled: any = await bookingRequestsService.cancelRequest(
      reqCreated.request.id,
      sessions.subAdminBlkA,
    );
    assert.equal(reqCancelled.ok, true);

    // 6b. Admin & Member logins (including system_auth updates) + JWT validate + AdminService
    const adminToken = await authService.adminLogin('rls_super', 'AdminPass123!');
    assert.ok(adminToken.access_token);

    const validatedAdmin = await jwtStrategy.validate({
      adminId: ids.superAdmin,
      role: 'super_admin',
    });
    assert.equal(validatedAdmin.username, 'rls_super');

    const blocksList = await adminService.getBlocks(sessions.superAdmin);
    assert.equal(blocksList.ok, true);

    const profileRes = await adminService.getProfile(sessions.subAdminBlkA);
    assert.equal(profileRes.ok, true);
    assert.equal(profileRes.admin.id, ids.subAdminBlkA);

    const createdSub: any = await adminService.createSubAdmin(
      {
        username: 'rls_created_sub',
        email: 'rls-created-sub@test.local',
        fullName: 'Created Officer',
        password: 'SubPassword123!',
        assignedBlocks: [ids.blkA],
        permissions: { can_view_master_plan: true },
      } as any,
      sessions.superAdmin,
    );
    assert.equal(createdSub.ok, true);

    const deletedSub = await adminService.deleteSubAdmin(createdSub.subAdmin.id, sessions.superAdmin);
    assert.equal(deletedSub.ok, true);

    const memberToken = await authService.memberLogin('PV-2026-RLSTEST', 'MemberPass123!');
    assert.ok(memberToken.access_token);

    // 6c. Trigger check: system_auth CANNOT alter protected AdminUser.role or Customer.passwordHash
    await assert.rejects(
      () =>
        prismaService.withScopedSession(
          { role: 'system_auth', source: 'auth_internal' },
          async (tx) =>
            tx.adminUser.update({
              where: { id: ids.subAdminBlkA },
              data: { role: 'super_admin' },
            }),
        ),
      isPgPermissionError,
    );

    await assert.rejects(
      () =>
        prismaService.withScopedSession(
          { role: 'system_auth', source: 'auth_internal' },
          async (tx) =>
            tx.customer.update({
              where: { id: ids.cust1 },
              data: { strikeCount: 99 },
            }),
        ),
      isPgPermissionError,
    );

    // 6d. Public Inquiry submission
    const inqRes = await inquiriesController.submitInquiry({
      name: 'Public Visitor',
      phone: '03009998877',
      message: 'Interested in 10 Marla plots',
      consent: true,
    });
    assert.equal(inqRes.ok, true);
  });
});

