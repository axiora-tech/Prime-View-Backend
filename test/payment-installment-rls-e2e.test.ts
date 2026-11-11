import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { PrismaClient, PlotCategory, PlotStatus } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { CustomersService } from '../src/customers/customers.service';
import { PlotsService } from '../src/plots/plots.service';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { MeService } from '../src/me/me.service';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres@127.0.0.1:55432/primeview_clean_verify';

const VALID_1X1_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function addDays(date: Date, days: number): string {
  const d = new Date(date.getTime());
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

describe('PG18 E2E Payment, Installment, Manual Receipt & RLS Suite', () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.DIRECT_URL = TEST_DB_URL;
  process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';
  process.env.RECEIPT_HMAC_SECRET_V1 = 'pg18_e2e_test_hmac_secret_v1_9876543210';
  process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN = 'https://verify.primeview.test';

  const rawPrisma = new PrismaClient({
    datasources: { db: { url: TEST_DB_URL } },
  });
  const prismaService = new PrismaService();
  const noopRealtime: any = { broadcast: async () => undefined };
  const noopStorage: any = {
    generateSignedViewUrl: async ({ key }: any) => ({ viewUrl: `https://signed.test/${key}` }),
    verifyUploadedObject: async () => ({ valid: true }),
  };

  const customersService = new CustomersService(prismaService, noopRealtime);
  const plotsService = new PlotsService(prismaService, noopRealtime);
  const receiptsService = new ReceiptsService(prismaService, noopRealtime, noopStorage);
  const meService = new MeService(prismaService);

  const ids = {
    superAdmin: 'e2e-super-1',
    subAdminA: 'e2e-sub-blkA',
    subAdminNoPriv: 'e2e-sub-nopriv',
    subAdminB: 'e2e-sub-blkB',
    blkA: 'e2e-blk-a',
    blkB: 'e2e-blk-b',
    baA: 'e2e-ba-a',
    baB: 'e2e-ba-b',
    cust1: 'e2e-cust-1',
    cust2: 'e2e-cust-2',
    plotOneTime: 'e2e-plot-onetime',
    plot1Yr: 'e2e-plot-1yr',
    plot2Yr: 'e2e-plot-2yr',
    plot3Yr: 'e2e-plot-3yr',
    plotSubBook: 'e2e-plot-subbook',
    plotBlkB: 'e2e-plot-blkB',
    plotMerge: 'e2e-plot-merge',
    resActive: 'e2e-res-active',
  };

  const sessions = {
    superAdmin: {
      adminId: ids.superAdmin,
      username: 'e2e_super',
      fullName: 'E2E Super Admin',
      role: 'super_admin',
      permissions: {
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_sales_history: true,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkA, ids.blkB],
    },
    subAdminA: {
      adminId: ids.subAdminA,
      username: 'e2e_sub_a',
      fullName: 'E2E Officer Alpha',
      role: 'sub_admin',
      // Deliberately NO can_view_sales_history!
      permissions: {
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_sales_history: false,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkA],
    },
    subAdminNoPriv: {
      adminId: ids.subAdminNoPriv,
      username: 'e2e_sub_nopriv',
      fullName: 'E2E Unprivileged SubAdmin',
      role: 'sub_admin',
      permissions: {
        can_reserve: false,
        can_book: false,
        can_create_customer: false,
        can_verify_receipts: false,
        can_view_customers: false,
        can_view_sales_history: false,
        can_issue_manual_receipts: false,
      },
      assignedBlocks: [ids.blkA],
    },
    subAdminB: {
      adminId: ids.subAdminB,
      username: 'e2e_sub_b',
      fullName: 'E2E Officer Bravo',
      role: 'sub_admin',
      permissions: {
        can_reserve: true,
        can_book: true,
        can_create_customer: true,
        can_verify_receipts: true,
        can_view_customers: true,
        can_view_master_plan: true,
        can_view_sales_history: false,
        can_issue_manual_receipts: true,
      },
      assignedBlocks: [ids.blkB],
    },
    cust1: {
      role: 'customer',
      customerId: ids.cust1,
      id: ids.cust1,
      fullName: 'E2E Member One',
    },
    cust2: {
      role: 'customer',
      customerId: ids.cust2,
      id: ids.cust2,
      fullName: 'E2E Member Two',
    },
  };

  async function cleanup() {
    const plotIds = [
      ids.plotOneTime,
      ids.plot1Yr,
      ids.plot2Yr,
      ids.plot3Yr,
      ids.plotSubBook,
      ids.plotBlkB,
      ids.plotMerge,
    ];
    const extraCusts = await rawPrisma.customer.findMany({
      where: {
        OR: [{ fullName: { startsWith: 'E2E Minimal' } }, { id: 'e2e-cust-empty-del' }],
      },
      select: { id: true },
    });
    const custIds = [ids.cust1, ids.cust2, ...extraCusts.map((c) => c.id)];
    const bookings = await rawPrisma.booking.findMany({
      where: { OR: [{ plotId: { in: plotIds } }, { customerId: { in: custIds } }] },
      select: { id: true },
    });
    const bIds = bookings.map((b) => b.id);
    await rawPrisma.$executeRawUnsafe(`DELETE FROM public."_consumed_payment_reversals"`);
    await rawPrisma.receiptNumberReservation.deleteMany({
      where: { OR: [{ slipNumber: { startsWith: 'PV-' } }, { receiptId: { startsWith: 'rcpt-' } }] },
    });
    await rawPrisma.receiptApprovalIdempotency.deleteMany({
      where: { key: { startsWith: 'e2e-' } },
    });
    await rawPrisma.manualReceipt.deleteMany({
      where: { OR: [{ issuedByAdminId: { in: [ids.superAdmin, ids.subAdminA, ids.subAdminB] } }, { memberName: { startsWith: 'E2E Manual' } }] },
    });
    await rawPrisma.paymentAllocation.deleteMany({
      where: {
        OR: [
          { receipt: { customerId: { in: custIds } } },
          ...(bIds.length > 0 ? [{ receipt: { bookingId: { in: bIds } } }] : []),
        ],
      },
    });
    await rawPrisma.receiptSubmission.deleteMany({
      where: {
        OR: [
          { customerId: { in: custIds } },
          ...(bIds.length > 0 ? [{ bookingId: { in: bIds } }] : []),
        ],
      },
    });
    await rawPrisma.societyDocument.deleteMany({
      where: {
        OR: [
          { customerId: { in: custIds } },
          ...(bIds.length > 0 ? [{ bookingId: { in: bIds } }] : []),
        ],
      },
    });
    await rawPrisma.customerDocument.deleteMany({
      where: { customerId: { in: custIds } },
    });
    if (bIds.length > 0) {
      await rawPrisma.$executeRawUnsafe(`ALTER TABLE "PaymentRecord" DISABLE TRIGGER USER`).catch(() => {});
      try {
        await rawPrisma.paymentRecord.deleteMany({
          where: { bookingId: { in: bIds } },
        });
      } finally {
        await rawPrisma.$executeRawUnsafe(`ALTER TABLE "PaymentRecord" ENABLE TRIGGER USER`).catch(() => {});
      }
      await rawPrisma.booking.deleteMany({
        where: { id: { in: bIds } },
      });
    }
    await rawPrisma.reservation.deleteMany({
      where: { plotId: { in: plotIds } },
    });
    await rawPrisma.plotStatusHistory.deleteMany({
      where: { plotId: { in: plotIds } },
    });
    await rawPrisma.$executeRawUnsafe(`ALTER TABLE "AuditEntry" DISABLE TRIGGER ALL`).catch(() => {});
    await rawPrisma.auditEntry.deleteMany({
      where: { actorId: { in: [ids.superAdmin, ids.subAdminA, ids.subAdminB, ...custIds] } },
    });
    await rawPrisma.$executeRawUnsafe(`ALTER TABLE "AuditEntry" ENABLE TRIGGER ALL`).catch(() => {});
    await rawPrisma.customerStrike.deleteMany({
      where: { customerId: { in: custIds } },
    });
    await rawPrisma.plot.deleteMany({ where: { id: { in: plotIds } } });
    await rawPrisma.customer.deleteMany({ where: { id: { in: custIds } } });
    await rawPrisma.blockAssignment.deleteMany({ where: { id: { in: [ids.baA, ids.baB] } } });
    await rawPrisma.block.deleteMany({ where: { id: { in: [ids.blkA, ids.blkB] } } });
    await rawPrisma.adminUser.deleteMany({
      where: { id: { in: [ids.superAdmin, ids.subAdminA, ids.subAdminNoPriv, ids.subAdminB] } },
    });
  }

  let oneYrBookingId = '';
  let oneYrReceiptId = '';
  let oneYrSlipNumber = '';
  let subBookBookingId = '';
  let balloonReceiptId = '';
  let manualReceiptId = '';
  let manualSlipNumber = '';

  async function ensureOneYrBooking(): Promise<string> {
    if (oneYrBookingId) return oneYrBookingId;
    const existing = await rawPrisma.booking.findFirst({
      where: { plotId: ids.plot1Yr, status: { not: 'void' } },
      select: { id: true },
    });
    if (existing) {
      oneYrBookingId = existing.id;
      return oneYrBookingId;
    }
    const created = await plotsService.bookPlot(
      ids.plot1Yr,
      {
        customerId: ids.cust1,
        paymentType: 'installment',
        installmentPlan: { years: 1 },
      } as any,
      sessions.superAdmin,
    );
    oneYrBookingId = created.booking.id;
    assert.ok(oneYrBookingId, 'ensureOneYrBooking failed to obtain oneYrBookingId');
    return oneYrBookingId;
  }

  async function ensureSubBookBooking(): Promise<string> {
    if (subBookBookingId) return subBookBookingId;
    const existing = await rawPrisma.booking.findFirst({
      where: { plotId: ids.plotSubBook, status: { not: 'void' } },
      select: { id: true },
    });
    if (existing) {
      subBookBookingId = existing.id;
      return subBookBookingId;
    }
    const reserved = await plotsService.reservePlot(
      ids.plotSubBook,
      {
        customerName: 'E2E Reserved Buyer',
        phone: '03005556667',
        bookingAmount: 100000,
      } as any,
      sessions.subAdminA,
    );
    const booked = await plotsService.bookPlot(
      ids.plotSubBook,
      {
        customerId: ids.cust1,
        reservationId: reserved.reservation.id,
        paymentType: 'installment',
        installmentPlan: { years: 1 },
      } as any,
      sessions.subAdminA,
    );
    subBookBookingId = booked.booking.id;
    assert.ok(subBookBookingId, 'ensureSubBookBooking failed to obtain subBookBookingId');
    return subBookBookingId;
  }

  async function ensureDpReceipt(): Promise<{ receiptId: string; slipNumber: string }> {
    const bId = await ensureOneYrBooking();
    if (!oneYrReceiptId) {
      const existing = await rawPrisma.receiptSubmission.findFirst({
        where: { bookingId: bId, paymentKind: 'regular', status: 'verified' },
        orderBy: { uploadedAt: 'asc' },
      });
      if (existing) {
        oneYrReceiptId = existing.id;
        oneYrSlipNumber = existing.slipNumber || '';
      } else {
        const firstPending = await rawPrisma.paymentRecord.findFirst({
          where: { bookingId: bId, status: 'pending', feeType: 'plot_installment' },
          orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
        });
        assert.ok(firstPending, 'ensureDpReceipt requires a pending plot_installment row');
        const sub = await receiptsService.submitPaymentReceipt(
          {
            plotId: ids.plot1Yr,
            paymentType: 'installment',
            amount: Number(firstPending.amount),
            depositoryBank: 'HBL',
            transactionRef: `E2E-TXN-INST-AUTO-${Date.now()}`,
            paymentDate: '2026-11-11',
            receiptFileUrl: VALID_1X1_PNG_DATA_URL,
          } as any,
          sessions.cust1,
        );
        const ver: any = await receiptsService.verifyReceipt(
          sub.receipt.id,
          { notes: 'Auto verified installment prerequisite' },
          sessions.subAdminA,
          `e2e-auto-ver-inst-${Date.now()}`,
        );
        oneYrReceiptId = ver.receipt.id;
        oneYrSlipNumber = ver.receipt.slipNumber;
      }
    }
    return { receiptId: oneYrReceiptId, slipNumber: oneYrSlipNumber };
  }

  async function ensureBalloonReceipt(): Promise<string> {
    const bId = await ensureOneYrBooking();
    if (balloonReceiptId) return balloonReceiptId;
    const existing = await rawPrisma.receiptSubmission.findFirst({
      where: { bookingId: bId, paymentKind: 'balloon' },
      orderBy: { uploadedAt: 'desc' },
    });
    if (existing) {
      balloonReceiptId = existing.id;
      return balloonReceiptId;
    }
    const remainingRows = await rawPrisma.paymentRecord.findMany({
      where: { bookingId: bId, status: { not: 'paid' } },
    });
    const totalRemaining = remainingRows.reduce(
      (sum, r) => sum + (Number(r.amount) - Number(r.paidAmount || 0)),
      0,
    );
    assert.ok(totalRemaining > 0, 'ensureBalloonReceipt requires remaining unpaid balance');
    const sub = await receiptsService.submitPaymentReceipt(
      {
        plotId: ids.plot1Yr,
        paymentType: 'installment',
        paymentKind: 'balloon',
        amount: totalRemaining,
        depositoryBank: 'UBL',
        transactionRef: `E2E-BALLOON-AUTO-${Date.now()}`,
        paymentDate: '2026-11-11',
        receiptFileUrl: VALID_1X1_PNG_DATA_URL,
      } as any,
      sessions.cust1,
    );
    const ver: any = await receiptsService.verifyReceipt(
      sub.receipt.id,
      { notes: 'Auto verified balloon prerequisite' },
      sessions.subAdminA,
      `e2e-auto-ver-bal-${Date.now()}`,
    );
    balloonReceiptId = ver.receipt.id;
    return balloonReceiptId;
  }

  before(async () => {
    await prismaService.$connect();
    await cleanup();

    await rawPrisma.adminUser.createMany({
      data: [
        { id: ids.superAdmin, username: 'e2e_super', email: 'e2e_super@pv.test', passwordHash: 'h', role: 'super_admin', fullName: 'E2E Super Admin', permissions: {} },
        { id: ids.subAdminA, username: 'e2e_sub_a', email: 'e2e_suba@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'E2E Officer Alpha', permissions: sessions.subAdminA.permissions },
        { id: ids.subAdminNoPriv, username: 'e2e_sub_nopriv', email: 'e2e_subnp@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'E2E NoPriv', permissions: sessions.subAdminNoPriv.permissions },
        { id: ids.subAdminB, username: 'e2e_sub_b', email: 'e2e_subb@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'E2E Officer Bravo', permissions: sessions.subAdminB.permissions },
      ],
    });

    await rawPrisma.block.createMany({
      data: [
        { id: ids.blkA, name: 'E2E Alpha Block' },
        { id: ids.blkB, name: 'E2E Bravo Block' },
      ],
    });

    await rawPrisma.blockAssignment.createMany({
      data: [
        { id: ids.baA, adminId: ids.subAdminA, blockId: ids.blkA },
        { id: 'e2e-ba-nopriv', adminId: ids.subAdminNoPriv, blockId: ids.blkA },
        { id: ids.baB, adminId: ids.subAdminB, blockId: ids.blkB },
      ],
    });

    await rawPrisma.customer.createMany({
      data: [
        {
          id: ids.cust1,
          membershipNo: 'PV-E2E-001',
          fullName: 'E2E Member One',
          cnic: '1310112345671',
          phone: '03001112223',
          registrationStatus: 'complete',
          credentialsPending: false,
          passwordHash: 'h',
        },
        {
          id: ids.cust2,
          membershipNo: 'PV-E2E-002',
          fullName: 'E2E Member Two',
          cnic: '1310199988871',
          phone: '03004445556',
          registrationStatus: 'complete',
          credentialsPending: false,
          passwordHash: 'h',
        },
      ],
    });

    await rawPrisma.plot.createMany({
      data: [
        { id: ids.plotOneTime, blockId: ids.blkA, plotNumber: 'A-101', plotType: '5_marla', category: PlotCategory.residential, size: '5 Marla', price: 2500000, status: PlotStatus.available },
        { id: ids.plot1Yr, blockId: ids.blkA, plotNumber: 'A-102', plotType: '5_marla', category: PlotCategory.residential, size: '5 Marla', price: 1000000, status: PlotStatus.available },
        { id: ids.plot2Yr, blockId: ids.blkA, plotNumber: 'A-103', plotType: '10_marla', category: PlotCategory.residential, size: '10 Marla', price: 5000000, status: PlotStatus.available },
        { id: ids.plot3Yr, blockId: ids.blkA, plotNumber: 'A-104', plotType: '1_kanal', category: PlotCategory.residential, size: '1 Kanal', price: 9000000, status: PlotStatus.available },
        { id: ids.plotSubBook, blockId: ids.blkA, plotNumber: 'A-105', plotType: '5_marla', category: PlotCategory.residential, size: '5 Marla', price: 1000000, status: PlotStatus.available },
        { id: ids.plotBlkB, blockId: ids.blkB, plotNumber: 'B-201', plotType: '5_marla', category: PlotCategory.residential, size: '5 Marla', price: 3000000, status: PlotStatus.available },
        { id: ids.plotMerge, blockId: ids.blkA, plotNumber: 'A-106', plotType: '5_marla', category: PlotCategory.residential, size: '5 Marla', price: 2000000, status: PlotStatus.available },
      ],
    });
  });

  after(async () => {
    await rawPrisma.blockAssignment.deleteMany({ where: { id: 'e2e-ba-nopriv' } }).catch(() => {});
    await cleanup();
    await prismaService.$disconnect();
    await rawPrisma.$disconnect();
  });

  it('1. Booking creation for one_time, 1-year, 2-year, and 3-year installment plans', async () => {
    const oneTimeRes = await plotsService.bookPlot(
      ids.plotOneTime,
      {
        customerId: ids.cust1,
        paymentType: 'one_time',
        paymentReference: 'REF-OT-1',
      } as any,
      sessions.superAdmin,
    );
    assert.equal(oneTimeRes.ok, true, 'one_time booking must return ok=true');
    assert.equal(oneTimeRes.plot.status, 'booked', 'one_time booking holds plot as booked until full payment settlement');
    const oneTimePay = await rawPrisma.paymentRecord.findFirst({
      where: { bookingId: oneTimeRes.booking.id },
    });
    assert.ok(oneTimePay, 'one_time booking must create a plot_one_time PaymentRecord');
    assert.equal(oneTimePay.feeType, 'plot_one_time', 'one_time feeType must be plot_one_time');
    assert.equal(oneTimePay.status, 'pending', 'one_time PaymentRecord starts as pending');
    assert.equal(Number(oneTimePay.paidAmount), 0, 'one_time PaymentRecord paidAmount starts at 0');

    const res1Yr = await plotsService.bookPlot(
      ids.plot1Yr,
      {
        customerId: ids.cust1,
        paymentType: 'installment',
        installmentPlan: { years: 1 },
      } as any,
      sessions.superAdmin,
    );
    assert.equal(res1Yr.ok, true, '1-year booking must return ok=true');
    assert.equal(res1Yr.plot.status, 'booked', '1-year booking must set plot status to booked');
    oneYrBookingId = res1Yr.booking.id;

    const res2Yr = await plotsService.bookPlot(
      ids.plot2Yr,
      {
        customerId: ids.cust1,
        paymentType: 'installment',
        installmentPlan: { years: 2 },
      } as any,
      sessions.superAdmin,
    );
    assert.equal(res2Yr.ok, true, '2-year booking must return ok=true');

    const res3Yr = await plotsService.bookPlot(
      ids.plot3Yr,
      {
        customerId: ids.cust1,
        paymentType: 'installment',
        installmentPlan: { years: 3 },
      } as any,
      sessions.superAdmin,
    );
    assert.equal(res3Yr.ok, true, '3-year booking must return ok=true');

    const [p1, p2, p3] = await Promise.all([
      rawPrisma.paymentRecord.findMany({ where: { bookingId: res1Yr.booking.id } }),
      rawPrisma.paymentRecord.findMany({ where: { bookingId: res2Yr.booking.id } }),
      rawPrisma.paymentRecord.findMany({ where: { bookingId: res3Yr.booking.id } }),
    ]);

    assert.equal(p1.filter((r) => r.feeType === 'plot_installment').length, 9, '1-year v2 plan expects 9 monthly installments');
    assert.equal(p1.filter((r) => r.feeType === 'plot_biannual').length, 2, '1-year plan expects 2 biannual installments');
    assert.equal(p1.some((r) => r.feeType === 'plot_possession'), true, '1-year plan expects possession fee');
    assert.equal(p2.filter((r) => r.feeType === 'plot_installment').length, 19, '2-year v2 plan expects 19 monthly installments');
    assert.equal(p2.filter((r) => r.feeType === 'plot_biannual').length, 4, '2-year plan expects 4 biannual installments');
    assert.equal(p3.filter((r) => r.feeType === 'plot_installment').length, 29, '3-year v2 plan expects 29 monthly installments');
    assert.equal(p3.filter((r) => r.feeType === 'plot_biannual').length, 6, '3-year plan expects 6 biannual installments');
  });

  it('2. Authorized sub_admin without can_view_sales_history can reserve & book (PlotStatusHistory INSERT...RETURNING), but cannot read historical sales', async () => {
    const reserved = await plotsService.reservePlot(
      ids.plotSubBook,
      {
        customerName: 'E2E Reserved Buyer',
        phone: '03005556667',
        bookingAmount: 100000,
      } as any,
      sessions.subAdminA,
    );
    assert.equal(reserved.ok, true, 'authorized subAdminA reservePlot must succeed');

    const booked = await plotsService.bookPlot(
      ids.plotSubBook,
      {
        customerId: ids.cust1,
        reservationId: reserved.reservation.id,
        paymentType: 'installment',
        installmentPlan: { years: 1 },
      } as any,
      sessions.subAdminA,
    );
    assert.equal(booked.ok, true, 'authorized subAdminA bookPlot must succeed');
    subBookBookingId = booked.booking.id;

    // Historical PlotStatusHistory remains hidden when can_view_sales_history = false!
    const historyRows = await prismaService.withScopedSession(sessions.subAdminA as any, async (tx) => {
      return tx.plotStatusHistory.findMany({ where: { plotId: ids.plotSubBook } });
    });
    assert.equal(historyRows.length, 0, 'sub_admin without can_view_sales_history must see 0 historical PlotStatusHistory rows');
  });

  it('3. Unauthorized and cross-block sub_admin denials on booking, payments, strikes, and receipts', async () => {
    const bId = await ensureOneYrBooking();

    // Unprivileged sub_admin in blkA
    await assert.rejects(
      () =>
        plotsService.bookPlot(
          ids.plotMerge,
          { customerId: ids.cust1, paymentType: 'one_time' } as any,
          sessions.subAdminNoPriv,
        ),
      (err: any) => err.status === 403,
      'unprivileged sub_admin must be rejected with 403 on bookPlot',
    );

    // Cross-block subAdminB trying to book or inspect blkA plot
    await assert.rejects(
      () =>
        plotsService.bookPlot(
          ids.plotMerge,
          { customerId: ids.cust1, paymentType: 'one_time' } as any,
          sessions.subAdminB,
        ),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB must be denied (403 or 404) on blkA bookPlot',
    );

    await assert.rejects(
      () =>
        receiptsService.getBalloonPreview(bId, undefined, '100000', sessions.subAdminB),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB must be denied (403 or 404) on blkA getBalloonPreview',
    );

    await assert.rejects(
      () =>
        customersService.assignStrike(ids.cust1, { reason: 'Cross-block test' } as any, sessions.subAdminB),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB must be denied (403 or 404) on blkA assignStrike',
    );
  });

  it('4. Member reads own dashboard plots, Block, payments, installment plan, and is isolated from other members', async () => {
    const bId = await ensureOneYrBooking();

    const plots = await meService.getPlots(ids.cust1);
    assert.ok(plots.length >= 1, 'member cust1 must see own plots');
    assert.ok(plots.some((p: any) => p.id === ids.plot1Yr && p.blockId === ids.blkA), 'member cust1 plots must include plot1Yr in Alpha Block');

    const visibleBlocks = await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
      return tx.block.findMany({ orderBy: { name: 'asc' } });
    });
    assert.equal(visibleBlocks.length, 1, 'member cust1 must see only their booked Block under Block RLS');
    assert.equal(visibleBlocks[0]?.name, 'E2E Alpha Block', 'member cust1 must read E2E Alpha Block via Block RLS');

    const payments = await meService.getPayments(ids.cust1, ids.plot1Yr);
    assert.ok(payments.length >= 13, 'member cust1 1-year installment plan must return all schedule records');

    const plan = await customersService.getBookingInstallmentPlan(ids.cust1, bId, sessions.cust1);
    assert.equal(plan.booking.id, bId, 'member cust1 must retrieve own installment plan');

    // Isolation: cust2 sees zero plots & cannot read cust1 plan
    const cust2Plots = await meService.getPlots(ids.cust2);
    assert.equal(cust2Plots.length, 0, 'unrelated member cust2 must see 0 plots');

    await assert.rejects(
      () => customersService.getBookingInstallmentPlan(ids.cust1, bId, sessions.cust2),
      (err: any) => err.status === 403,
      'unrelated member cust2 must be rejected with 403 reading cust1 installment plan',
    );
  });

  it('5 & 6. Member submits regular receipt, duplicate blocked, member verify blocked, staff verifies + public QR verify', async () => {
    const bId = await ensureOneYrBooking();

    const payments = await rawPrisma.paymentRecord.findMany({
      where: { bookingId: bId, status: 'pending', feeType: 'plot_installment' },
      orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
    });
    const firstInstallment = payments[0]!;
    assert.ok(firstInstallment, '1-year booking must have a pending plot_installment record');

    const submitted = await receiptsService.submitPaymentReceipt(
      {
        plotId: ids.plot1Yr,
        paymentType: 'installment',
        amount: Number(firstInstallment.amount),
        depositoryBank: 'HBL',
        transactionRef: 'E2E-TXN-DP-1',
        paymentDate: '2026-11-11',
        receiptFileUrl: VALID_1X1_PNG_DATA_URL,
      } as any,
      sessions.cust1,
    );
    assert.equal(submitted.ok, true, 'member receipt submission must return ok=true');
    oneYrReceiptId = submitted.receipt.id;

    // Duplicate pending blocked
    await assert.rejects(
      () =>
        receiptsService.submitPaymentReceipt(
          {
            plotId: ids.plot1Yr,
            paymentType: 'installment',
            amount: Number(firstInstallment.amount),
            depositoryBank: 'HBL',
            transactionRef: 'E2E-TXN-DP-DUP',
            paymentDate: '2026-11-11',
            receiptFileUrl: VALID_1X1_PNG_DATA_URL,
          } as any,
          sessions.cust1,
        ),
      (err: any) => err.status === 409,
      'duplicate pending receipt must be rejected with 409',
    );

    // Member cannot verify at API
    await assert.rejects(
      () =>
        receiptsService.verifyReceipt(oneYrReceiptId, {}, sessions.cust1, 'e2e-member-verify-deny'),
      (err: any) => err.status === 403,
      'member cannot verify own receipt (403)',
    );

    // Cross-block sub_admin cannot verify
    await assert.rejects(
      () =>
        receiptsService.verifyReceipt(oneYrReceiptId, {}, sessions.subAdminB, 'e2e-xb-verify-deny'),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB cannot verify receipt (403 or 404)',
    );

    // Authorized subAdminA verifies first pending installment
    const verified: any = await receiptsService.verifyReceipt(
      oneYrReceiptId,
      { notes: 'Verified Installment #1' },
      sessions.subAdminA,
      'e2e-verify-dp-1',
    );
    assert.equal(verified.ok, true, 'authorized subAdminA verifyReceipt must succeed');
    assert.equal(verified.receipt.status, 'verified', 'verified receipt status must be verified');
    oneYrSlipNumber = verified.receipt.slipNumber;

    // Replay returns stored response idempotently
    const replay: any = await receiptsService.verifyReceipt(
      oneYrReceiptId,
      { notes: 'Verified Installment #1' },
      sessions.subAdminA,
      'e2e-verify-dp-1',
    );
    assert.equal(replay.receipt.slipNumber, oneYrSlipNumber, 'idempotency replay must preserve slipNumber');

    const updatedInst = await rawPrisma.paymentRecord.findUnique({ where: { id: firstInstallment.id } });
    assert.equal(updatedInst?.status, 'paid', 'verified installment record status must be paid');
    assert.equal(Number(updatedInst?.paidAmount), Number(firstInstallment.amount), 'verified installment paidAmount must match full amount');
    assert.equal(updatedInst?.transactionRef, 'E2E-TXN-DP-1', 'verified installment transactionRef must match receipt');
    assert.ok(updatedInst?.paidDate, 'verified installment paidDate must be populated');

    // Public QR verification
    const qrCheck: any = await receiptsService.publicVerifySlip(oneYrSlipNumber);
    assert.equal(qrCheck.exists, true, 'publicVerifySlip must find verified slip');
    assert.equal(qrCheck.status, 'verified', 'publicVerifySlip status must be verified');
    assert.equal(qrCheck.slipNumber, oneYrSlipNumber, 'publicVerifySlip slipNumber must match');
  });

  it('7. Partial and full manual installment payments', async () => {
    const subBId = await ensureSubBookBooking();

    const unpaidRows = await rawPrisma.paymentRecord.findMany({
      where: { bookingId: subBId, status: 'pending' },
      orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
    });
    assert.ok(unpaidRows.length >= 2, 'sub-booked booking must have at least 2 pending rows');
    const firstInst = unpaidRows[0]!;
    const secondInst = unpaidRows[1]!;
    const fullFirst = Number(firstInst.amount);
    const fullSecond = Number(secondInst.amount);
    const halfSecond = Math.round((fullSecond / 2) * 100) / 100;

    // 1. Paying less than the first unpaid installment is rejected (AMOUNT_BELOW_MINIMUM)
    await assert.rejects(
      () =>
        receiptsService.recordManualPayment(
          {
            customerId: ids.cust1,
            plotId: ids.plotSubBook,
            amount: Math.floor(fullFirst / 2),
            paymentMethod: 'cash',
            paymentDate: '2026-11-11',
            transactionRef: 'E2E-BELOW-MIN',
            notes: 'Below minimum test',
          } as any,
          sessions.subAdminA,
          'e2e-manual-below-min',
        ),
      (err: any) => err.status === 400,
      'manual payment below current unpaid installment must reject with 400 AMOUNT_BELOW_MINIMUM',
    );

    // 2. Paying full #1 + half #2 settles #1 (paid) and leaves #2 partially_paid!
    const part1: any = await receiptsService.recordManualPayment(
      {
        customerId: ids.cust1,
        plotId: ids.plotSubBook,
        amount: Math.round((fullFirst + halfSecond) * 100) / 100,
        paymentMethod: 'cash',
        paymentDate: '2026-11-11',
        transactionRef: 'E2E-PART-1',
        notes: 'Full #1 + partial #2 cash',
      } as any,
      sessions.subAdminA,
      'e2e-manual-part-1',
    );
    assert.equal(part1.ok, true, 'manual payment covering full #1 + partial #2 must return ok=true');

    const [after1First, after1Second] = await Promise.all([
      rawPrisma.paymentRecord.findUnique({ where: { id: firstInst.id } }),
      rawPrisma.paymentRecord.findUnique({ where: { id: secondInst.id } }),
    ]);
    assert.equal(after1First?.status, 'paid', 'first installment must transition to paid');
    assert.equal(Number(after1First?.paidAmount), fullFirst, 'first installment paidAmount must equal fullFirst');
    assert.equal(after1Second?.status, 'partially_paid', 'second installment must transition to partially_paid');
    assert.equal(Number(after1Second?.paidAmount), halfSecond, 'second installment paidAmount must equal halfSecond');

    // 3. Settling the remaining balance of #2 transitions #2 from partially_paid -> paid
    const remSecond = Math.round((fullSecond - halfSecond) * 100) / 100;
    const part2: any = await receiptsService.recordManualPayment(
      {
        customerId: ids.cust1,
        plotId: ids.plotSubBook,
        amount: remSecond,
        paymentMethod: 'cash',
        paymentDate: '2026-11-11',
        transactionRef: 'E2E-PART-2',
        notes: 'Remaining #2 installment',
      } as any,
      sessions.subAdminA,
      'e2e-manual-part-2',
    );
    assert.equal(part2.ok, true, 'settling remaining #2 balance must return ok=true');

    const afterPart2 = await rawPrisma.paymentRecord.findUnique({ where: { id: secondInst.id } });
    assert.equal(afterPart2?.status, 'paid', 'settled second payment row must transition to paid');
    assert.equal(Number(afterPart2?.paidAmount), fullSecond, 'settled second payment paidAmount must equal fullSecond');
  });

  it('8. Balloon payment preview, submission, verification, Decimal(14,2) allocations & auto-allotment when fully settled', async () => {
    const bId = await ensureOneYrBooking();
    await ensureDpReceipt();

    // Compute total remaining balance on oneYrBookingId and pay all of it via balloon receipt!
    const remainingRows = await rawPrisma.paymentRecord.findMany({
      where: { bookingId: bId, status: { not: 'paid' } },
    });
    const totalRemaining = remainingRows.reduce(
      (sum, r) => sum + (Number(r.amount) - Number(r.paidAmount || 0)),
      0,
    );
    assert.ok(totalRemaining > 0, 'booking must have unpaid remaining balance for balloon payoff');

    const preview = await receiptsService.getBalloonPreview(
      bId,
      undefined,
      String(totalRemaining),
      sessions.cust1,
    );
    assert.equal(preview.ok, true, 'getBalloonPreview must succeed');
    assert.ok(preview.allocations.length >= 2, 'balloon preview must allocate across multiple installments');

    const balloonSubmit = await receiptsService.submitPaymentReceipt(
      {
        plotId: ids.plot1Yr,
        paymentType: 'installment',
        paymentKind: 'balloon',
        amount: totalRemaining,
        depositoryBank: 'UBL',
        transactionRef: 'E2E-BALLOON-ALL',
        paymentDate: '2026-11-11',
        receiptFileUrl: VALID_1X1_PNG_DATA_URL,
      } as any,
      sessions.cust1,
    );
    assert.equal(balloonSubmit.ok, true, 'balloon receipt submission must succeed');
    balloonReceiptId = balloonSubmit.receipt.id;

    const verifiedBalloon: any = await receiptsService.verifyReceipt(
      balloonReceiptId,
      { notes: 'Full balloon payoff' },
      sessions.subAdminA,
      'e2e-verify-balloon-1',
    );
    assert.equal(verifiedBalloon.ok, true, 'verifyReceipt for balloon must succeed');

    const allocs = await rawPrisma.paymentAllocation.findMany({
      where: { receiptId: balloonReceiptId },
    });
    assert.equal(allocs.length, remainingRows.length, 'PaymentAllocation row count must match settled rows');

    // Scenario 12: Verify plot promoted from booked -> allotted automatically!
    const plotAfter = await rawPrisma.plot.findUnique({ where: { id: ids.plot1Yr } });
    assert.equal(plotAfter?.status, 'allotted', 'plot must auto-promote from booked to allotted when fully paid');
  });

  it('9 & 10 & 13. Cancel balloon receipt (allotted -> booked reversion + trigger) & regular receipt (409 guards before mutation)', async () => {
    const dpInfo = await ensureDpReceipt();
    const bRcptId = await ensureBalloonReceipt();

    // Cancel the balloon receipt first -> reverts multiple PaymentRecord rows AND reverts allotted -> booked!
    const cancelBalloon: any = await receiptsService.cancelReceipt(
      bRcptId,
      {
        reasonCode: 'administrative_error',
        reason: 'Reversing full balloon test payment',
      },
      sessions.subAdminA,
      'e2e-cancel-balloon-1',
    );
    assert.equal(cancelBalloon.ok, true, 'cancelReceipt on balloon receipt must return ok=true');
    assert.equal(cancelBalloon.receipt.status, 'cancelled', 'cancelled balloon receipt status must be cancelled');
    assert.equal(cancelBalloon.plotReverted, true, 'cancelling full-payoff balloon receipt must revert plot status to booked');

    const plotReverted = await rawPrisma.plot.findUnique({ where: { id: ids.plot1Yr } });
    assert.equal(plotReverted?.status, 'booked', 'plot1Yr must revert from allotted to booked after balloon cancel');

    // Verify already-cancelled returns 409 RECEIPT_NOT_VERIFIED
    await assert.rejects(
      () =>
        receiptsService.cancelReceipt(
          bRcptId,
          { reasonCode: 'duplicate_receipt', reason: 'Should fail 409' },
          sessions.subAdminA,
          'e2e-cancel-balloon-409',
        ),
      (err: any) => err.status === 409,
      'cancelling an already-cancelled receipt must reject with 409',
    );

    // Check 409 guard on regular receipt when PaymentRecord mismatches (ensure ReceiptSubmission is NOT mutated!)
    const regReceiptBefore = await rawPrisma.receiptSubmission.findUnique({ where: { id: dpInfo.receiptId } });
    assert.ok(regReceiptBefore?.paymentRecordId, 'regular DP receipt must link a paymentRecordId');
    const origDpPr = await rawPrisma.paymentRecord.findUnique({ where: { id: regReceiptBefore.paymentRecordId! } });
    await rawPrisma.paymentRecord.update({
      where: { id: regReceiptBefore.paymentRecordId! },
      data: { transactionRef: 'TAMPERED-REF-FOR-409' },
    });
    await assert.rejects(
      () =>
        receiptsService.cancelReceipt(
          dpInfo.receiptId,
          { reasonCode: 'administrative_error', reason: 'Mismatch ref guard test' },
          sessions.subAdminA,
          'e2e-cancel-reg-409',
        ),
      (err: any) => err.status === 409,
      'cancelReceipt must return 409 when PaymentRecord transactionRef mismatches ReceiptSubmission',
    );
    const stillVerified = await rawPrisma.receiptSubmission.findUnique({ where: { id: dpInfo.receiptId } });
    assert.equal(stillVerified?.status, 'verified', 'ReceiptSubmission must stay verified when 409 guard aborts cancelReceipt');

    // Restore matching ref, then cancel regular receipt cleanly
    await rawPrisma.paymentRecord.update({
      where: { id: stillVerified!.paymentRecordId! },
      data: { transactionRef: origDpPr?.transactionRef || 'E2E-TXN-DP-1' },
    });
    const cancelReg: any = await receiptsService.cancelReceipt(
      dpInfo.receiptId,
      { reasonCode: 'duplicate_receipt', reason: 'Valid regular cancel' },
      sessions.subAdminA,
      'e2e-cancel-reg-ok',
    );
    assert.equal(cancelReg.ok, true, 'valid regular receipt cancelReceipt must succeed');
    assert.equal(cancelReg.receipt.status, 'cancelled', 'cancelled regular receipt status must be cancelled');
    assert.equal(cancelReg.paymentRecord.paidAmount, 0, 'cancelled regular paymentRecord paidAmount must revert to 0');
  });

  it('11. Reject receipt with auto-assigned CustomerStrike & audit log', async () => {
    const bId = await ensureOneYrBooking();

    const targetInst = await rawPrisma.paymentRecord.findFirst({
      where: { bookingId: bId, status: 'pending', feeType: 'plot_installment' },
      orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
    });
    assert.ok(targetInst, 'pending plot_installment row must exist for reject test');
    const subForReject = await receiptsService.submitPaymentReceipt(
      {
        plotId: ids.plot1Yr,
        paymentType: 'installment',
        amount: Number(targetInst.amount),
        depositoryBank: 'MCB',
        transactionRef: 'E2E-REJECT-1',
        paymentDate: '2026-11-11',
        receiptFileUrl: VALID_1X1_PNG_DATA_URL,
      } as any,
      sessions.cust1,
    );

    const rejected = await receiptsService.rejectReceipt(
      subForReject.receipt.id,
      {
        reason: 'Bank ref missing',
        assignStrike: true,
        strikeReason: 'Invalid bank slip',
      } as any,
      sessions.subAdminA,
    );
    assert.equal(rejected.ok, true, 'rejectReceipt with assignStrike must return ok=true');

    const strikes = await rawPrisma.customerStrike.findMany({
      where: { customerId: ids.cust1, receiptId: subForReject.receipt.id },
    });
    assert.equal(strikes.length, 1, 'rejectReceipt with assignStrike must persist 1 CustomerStrike row');
  });

  it('14. ManualReceipt create, list, lookup, public QR verify, cancel + cross-block isolation', async () => {
    const created: any = await receiptsService.createManualReceipt(
      {
        receiptDate: '2026-11-11',
        paymentMode: 'Cash',
        memberName: 'E2E Manual Member',
        blockName: 'E2E Alpha Block',
        plotNumber: 'A-102',
        paymentCategory: 'Installment',
        onAccountOf: 'Monthly deposit test',
        amount: 25000,
      } as any,
      sessions.subAdminA,
      'e2e-manrec-create-1',
    );
    assert.equal(created.status, 'issued', 'createManualReceipt must issue receipt');
    manualReceiptId = created.id;
    manualSlipNumber = created.slipNumber;

    // Cross-block subAdminB cannot create for Alpha Block, view, or cancel subAdminA's manual receipt
    await assert.rejects(
      () =>
        receiptsService.createManualReceipt(
          {
            receiptDate: '2026-11-11',
            paymentMode: 'Cash',
            memberName: 'E2E Manual Unassigned Block',
            blockName: 'E2E Alpha Block',
            paymentCategory: 'Installment',
            onAccountOf: 'Cross block test',
            amount: 10000,
          } as any,
          sessions.subAdminB,
          'e2e-manrec-xb-create',
        ),
      (err: any) => err.status === 403,
      'cross-block subAdminB must be denied (403) creating manual receipt for Alpha Block',
    );

    const xbList = await receiptsService.getManualReceipts({ page: 1, pageSize: 10 }, sessions.subAdminB);
    assert.equal(xbList.data.some((r: any) => r.id === manualReceiptId), false, 'cross-block subAdminB must not see Alpha manual receipt in list');

    await assert.rejects(
      () => receiptsService.getManualReceiptById(manualReceiptId, sessions.subAdminB),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB must be denied reading Alpha manual receipt by ID',
    );

    await assert.rejects(
      () =>
        receiptsService.cancelManualReceipt(
          manualReceiptId,
          { reason: 'XB deny' },
          sessions.subAdminB,
          'e2e-manrec-xb-cancel',
        ),
      (err: any) => err.status === 403 || err.status === 404,
      'cross-block subAdminB must be denied cancelling Alpha manual receipt',
    );

    // Public QR verify works
    const pubVerify: any = await receiptsService.publicVerifySlip(manualSlipNumber);
    assert.equal(pubVerify.exists, true, 'manual slip must be found by publicVerifySlip');
    assert.equal(pubVerify.status, 'verified', 'issued manual slip verifies publicly as verified');

    // Authorized subAdminA can cancel own block manual receipt
    const cancelled: any = await receiptsService.cancelManualReceipt(
      manualReceiptId,
      { reason: 'Entered twice' },
      sessions.subAdminA,
      'e2e-manrec-cancel-1',
    );
    assert.equal(cancelled.status, 'cancelled', 'authorized subAdminA cancelManualReceipt must mark cancelled');
  });

  it('15. Minimal booking + merge into existing member + delete protections (RESTRICT ledger guard & empty delete)', async () => {
    // Sub-admins are intentionally forbidden from createMinimalBooking (must send booking request)
    await assert.rejects(
      () =>
        customersService.createMinimalBooking(
          {
            plotId: ids.plotMerge,
            customerName: 'E2E Minimal Forbidden SubAdmin',
            city: 'Abbottabad',
            phone: '03119998887',
          } as any,
          sessions.subAdminA,
        ),
      (err: any) => err.status === 403,
      'sub_admin must be denied direct createMinimalBooking (403)',
    );

    const minBooked = await customersService.createMinimalBooking(
      {
        plotId: ids.plotMerge,
        customerName: 'E2E Minimal Prospect',
        city: 'Abbottabad',
        phone: '03119998887',
      } as any,
      sessions.superAdmin,
    );
    assert.equal(minBooked.ok, true, 'superAdmin createMinimalBooking must return ok=true');
    const minCustId = minBooked.customer.id;
    const minBookingId = minBooked.booking.id;

    // Submit a pending receipt under minimal customer BEFORE merge (tests SocietyDocument + ReceiptSubmission merge!)
    await rawPrisma.receiptSubmission.create({
      data: {
        id: 'rcpt-e2e-merge-pre',
        customerId: minCustId,
        bookingId: minBookingId,
        depositoryBank: 'ABL',
        transactionRef: 'E2E-PRE-MERGE',
        paymentDate: new Date('2026-11-11'),
        amount: 50000,
        paymentKind: 'regular',
        receiptFileUrl: VALID_1X1_PNG_DATA_URL,
        status: 'pending',
      },
    });

    // Complete registration & merge into existing cust1 (CNIC 1310112345671) via assigned-block subAdminA
    const completed = await customersService.completeMemberRegistration(
      minCustId,
      {
        bookingId: minBookingId,
        membershipNo: 'PV-E2E-001',
        cnic: '1310112345671',
        fatherOrHusbandName: 'Test Father',
        phone: '03001112223',
        email: 'e2e1@pv.test',
        mailingAddress: 'Abbottabad',
        nokName: 'E2E NOK',
        nokCnic: '1310155544433',
        paymentType: 'one_time',
        confirmMerge: true,
        linkToCustomerId: ids.cust1,
      } as any,
      sessions.subAdminA,
    );
    assert.equal(completed.ok, true, 'assigned subAdminA completeMemberRegistration merge must return ok=true');

    const movedReceipt = await rawPrisma.receiptSubmission.findUnique({
      where: { id: 'rcpt-e2e-merge-pre' },
    });
    assert.equal(movedReceipt?.customerId, ids.cust1, 'merged ReceiptSubmission must move to target customer');
    const deletedMinCust = await rawPrisma.customer.findUnique({ where: { id: minCustId } });
    assert.equal(deletedMinCust, null, 'source minimal customer must be deleted after merge');

    // Negative: adminDeleteCustomer must refuse customer with live plots / verified ledger
    await assert.rejects(
      () => customersService.adminDeleteCustomer(ids.cust1, sessions.superAdmin),
      (err: any) => err.status === 400,
      'adminDeleteCustomer must reject (400) customer with active plots/ledger',
    );

    // Empty unlinked customer can be deleted cleanly by super_admin
    const tempCust = await rawPrisma.customer.create({
      data: {
        id: 'e2e-cust-empty-del',
        fullName: 'E2E Delete Me',
        registrationStatus: 'minimal',
      },
    });
    const delRes = await customersService.adminDeleteCustomer(tempCust.id, sessions.superAdmin);
    assert.equal(delRes.ok, true, 'adminDeleteCustomer must delete empty unlinked customer');
  });

  it('16 & 17. Direct PostgreSQL app_user RLS hardening assertions (negative tests across all protected tables)', async () => {
    const bId = await ensureOneYrBooking();
    const dpInfo = await ensureDpReceipt();
    const bRcptId = await ensureBalloonReceipt();

    // 1. Member cannot INSERT ReceiptSubmission as verified
    await assert.rejects(
      async () => {
        await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
          return tx.receiptSubmission.create({
            data: {
              id: `rcpt-forged-${crypto.randomBytes(4).toString('hex')}`,
              customerId: ids.cust1,
              bookingId: bId,
              depositoryBank: 'HBL',
              transactionRef: 'FORGED',
              paymentDate: new Date(),
              amount: 1000,
              paymentKind: 'regular',
              receiptFileUrl: 'forged.png',
              status: 'verified',
            },
          });
        });
      },
      undefined,
      'member direct INSERT of verified ReceiptSubmission must be blocked by RLS',
    );

    // 2. Member cannot UPDATE ReceiptSubmission or PaymentRecord directly under app_user
    const targetPr = await rawPrisma.paymentRecord.findFirst({ where: { bookingId: bId } });
    assert.ok(targetPr, 'target PaymentRecord must exist for RLS update guard check');
    const memberUpdPrCount = await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
      const r = await tx.paymentRecord.updateMany({
        where: { id: targetPr.id },
        data: { paidAmount: 999999 },
      });
      return r.count;
    });
    assert.equal(memberUpdPrCount, 0, 'member must update 0 PaymentRecord rows under app_user RLS');

    const memberUpdRcptCount = await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
      const r = await tx.receiptSubmission.updateMany({
        where: { id: dpInfo.receiptId },
        data: { status: 'verified' },
      });
      return r.count;
    });
    assert.equal(memberUpdRcptCount, 0, 'member must update 0 ReceiptSubmission rows under app_user RLS');

    // 3. Member cannot read ManualReceipt, ReceiptApprovalIdempotency, ReceiptNumberReservation, or AuditEntry
    await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
      const man = await tx.manualReceipt.findMany();
      const idemp = await tx.receiptApprovalIdempotency.findMany();
      const resv = await tx.receiptNumberReservation.findMany();
      const audits = await tx.auditEntry.findMany();
      assert.equal(man.length, 0, 'member sees 0 ManualReceipt rows');
      assert.equal(idemp.length, 0, 'member sees 0 ReceiptApprovalIdempotency rows');
      assert.equal(resv.length, 0, 'member sees 0 ReceiptNumberReservation rows');
      assert.equal(audits.length, 0, 'member sees 0 AuditEntry rows');
    });

    // 4. Cross-block sub_adminB sees 0 rows in blkA ReceiptSubmission, PaymentAllocation, SocietyDocument, CustomerStrike
    await prismaService.withScopedSession(sessions.subAdminB as any, async (tx) => {
      const rcpts = await tx.receiptSubmission.findMany({ where: { bookingId: bId } });
      const allocs = await tx.paymentAllocation.findMany({ where: { receiptId: bRcptId } });
      const socs = await tx.societyDocument.findMany({ where: { bookingId: bId } });
      const strikes = await tx.customerStrike.findMany({ where: { customerId: ids.cust1 } });
      assert.equal(rcpts.length, 0, 'cross-block subAdminB sees 0 blkA ReceiptSubmission rows');
      assert.equal(allocs.length, 0, 'cross-block subAdminB sees 0 blkA PaymentAllocation rows');
      assert.equal(socs.length, 0, 'cross-block subAdminB sees 0 blkA SocietyDocument rows');
      assert.equal(strikes.length, 0, 'cross-block subAdminB sees 0 blkA CustomerStrike rows');
    });

    // 5. Foreign key RESTRICT blocks deleting a ReceiptSubmission that has PaymentAllocation rows
    await assert.rejects(
      async () => {
        await rawPrisma.receiptSubmission.delete({ where: { id: bRcptId } });
      },
      undefined,
      'FK ON DELETE RESTRICT must reject deleting ReceiptSubmission with PaymentAllocation rows',
    );

    const isPgPermissionError = (err: unknown): boolean => {
      const e = err as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
      const code = String(e?.meta?.code ?? e?.code ?? '');
      const msg = String(e?.message ?? err ?? '');
      return code === '42501' || /42501|row-level security|insufficient_privilege|cannot alter|cannot modify/i.test(msg);
    };

    // 6. ManualReceipt UPDATE WITH CHECK prevents moving a receipt to another block or reassigning issuer
    const manBlkReceipt: any = await receiptsService.createManualReceipt(
      {
        receiptDate: '2026-11-11',
        paymentMode: 'Cash',
        memberName: 'E2E Manual Scope Guard Alpha',
        blockName: 'E2E Alpha Block',
        plotNumber: 'A-102',
        paymentCategory: 'Installment',
        onAccountOf: 'Scope guard test',
        amount: 15000,
      } as any,
      sessions.subAdminA,
      'e2e-manrec-scope-alpha',
    );
    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
          tx.manualReceipt.update({
            where: { id: manBlkReceipt.id },
            data: { blockName: 'E2E Bravo Block' },
          }),
        ),
      isPgPermissionError,
      'sub_adminA must be blocked by RLS WITH CHECK from moving ManualReceipt into Bravo Block',
    );

    const manUnassignedReceipt: any = await receiptsService.createManualReceipt(
      {
        receiptDate: '2026-11-11',
        paymentMode: 'Cash',
        memberName: 'E2E Manual Scope Guard Unassigned',
        paymentCategory: 'Installment',
        onAccountOf: 'Unassigned scope guard test',
        amount: 12000,
      } as any,
      sessions.subAdminA,
      'e2e-manrec-scope-unassigned',
    );
    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
          tx.manualReceipt.update({
            where: { id: manUnassignedReceipt.id },
            data: { issuedByAdminId: ids.subAdminB },
          }),
        ),
      isPgPermissionError,
      'sub_adminA must be blocked by RLS WITH CHECK from reassigning ManualReceipt issuer to sub_adminB',
    );

    await receiptsService.cancelManualReceipt(
      manBlkReceipt.id,
      { reason: 'E2E scope cleanup' },
      sessions.subAdminA,
      'e2e-manrec-scope-alpha-cancel',
    );
    await receiptsService.cancelManualReceipt(
      manUnassignedReceipt.id,
      { reason: 'E2E scope cleanup' },
      sessions.subAdminA,
      'e2e-manrec-scope-unassigned-cancel',
    );

    // 7. ReceiptSubmission trigger protects financial, QR, snapshot, and reversal columns
    const pendingGuardRcpt = await prismaService.withScopedSession(sessions.cust1 as any, async (tx) =>
      tx.receiptSubmission.create({
        data: {
          id: `rcpt-guard-${crypto.randomBytes(4).toString('hex')}`,
          customerId: ids.cust1,
          bookingId: bId,
          depositoryBank: 'HBL',
          transactionRef: `E2E-GUARD-${Date.now()}`,
          paymentDate: new Date('2026-11-11T00:00:00Z'),
          amount: 10000,
          paymentKind: 'regular',
          receiptFileUrl: 'guard.png',
          status: 'pending',
        },
      }),
    );

    const subAdminMergeOnly = {
      ...sessions.subAdminA,
      permissions: {
        can_create_customer: true,
        can_verify_receipts: false,
        can_book: false,
        can_reserve: false,
        can_view_sales_history: false,
        can_view_my_booking_requests: false,
      },
    };
    const mergeOnlyDeniedUpdates: Array<[string, Record<string, unknown>]> = [
      ['status', { status: 'verified' }],
      ['slipNumber', { slipNumber: 'PV-999999' }],
      ['verificationToken', { verificationToken: 'forged-token' }],
      ['amountSnapshot', { amountSnapshot: 999999 }],
      ['cancelledAt', { cancelledAt: new Date() }],
      ['rejectionReason', { rejectionReason: 'unauthorized' }],
    ];
    for (const [label, data] of mergeOnlyDeniedUpdates) {
      await assert.rejects(
        () =>
          prismaService.withScopedSession(subAdminMergeOnly as any, async (tx) =>
            tx.receiptSubmission.update({
              where: { id: pendingGuardRcpt.id },
              data: data as any,
            }),
          ),
        isPgPermissionError,
        `sub_admin with only can_create_customer must be blocked from altering ReceiptSubmission.${label}`,
      );
    }

    const alwaysImmutableUpdates: Array<[string, Record<string, unknown>]> = [
      ['amount', { amount: 1 }],
      ['paymentKind', { paymentKind: 'balloon' }],
      ['transactionRef', { transactionRef: 'TAMPERED-REF' }],
      ['paymentReversedAt', { paymentReversedAt: new Date() }],
    ];
    for (const [label, data] of alwaysImmutableUpdates) {
      await assert.rejects(
        () =>
          prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
            tx.receiptSubmission.update({
              where: { id: pendingGuardRcpt.id },
              data: data as any,
            }),
          ),
        isPgPermissionError,
        `sub_adminA even with can_verify_receipts must be blocked from altering ReceiptSubmission.${label}`,
      );
    }

    const mintedImmutableUpdates: Array<[string, Record<string, unknown>]> = [
      ['verificationToken', { verificationToken: 'rewritten-token' }],
      ['amountSnapshot', { amountSnapshot: 1 }],
      ['slipNumber', { slipNumber: 'PV-000001' }],
      ['integrityHash', { integrityHash: 'rewritten-hash' }],
    ];
    for (const [label, data] of mintedImmutableUpdates) {
      await assert.rejects(
        () =>
          prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
            tx.receiptSubmission.update({
              where: { id: bRcptId },
              data: data as any,
            }),
          ),
        isPgPermissionError,
        `sub_adminA must be blocked from overwriting already-minted ReceiptSubmission.${label}`,
      );
    }

    // 8. AuditEntry INSERT ... RETURNING works for authorized actors, blocks actor spoofing, and hides history from SELECT
    await prismaService.withScopedSession(sessions.subAdminA as any, async (tx) => {
      const createdAudit = await tx.auditEntry.create({
        data: {
          actorId: ids.subAdminA,
          actorName: 'Sub Admin A',
          actorRole: 'sub_admin',
          action: 'E2E_AUDIT_SELF',
          entityType: 'ReceiptSubmission',
          entityId: bRcptId,
          details: 'sub_admin self audit RETURNING check',
        },
      });
      assert.ok(createdAudit.id, 'sub_adminA AuditEntry INSERT ... RETURNING must return id');
      const histAudits = await tx.auditEntry.findMany({ where: { actorId: ids.subAdminA } });
      assert.equal(histAudits.length, 0, 'sub_adminA must see 0 historical AuditEntry rows on SELECT');
    });

    await prismaService.withScopedSession(sessions.cust1 as any, async (tx) => {
      const createdAudit = await tx.auditEntry.create({
        data: {
          actorId: ids.cust1,
          actorName: 'Customer One',
          actorRole: 'member',
          action: 'E2E_MEMBER_AUDIT_SELF',
          entityType: 'Customer',
          entityId: ids.cust1,
          details: 'member self audit RETURNING check',
        },
      });
      assert.ok(createdAudit.id, 'member AuditEntry INSERT ... RETURNING must return id');
      const histAudits = await tx.auditEntry.findMany();
      assert.equal(histAudits.length, 0, 'member must see 0 historical AuditEntry rows on SELECT');
    });

    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
          tx.auditEntry.create({
            data: {
              actorId: ids.superAdmin,
              actorName: 'Spoofed Super Admin',
              actorRole: 'sub_admin',
              action: 'E2E_AUDIT_SPOOF_ID',
              entityType: 'Customer',
              entityId: ids.cust1,
              details: 'spoofed actorId',
            },
          }),
        ),
      isPgPermissionError,
      'sub_adminA must be blocked by AuditEntry RLS from spoofing another actorId',
    );

    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.subAdminA as any, async (tx) =>
          tx.auditEntry.create({
            data: {
              actorId: ids.subAdminA,
              actorName: 'Sub Admin A',
              actorRole: 'super_admin',
              action: 'E2E_AUDIT_SPOOF_ROLE',
              entityType: 'Customer',
              entityId: ids.cust1,
              details: 'spoofed actorRole',
            },
          }),
        ),
      isPgPermissionError,
      'sub_adminA must be blocked by AuditEntry RLS from spoofing super_admin actorRole',
    );

    await assert.rejects(
      () =>
        prismaService.withScopedSession(sessions.cust1 as any, async (tx) =>
          tx.auditEntry.create({
            data: {
              actorId: ids.cust2,
              actorName: 'Spoofed Member',
              actorRole: 'member',
              action: 'E2E_MEMBER_SPOOF',
              entityType: 'Customer',
              entityId: ids.cust2,
              details: 'spoofed member actorId',
            },
          }),
        ),
      isPgPermissionError,
      'member must be blocked by AuditEntry RLS from spoofing another customer actorId',
    );
  });
});

