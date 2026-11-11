import 'reflect-metadata';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { PermissionScopeGuard } from '../src/auth/guards/permission-scope.guard';
import { CustomersController } from '../src/customers/customers.controller';
import { CustomersService } from '../src/customers/customers.service';
import { ReceiptsController } from '../src/receipts/receipts.controller';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { PlotsController } from '../src/plots/plots.controller';
import { PlotsService } from '../src/plots/plots.service';

const PREFIX = `pv_mpps_${Date.now()}`;
const BLOCK_A = `${PREFIX}_blkA`;
const BLOCK_B = `${PREFIX}_blkB`;
const SA_ID = `${PREFIX}_sa`;
const SUB_CUST_ID = `${PREFIX}_sub_cust`;
const SUB_RCPT_ONLY_ID = `${PREFIX}_sub_rcpt`;
const CUST_A_ID = `${PREFIX}_custA`;
const CUST_B_ID = `${PREFIX}_custB`;
const CUST_MIN_ID = `${PREFIX}_custMin`;
const PLOT_BOOKED_A = `${PREFIX}_p_bookedA`;
const PLOT_BOOKED_B = `${PREFIX}_p_bookedB`;
const PLOT_HELD_A = `${PREFIX}_p_heldA`;
const PLOT_MIN_A = `${PREFIX}_p_minA`;
const PLOT_AVAIL_A1 = `${PREFIX}_p_availA1`;
const PLOT_AVAIL_A2 = `${PREFIX}_p_availA2`;
const PLOT_AMENITY_A = `${PREFIX}_p_amnA`;
const PLOT_ADJUST_A = `${PREFIX}_p_adjA`;
const PLOT_AVAIL_B1 = `${PREFIX}_p_availB1`;
const BOOKING_A_ID = `${PREFIX}_bkA`;
const BOOKING_B_ID = `${PREFIX}_bkB`;
const BOOKING_HELD_A_ID = `${PREFIX}_bkHeldA`;
const BOOKING_MIN_A_ID = `${PREFIX}_bkMinA`;
const PAY_A_INST_ID = `${PREFIX}_payA_1`;
const PAY_B_INST_ID = `${PREFIX}_payB_1`;

const superSess = {
  role: 'super_admin',
  adminId: SA_ID,
  username: `${PREFIX}_sa`,
  fullName: 'Super Admin',
  permissions: {},
  assignedBlocks: [],
};

const subCustSess = {
  role: 'sub_admin',
  adminId: SUB_CUST_ID,
  username: `${PREFIX}_subc`,
  fullName: 'Sub Cust',
  permissions: { can_create_customer: true, can_view_customers: true, can_book: true },
  assignedBlocks: [BLOCK_A],
};

const subRcptOnlySess = {
  role: 'sub_admin',
  adminId: SUB_RCPT_ONLY_ID,
  username: `${PREFIX}_subr`,
  fullName: 'Sub Rcpt',
  permissions: { can_verify_receipts: true },
  assignedBlocks: [BLOCK_A],
};

const custASess = {
  role: 'customer',
  customerId: CUST_A_ID,
  username: `PV-A-${PREFIX.slice(-6)}`,
  fullName: 'Hassan Test',
};

const custBSess = {
  role: 'customer',
  customerId: CUST_B_ID,
  username: `PV-B-${PREFIX.slice(-6)}`,
  fullName: 'Other Member',
};

function makeGuardContext(handler: Function, controllerClass: Function, session: any): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => controllerClass,
    switchToHttp: () => ({
      getRequest: () => ({
        user: session,
        adminSession: session,
        session,
        params: {},
        body: {},
        query: {},
      }),
    }),
  } as unknown as ExecutionContext;
}

let prisma: PrismaService;

async function cleanup() {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
    const createdBookings = await tx.booking.findMany({
      where: {
        OR: [{ id: { startsWith: 'pv_mpps_' } }, { customerId: { startsWith: 'pv_mpps_' } }],
      },
      select: { id: true },
    });
    const bookingIds = createdBookings.map((b) => b.id);
    if (bookingIds.length > 0) {
      await tx.paymentAllocation.deleteMany({
        where: { paymentRecord: { bookingId: { in: bookingIds } } },
      });
      await tx.receiptSubmission.deleteMany({
        where: { OR: [{ bookingId: { in: bookingIds } }, { customerId: { startsWith: 'pv_mpps_' } }] },
      });
      await tx.societyDocument.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.paymentRecord.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.booking.deleteMany({ where: { id: { in: bookingIds } } });
    }
    await tx.customerDocument.deleteMany({ where: { customerId: { startsWith: 'pv_mpps_' } } });
    await tx.plotStatusHistory.deleteMany({ where: { plotId: { startsWith: 'pv_mpps_' } } });
    await tx.auditEntry.deleteMany({
      where: {
        OR: [
          { actorId: { startsWith: 'pv_mpps_' } },
          { entityId: { startsWith: 'pv_mpps_' } },
        ],
      },
    });
    await tx.plot.deleteMany({ where: { id: { startsWith: 'pv_mpps_' } } });
    await tx.customer.deleteMany({ where: { id: { startsWith: 'pv_mpps_' } } });
    await tx.blockAssignment.deleteMany({ where: { adminId: { startsWith: 'pv_mpps_' } } });
    await tx.block.deleteMany({ where: { id: { startsWith: 'pv_mpps_' } } });
    await tx.adminUser.deleteMany({ where: { id: { startsWith: 'pv_mpps_' } } });
  });
}

test('Member Portal Authorization, Canonical Photo & Both Plot Selectors E2E (PG 17.11 RLS)', async (t) => {
  process.env.ENABLE_DB_RLS_ROLE_SWITCH = 'true';
  prisma = new PrismaService();
  await prisma.$connect();

  const realtimeStub = { broadcast: async () => {} } as any;
  const storageStub = {
    generateSignedViewUrl: async ({ bucket, key }: { bucket: string; key: string }) => ({
      ok: true,
      viewUrl: `https://signed.local/${bucket}/${key}`,
    }),
    verifyUploadedObject: async () => ({ valid: true }),
    deleteUploadedObject: async () => {},
  } as any;

  const customersService = new CustomersService(prisma, realtimeStub, storageStub);
  const receiptsService = new ReceiptsService(prisma, realtimeStub, storageStub);
  const plotsService = new PlotsService(prisma, realtimeStub);

  const customersController = new CustomersController(customersService);
  const receiptsController = new ReceiptsController(receiptsService);
  const plotsController = new PlotsController(plotsService);
  const guard = new PermissionScopeGuard(new Reflector());

  await cleanup();

  await prisma.adminUser.createMany({
    data: [
      { id: SA_ID, username: superSess.username, passwordHash: 'x', fullName: 'Super Admin', email: `${PREFIX}_sa@t.local`, role: 'super_admin', permissions: {} },
      { id: SUB_CUST_ID, username: subCustSess.username, passwordHash: 'x', fullName: 'Sub Cust', email: `${PREFIX}_sc@t.local`, role: 'sub_admin', permissions: subCustSess.permissions },
      { id: SUB_RCPT_ONLY_ID, username: subRcptOnlySess.username, passwordHash: 'x', fullName: 'Sub Rcpt', email: `${PREFIX}_sr@t.local`, role: 'sub_admin', permissions: subRcptOnlySess.permissions },
    ],
  });

  await prisma.block.createMany({
    data: [
      { id: BLOCK_A, name: 'Elite Block Test', totalPlots: 20 },
      { id: BLOCK_B, name: 'Overseas Block Test', totalPlots: 20 },
    ],
  });

  await prisma.blockAssignment.createMany({
    data: [
      { adminId: SUB_CUST_ID, blockId: BLOCK_A },
      { adminId: SUB_RCPT_ONLY_ID, blockId: BLOCK_A },
    ],
  });

  const cnicSuffix = Date.now().toString().slice(-8);
  await prisma.customer.createMany({
    data: [
      {
        id: CUST_A_ID,
        membershipNo: custASess.username,
        fullName: 'Hassan Test',
        fatherOrHusbandName: 'Zia',
        city: 'Mansehra',
        cnic: `35201${cnicSuffix}`,
        phone: '03001112223',
        email: `${PREFIX}_a@t.local`,
        mailingAddress: 'Mansehra Road',
        nokName: 'NOK A',
        nokCnic: '3520199999991',
        accountStatus: 'active',
        registrationStatus: 'complete',
      },
      {
        id: CUST_B_ID,
        membershipNo: custBSess.username,
        fullName: 'Other Member',
        fatherOrHusbandName: 'Father B',
        city: 'Lahore',
        cnic: `35202${cnicSuffix}`,
        phone: '03004445556',
        email: `${PREFIX}_b@t.local`,
        mailingAddress: 'Lahore',
        nokName: 'NOK B',
        nokCnic: '3520299999992',
        accountStatus: 'active',
        registrationStatus: 'complete',
      },
      {
        id: CUST_MIN_ID,
        membershipNo: null,
        fullName: 'Minimal Member',
        cnic: `35203${cnicSuffix}`,
        phone: '03007778889',
        accountStatus: 'active',
        registrationStatus: 'minimal',
      },
    ],
  });

  await prisma.plot.createMany({
    data: [
      { id: PLOT_BOOKED_A, blockId: BLOCK_A, plotNumber: '501', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'booked', currentOwnerId: CUST_A_ID },
      { id: PLOT_BOOKED_B, blockId: BLOCK_B, plotNumber: '502', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'booked', currentOwnerId: CUST_B_ID },
      { id: PLOT_HELD_A, blockId: BLOCK_A, plotNumber: '503', plotType: '1_kanal', category: 'residential', size: '1 Kanal', price: 6000000, status: 'booked', currentOwnerId: CUST_A_ID },
      { id: PLOT_MIN_A, blockId: BLOCK_A, plotNumber: '504', plotType: '10_marla', category: 'residential', size: '10 Marla', price: 4000000, status: 'booked', currentOwnerId: CUST_MIN_ID },
      { id: PLOT_AVAIL_A1, blockId: BLOCK_A, plotNumber: '550', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'available' },
      { id: PLOT_AVAIL_A2, blockId: BLOCK_A, plotNumber: '551', plotType: '5_marla', category: 'residential', size: '5 Marla', price: 2500000, status: 'available' },
      { id: PLOT_AMENITY_A, blockId: BLOCK_A, plotNumber: 'AMN-55', plotType: 'amenity', category: 'amenity', size: '2 Kanal', price: 0, status: 'available' },
      { id: PLOT_ADJUST_A, blockId: BLOCK_A, plotNumber: '550-ADJ', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 10000000, status: 'available', isAdjustment: true },
      { id: PLOT_AVAIL_B1, blockId: BLOCK_B, plotNumber: '552', plotType: '2_kanal', category: 'residential', size: '2 Kanal', price: 12000000, status: 'available' },
    ],
  });

  await prisma.booking.createMany({
    data: [
      { id: BOOKING_A_ID, customerId: CUST_A_ID, plotId: PLOT_BOOKED_A, paymentType: 'installment', status: 'active', createdByAdminId: SA_ID },
      { id: BOOKING_B_ID, customerId: CUST_B_ID, plotId: PLOT_BOOKED_B, paymentType: 'installment', status: 'active', createdByAdminId: SA_ID },
      { id: BOOKING_HELD_A_ID, customerId: CUST_A_ID, plotId: PLOT_HELD_A, paymentType: 'installment', status: 'active', createdByAdminId: SA_ID },
      { id: BOOKING_MIN_A_ID, customerId: CUST_MIN_ID, plotId: PLOT_MIN_A, paymentType: 'installment', status: 'pending_setup', createdByAdminId: SUB_CUST_ID },
    ],
  });

  await prisma.paymentRecord.createMany({
    data: [
      { id: PAY_A_INST_ID, bookingId: BOOKING_A_ID, feeType: 'plot_installment', installmentNumber: 1, dueDate: new Date('2026-12-01'), amount: 500000, paidAmount: 0, status: 'pending' },
      { id: `${PAY_A_INST_ID}_2`, bookingId: BOOKING_A_ID, feeType: 'plot_installment', installmentNumber: 2, dueDate: new Date('2027-01-01'), amount: 500000, paidAmount: 0, status: 'pending' },
      { id: PAY_B_INST_ID, bookingId: BOOKING_B_ID, feeType: 'plot_installment', installmentNumber: 1, dueDate: new Date('2026-12-01'), amount: 500000, paidAmount: 0, status: 'pending' },
    ],
  });

  t.after(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  await t.test('1. PermissionScopeGuard permits @AllowCustomer() routes for customers and blocks admin routes with 403', async () => {
    const allowedCustomerEndpoints: Array<[Function, Function]> = [
      [CustomersController.prototype.findOne, CustomersController],
      [CustomersController.prototype.updateProfile, CustomersController],
      [CustomersController.prototype.acceptTerms, CustomersController],
      [CustomersController.prototype.changePassword, CustomersController],
      [ReceiptsController.prototype.submitReceipt, ReceiptsController],
      [ReceiptsController.prototype.getCustomerReceipts, ReceiptsController],
      [ReceiptsController.prototype.getUnreadCount, ReceiptsController],
      [ReceiptsController.prototype.getBalloonPreview, ReceiptsController],
      [ReceiptsController.prototype.getReceiptFile, ReceiptsController],
    ];
    for (const [handler, ctrl] of allowedCustomerEndpoints) {
      assert.ok(handler, 'Handler reference must exist');
      assert.equal(guard.canActivate(makeGuardContext(handler, ctrl, custASess)), true, `${handler.name} should allow customer`);
    }

    const forbiddenAdminEndpoints: Array<[Function, Function]> = [
      [CustomersController.prototype.findAll, CustomersController],
      [CustomersController.prototype.createCustomerWithBooking, CustomersController],
      [CustomersController.prototype.uploadDocument, CustomersController],
      [CustomersController.prototype.deleteDocument, CustomersController],
      [CustomersController.prototype.deleteDocumentDirect, CustomersController],
      [CustomersController.prototype.addBookingToCustomer, CustomersController],
      [CustomersController.prototype.setPaymentPlan, CustomersController],
      [ReceiptsController.prototype.getAdminReceipts, ReceiptsController],
      [ReceiptsController.prototype.recordManualPayment, ReceiptsController],
      [ReceiptsController.prototype.verifyReceipt, ReceiptsController],
      [ReceiptsController.prototype.rejectReceipt, ReceiptsController],
      [PlotsController.prototype.findAll, PlotsController],
    ];
    for (const [handler, ctrl] of forbiddenAdminEndpoints) {
      assert.ok(handler, 'Admin handler reference must exist');
      assert.throws(
        () => guard.canActivate(makeGuardContext(handler, ctrl, custASess)),
        (err: any) => err instanceof ForbiddenException,
        `${handler.name} must deny customer role`,
      );
    }

    assert.equal(guard.canActivate(makeGuardContext(CustomersController.prototype.findAll, CustomersController, subCustSess)), true);
  });

  await t.test('2. Member reads own profile via GET /customers/:id under PG RLS; cannot read another member profile', async () => {
    const ownProfile: any = await customersController.findOne(CUST_A_ID, custASess);
    assert.equal(ownProfile.id, CUST_A_ID);
    assert.equal(ownProfile.fullName, 'Hassan Test');
    assert.equal(ownProfile.fatherOrHusbandName, 'Zia');
    assert.equal(ownProfile.city, 'Mansehra');
    assert.equal(ownProfile.membershipNo, custASess.username);
    assert.ok(Array.isArray(ownProfile.bookings) && ownProfile.bookings.length >= 1);

    await assert.rejects(
      () => customersController.findOne(CUST_B_ID, custASess),
      (err: any) => err instanceof ForbiddenException,
    );

    await assert.rejects(
      () => customersController.updateProfile(CUST_B_ID, { city: 'Karachi' }, custASess),
      (err: any) => err instanceof ForbiddenException,
    );

    await assert.rejects(
      () => customersController.acceptTerms(CUST_B_ID, custASess),
      (err: any) => err instanceof ForbiddenException,
    );
  });

  await t.test('3. Member submits pending receipt, lists /receipts/me, unread count, balloon preview, and receipt file; blocked on other member booking', async () => {
    const submittedRes: any = await receiptsController.submitReceipt(
      {
        plotId: PLOT_BOOKED_A,
        paymentType: 'installment',
        installmentNumber: 1,
        depositoryBank: 'Meezan Bank',
        transactionRef: `TXN-${PREFIX}`,
        paymentDate: '2026-11-10',
        amount: 500000,
        receiptFileUrl: 'receipts:member-slip-1.jpg',
        paymentKind: 'regular',
      },
      custASess,
    );
    const submitted = submittedRes?.receipt || submittedRes;
    assert.equal(submitted.status, 'pending');
    assert.equal(submitted.customerId, CUST_A_ID);

    const myReceiptsRes: any = await receiptsController.getCustomerReceipts(custASess);
    assert.equal(myReceiptsRes.ok, true);
    assert.ok(myReceiptsRes.receipts.some((r: any) => r.id === submitted.id));

    const unread: any = await receiptsController.getUnreadCount('', custASess);
    assert.equal(unread.ok, true);
    assert.equal(typeof unread.unreadCount, 'number');

    const preview: any = await receiptsController.getBalloonPreview(
      PLOT_BOOKED_A,
      BOOKING_A_ID,
      '600000',
      CUST_A_ID,
      custASess,
    );
    assert.ok(preview && typeof preview === 'object');

    const fileMeta: any = await receiptsController.getReceiptFile(submitted.id, custASess);
    assert.ok(fileMeta);
    assert.ok(String(fileMeta.receiptFileUrl || fileMeta.fileUrl || '').includes('member-slip-1.jpg'));

    // Cross-member receipt file access denied (RLS returns null -> NotFoundException, or ForbiddenException)
    await assert.rejects(
      () => receiptsController.getReceiptFile(submitted.id, custBSess),
      (err: any) => err instanceof ForbiddenException || err instanceof NotFoundException,
    );

    await assert.rejects(
      () =>
        receiptsController.submitReceipt(
          {
            plotId: PLOT_BOOKED_B,
            paymentType: 'installment',
            installmentNumber: 1,
            depositoryBank: 'HBL',
            transactionRef: `TXN-BAD-${PREFIX}`,
            paymentDate: '2026-11-10',
            amount: 500000,
            receiptFileUrl: 'receipts:bad.jpg',
          },
          custASess,
        ),
      (err: any) => err instanceof ForbiddenException || err?.code === '42501',
    );

    await assert.rejects(
      () =>
        receiptsController.getBalloonPreview(
          PLOT_BOOKED_B,
          BOOKING_B_ID,
          '50000',
          CUST_B_ID,
          custASess,
        ),
      (err: any) => err instanceof ForbiddenException || err instanceof NotFoundException,
    );
  });

  await t.test('4. Shared plot selector endpoint searches plotNumber and size with trim, scope, and exclusion rules', async () => {
    const byNum: any[] = await plotsController.findAll('', '  55 ', subCustSess);
    const numIds = byNum.map((p) => p.id);
    assert.ok(numIds.includes(PLOT_AVAIL_A1));
    assert.ok(numIds.includes(PLOT_AVAIL_A2));
    assert.ok(!numIds.includes(PLOT_AVAIL_B1), 'Sub-admin must not receive unassigned block plots');
    assert.ok(!numIds.includes(PLOT_AMENITY_A), 'Amenity plot excluded');
    assert.ok(!numIds.includes(PLOT_ADJUST_A), 'Adjustment plot excluded');

    const bySize: any[] = await plotsController.findAll('', ' 2 kAnAl ', superSess);
    const sizeIds = bySize.map((p) => p.id);
    assert.ok(sizeIds.includes(PLOT_AVAIL_A1));
    assert.ok(sizeIds.includes(PLOT_AVAIL_B1));
    assert.ok(!sizeIds.includes(PLOT_BOOKED_A), 'Booked plots excluded');

    const tooShort = await plotsController.findAll('', ' 5 ', superSess);
    assert.deepEqual(tooShort, []);

    await assert.rejects(
      () => plotsController.findAll('', '55', subRcptOnlySess),
      (err: any) => err instanceof ForbiddenException || err instanceof NotFoundException,
    );
  });

  await t.test('5. Canonical applicant_photo rejects data/blob URIs, persists private ref across workflows, preserves when omitted, and resolves signed URL', async () => {
    // Reject base64 data URI and blob URI
    await assert.rejects(
      () =>
        customersController.uploadDocument(
          CUST_A_ID,
          {
            type: 'applicant_photo' as any,
            fileUrl: 'data:image/jpeg;base64,/9j/4AAQ',
            fileName: 'photo.jpg',
          },
          superSess,
        ),
      (err: any) => err instanceof BadRequestException,
    );

    await assert.rejects(
      () =>
        customersController.updateProfile(
          CUST_A_ID,
          { applicantPhotoUrl: 'blob:http://localhost:3000/1234' },
          custASess,
        ),
      (err: any) => err instanceof BadRequestException,
    );

    // Booking confirmation uploads canonical private photo ref for existing held/booked customer via setPaymentPlanForHeldPlot
    await customersService.setPaymentPlanForHeldPlot(
      CUST_A_ID,
      PLOT_HELD_A,
      {
        paymentType: 'one_time',
        plotPrice: 6000000,
        applicantPhotoUrl: 'customer-documents:booking-confirm-v1.jpg',
      },
      superSess,
    );

    // Admin Customer Directory & Document section both resolve signed URL
    const dirList = await customersService.findAll(superSess, { search: custASess.username, page: 1, pageSize: 20 });
    const rowA = dirList.customers.find((c: any) => c.id === CUST_A_ID);
    assert.equal(rowA?.applicantPhotoUrl, 'https://signed.local/customer-documents/booking-confirm-v1.jpg');

    const detailA: any = await customersController.findOne(CUST_A_ID, custASess);
    assert.equal(detailA.applicantPhotoUrl, 'https://signed.local/customer-documents/booking-confirm-v1.jpg');
    assert.equal(detailA.documents[0]?.fileUrl, 'https://signed.local/customer-documents/booking-confirm-v1.jpg');

    // Adding another booking with OMITTED applicantPhotoUrl preserves existing canonical photo
    await customersService.addBookingToCustomer(
      CUST_A_ID,
      {
        plotId: PLOT_AVAIL_A2,
        paymentType: 'one_time',
        plotPrice: 2500000,
      },
      superSess,
    );
    const afterOmit: any = await customersController.findOne(CUST_A_ID, superSess);
    assert.equal(afterOmit.applicantPhotoUrl, 'https://signed.local/customer-documents/booking-confirm-v1.jpg');

    // Member updates avatar -> latest photo reflected consistently in Member Profile AND Customer Directory
    const updatedRes: any = await customersController.updateProfile(
      CUST_A_ID,
      { applicantPhotoUrl: 'customer-documents:member-avatar-v2.jpg' },
      custASess,
    );
    assert.equal(updatedRes.customer.applicantPhotoUrl, 'https://signed.local/customer-documents/member-avatar-v2.jpg');

    const dirAfterAvatar = await customersService.findAll(superSess, { search: custASess.username, page: 1, pageSize: 20 });
    const rowAAfter = dirAfterAvatar.customers.find((c: any) => c.id === CUST_A_ID);
    assert.equal(rowAAfter?.applicantPhotoUrl, 'https://signed.local/customer-documents/member-avatar-v2.jpg');

    // Minimal registration completion with applicantPhotoUrl saves canonical photo too
    await customersService.completeMemberRegistration(
      CUST_MIN_ID,
      {
        bookingId: BOOKING_MIN_A_ID,
        plotId: PLOT_MIN_A,
        membershipNo: `PV-MIN-${PREFIX.slice(-5)}`,
        fatherOrHusbandName: 'Min Father',
        phone: '03007778889',
        email: `${PREFIX}_min@t.local`,
        mailingAddress: 'Min Address',
        nokName: 'Min NOK',
        nokCnic: '3520399999993',
        paymentType: 'one_time',
        plotPrice: 4000000,
        portalPassword: 'TestPassword123!',
        applicantPhotoUrl: 'customer-documents:min-complete-v1.jpg',
      },
      superSess,
    );
    const minDetail: any = await customersController.findOne(CUST_MIN_ID, superSess);
    assert.equal(minDetail.applicantPhotoUrl, 'https://signed.local/customer-documents/min-complete-v1.jpg');
  });
});
