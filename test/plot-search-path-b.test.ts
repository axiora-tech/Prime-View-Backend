import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { PlotsService } from '../src/plots/plots.service';
import { PlotsController } from '../src/plots/plots.controller';
import { CustomersService } from '../src/customers/customers.service';

const PREFIX = `pv_plot_search_${Date.now()}`;
const BLOCK_A = `${PREFIX}_blkA`;
const BLOCK_B = `${PREFIX}_blkB`;
const SA_ID = `${PREFIX}_sa`;
const SUB_VIEW_ID = `${PREFIX}_sub_view`;
const SUB_CUST_ID = `${PREFIX}_sub_cust`;
const SUB_RECEIPT_ONLY_ID = `${PREFIX}_sub_rcpt`;
const CUST_ID = `${PREFIX}_cust`;
const PLOT_AVAIL_A_150 = `${PREFIX}_p150`;
const PLOT_AVAIL_A_201 = `${PREFIX}_p201`;
const PLOT_BOOKED_A_114 = `${PREFIX}_p114`;
const PLOT_RESERVED_A_115 = `${PREFIX}_p115`;
const PLOT_AMENITY_A = `${PREFIX}_pamn`;
const PLOT_ADJUST_A = `${PREFIX}_padj`;
const PLOT_AVAIL_B_151 = `${PREFIX}_p151`;
const INITIAL_BOOKING_ID = `${PREFIX}_init_book`;

const superSess = { role: 'super_admin', adminId: SA_ID, username: 'sa', fullName: 'Super Admin', permissions: {}, assignedBlocks: [] };
const subViewSess = {
  role: 'sub_admin',
  adminId: SUB_VIEW_ID,
  username: 'sub_view',
  fullName: 'Sub View',
  permissions: { can_view_master_plan: true },
  assignedBlocks: [BLOCK_A],
};
const subCustSess = {
  role: 'sub_admin',
  adminId: SUB_CUST_ID,
  username: 'sub_cust',
  fullName: 'Sub Cust',
  permissions: { can_create_customer: true, can_view_customers: true, can_book: true },
  assignedBlocks: [BLOCK_A],
};
const subReceiptOnlySess = {
  role: 'sub_admin',
  adminId: SUB_RECEIPT_ONLY_ID,
  username: 'sub_rcpt',
  fullName: 'Sub Rcpt',
  permissions: { can_verify_receipts: true },
  assignedBlocks: [BLOCK_A],
};

let prisma: PrismaService;
let plotsService: PlotsService;
let plotsController: PlotsController;
let customersService: CustomersService;

async function cleanup() {
  await prisma.$transaction(async (tx) => {
    // Synthetic 'pv_plot_search_' rows only: bypass append-only financial/audit triggers for isolated test teardown
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
    const createdBookings = await tx.booking.findMany({
      where: {
        OR: [{ id: { startsWith: 'pv_plot_search_' } }, { customerId: { startsWith: 'pv_plot_search_' } }],
      },
      select: { id: true },
    });
    const bookingIds = createdBookings.map((b) => b.id);
    if (bookingIds.length > 0) {
      await tx.paymentAllocation.deleteMany({
        where: { paymentRecord: { bookingId: { in: bookingIds } } },
      });
      await tx.receiptSubmission.deleteMany({
        where: { bookingId: { in: bookingIds } },
      });
      await tx.paymentRecord.deleteMany({
        where: { bookingId: { in: bookingIds } },
      });
      await tx.booking.deleteMany({
        where: { id: { in: bookingIds } },
      });
    }
    await tx.plotStatusHistory.deleteMany({
      where: { plotId: { startsWith: 'pv_plot_search_' } },
    });
    await tx.auditEntry.deleteMany({
      where: {
        OR: [
          { actorId: { startsWith: 'pv_plot_search_' } },
          { entityId: { startsWith: 'pv_plot_search_' } },
        ],
      },
    });
    await tx.plot.deleteMany({ where: { id: { startsWith: 'pv_plot_search_' } } });
    await tx.customer.deleteMany({ where: { id: { startsWith: 'pv_plot_search_' } } });
    await tx.blockAssignment.deleteMany({ where: { adminId: { startsWith: 'pv_plot_search_' } } });
    await tx.block.deleteMany({ where: { id: { startsWith: 'pv_plot_search_' } } });
    await tx.adminUser.deleteMany({ where: { id: { startsWith: 'pv_plot_search_' } } });
  });
}

test('Path B Registered Plot Search & Attachment Suite', async (t) => {
  process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';
  prisma = new PrismaService();
  await prisma.$connect();
  const realtimeStub = { broadcast: async () => {} } as any;
  plotsService = new PlotsService(prisma, realtimeStub);
  plotsController = new PlotsController(plotsService);
  customersService = new CustomersService(prisma, realtimeStub);

  await cleanup();

  await prisma.adminUser.createMany({
    data: [
      { id: SA_ID, username: `${PREFIX}_sa`, passwordHash: 'x', fullName: 'Super', email: `${PREFIX}_sa@t.local`, role: 'super_admin', permissions: {} },
      { id: SUB_VIEW_ID, username: `${PREFIX}_sv`, passwordHash: 'x', fullName: 'SubView', email: `${PREFIX}_sv@t.local`, role: 'sub_admin', permissions: { can_view_master_plan: true } },
      { id: SUB_CUST_ID, username: `${PREFIX}_sc`, passwordHash: 'x', fullName: 'SubCust', email: `${PREFIX}_sc@t.local`, role: 'sub_admin', permissions: { can_create_customer: true, can_view_customers: true, can_book: true } },
      { id: SUB_RECEIPT_ONLY_ID, username: `${PREFIX}_sr`, passwordHash: 'x', fullName: 'SubRcpt', email: `${PREFIX}_sr@t.local`, role: 'sub_admin', permissions: { can_verify_receipts: true } },
    ],
  });

  await prisma.block.createMany({
    data: [
      { id: BLOCK_A, name: 'Test Block A', totalPlots: 10 },
      { id: BLOCK_B, name: 'Test Block B', totalPlots: 10 },
    ],
  });

  await prisma.blockAssignment.createMany({
    data: [
      { adminId: SUB_VIEW_ID, blockId: BLOCK_A },
      { adminId: SUB_CUST_ID, blockId: BLOCK_A },
      { adminId: SUB_RECEIPT_ONLY_ID, blockId: BLOCK_A },
    ],
  });

  await prisma.customer.create({
    data: {
      id: CUST_ID,
      membershipNo: `PV-TEST-${Date.now().toString().slice(-6)}`,
      fullName: 'Test Member Path B',
      fatherOrHusbandName: 'Test Father',
      cnic: `35202${Date.now().toString().slice(-8)}`,
      phone: '03001234567',
      email: `${PREFIX}_cust@t.local`,
      mailingAddress: 'Test Address',
      nokName: 'Test NOK',
      nokCnic: '3520299999999',
      accountStatus: 'active',
      registrationStatus: 'complete',
    },
  });

  await prisma.plot.createMany({
    data: [
      { id: PLOT_AVAIL_A_150, blockId: BLOCK_A, plotNumber: '150', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'available' },
      { id: PLOT_AVAIL_A_201, blockId: BLOCK_A, plotNumber: '201', plotType: '5_marla', category: 'residential', size: '5 Marla', price: 3000000, status: 'available' },
      { id: PLOT_BOOKED_A_114, blockId: BLOCK_A, plotNumber: '114', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'booked', currentOwnerId: CUST_ID },
      { id: PLOT_RESERVED_A_115, blockId: BLOCK_A, plotNumber: '115', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'reserved' },
      { id: PLOT_AMENITY_A, blockId: BLOCK_A, plotNumber: 'AMN-150', plotType: 'amenity', category: 'amenity', size: '2 Kanal', price: 0, status: 'available' },
      { id: PLOT_ADJUST_A, blockId: BLOCK_A, plotNumber: '150-ADJ', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'available', isAdjustment: true },
      { id: PLOT_AVAIL_B_151, blockId: BLOCK_B, plotNumber: '151', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 12000000, status: 'available' },
    ],
  });

  await prisma.booking.create({
    data: {
      id: INITIAL_BOOKING_ID,
      customerId: CUST_ID,
      plotId: PLOT_BOOKED_A_114,
      paymentType: 'one_time',
      status: 'active',
      createdByAdminId: SA_ID,
    },
  });

  t.after(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  await t.test('1. Super-admin searches by plot number and finds eligible available plots across blocks', async () => {
    const res = await plotsController.findAll('', ' 15 ', superSess);
    const ids = res.map((p: any) => p.id);
    assert.ok(ids.includes(PLOT_AVAIL_A_150), 'Plot 150 in Block A must be returned');
    assert.ok(ids.includes(PLOT_AVAIL_B_151), 'Plot 151 in Block B must be returned for super_admin');
    assert.ok(!ids.includes(PLOT_RESERVED_A_115), 'Reserved plot 115 must not be returned');
    assert.ok(!ids.includes(PLOT_AMENITY_A), 'Amenity plot must not be returned');
    assert.ok(!ids.includes(PLOT_ADJUST_A), 'Adjustment plot must not be returned');
  });

  await t.test('2. Super-admin searches by plot size (case-insensitive) and excludes booked/non-available plots', async () => {
    const kanalRes = await plotsController.findAll('', '2 kanal', superSess);
    const kanalIds = kanalRes.map((p: any) => p.id);
    assert.ok(kanalIds.includes(PLOT_AVAIL_A_150));
    assert.ok(kanalIds.includes(PLOT_AVAIL_B_151));
    assert.ok(!kanalIds.includes(PLOT_BOOKED_A_114), 'Booked 2 Kanal plot must not be returned');
    assert.ok(!kanalIds.includes(PLOT_RESERVED_A_115), 'Reserved 2 Kanal plot must not be returned');
    assert.ok(!kanalIds.includes(PLOT_ADJUST_A), 'Adjustment plot must not be returned');
    assert.ok(!kanalIds.includes(PLOT_AVAIL_A_201), '5 Marla plot must not match 2 Kanal search');

    const marlaRes = await plotsController.findAll('', '5 Marla', superSess);
    assert.deepEqual(marlaRes.map((p: any) => p.id), [PLOT_AVAIL_A_201]);
  });

  await t.test('3. Booked plot cannot be returned by plot number search', async () => {
    const res = await plotsController.findAll('', '114', superSess);
    assert.equal(res.filter((p: any) => p.id === PLOT_BOOKED_A_114).length, 0);
  });

  await t.test('4. Minimum 2-character requirement is enforced after trimming', async () => {
    assert.deepEqual(await plotsController.findAll('', '1', superSess), []);
    assert.deepEqual(await plotsController.findAll('', '   1 ', superSess), []);
  });

  await t.test('5. Authorized sub-admins search only within assigned blocks (master-plan view OR customer booking permission)', async () => {
    const viewRes = await plotsController.findAll('', '2 Kanal', subViewSess);
    assert.deepEqual(viewRes.map((p: any) => p.id), [PLOT_AVAIL_A_150]);

    const custRes = await plotsController.findAll('', '2 Kanal', subCustSess);
    assert.deepEqual(custRes.map((p: any) => p.id), [PLOT_AVAIL_A_150]);
  });

  await t.test('6. Master Plan block grid view still requires can_view_master_plan, and unauthorized sub-admins remain blocked', async () => {
    await assert.rejects(
      () => plotsController.findAll(BLOCK_A, '', subCustSess),
      (err: any) => err instanceof ForbiddenException,
    );
    await assert.rejects(
      () => plotsController.findAll('', '150', subReceiptOnlySess),
      (err: any) => err instanceof ForbiddenException,
    );
  });

  await t.test('7. Path B addBookingToCustomer attaches searched plot transactionally and protects against duplicate/out-of-scope bookings', async () => {
    // Out-of-scope block B attachment rejected for sub-admin (RLS hides Plot -> NotFoundException, or ForbiddenException)
    await assert.rejects(
      () => customersService.addBookingToCustomer(
        CUST_ID,
        { plotId: PLOT_AVAIL_B_151, paymentType: 'one_time', plotPrice: 12000000 } as any,
        subCustSess,
      ),
      (err: any) => err instanceof ForbiddenException || err instanceof NotFoundException,
    );

    // Sub-admin with assigned Block A attaches PLOT_AVAIL_A_150 transactionally
    const attachRes = await customersService.addBookingToCustomer(
      CUST_ID,
      {
        plotId: PLOT_AVAIL_A_150,
        paymentType: 'installment',
        plotPrice: 10000000,
        installmentPlan: {
          totalPayment: 10000000,
          planYears: 1,
          downPaymentPercent: 25,
          biannualPercent: 28.8,
        },
      } as any,
      subCustSess,
    );
    assert.equal(attachRes.ok, true);
    assert.equal(attachRes.booking?.plotId, PLOT_AVAIL_A_150);

    // Newly booked plot 150 is no longer returned in search and duplicate booking is rejected
    const afterSearch = await plotsController.findAll('', '150', superSess);
    assert.equal(afterSearch.filter((p: any) => p.id === PLOT_AVAIL_A_150).length, 0);

    await assert.rejects(
      () => customersService.addBookingToCustomer(
        CUST_ID,
        { plotId: PLOT_AVAIL_A_150, paymentType: 'one_time', plotPrice: 10000000 } as any,
        superSess,
      ),
    );

    // Booked plot 114 is also rejected
    await assert.rejects(
      () => customersService.addBookingToCustomer(
        CUST_ID,
        { plotId: PLOT_BOOKED_A_114, paymentType: 'one_time', plotPrice: 10000000 } as any,
        superSess,
      ),
    );
  });
});
