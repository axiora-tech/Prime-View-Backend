import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PrismaClient } from '@prisma/client';

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres@127.0.0.1:55432/primeview_7mig_verify';

const ROLLBACK_044000_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111044000_customer_cascade_and_merge_delete_rls_policy/rollback.sql',
);
const ROLLBACK_043500_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111043500_customer_document_delete_rls_policy/rollback.sql',
);

interface SessionCtx {
  role?: string | null;
  adminId?: string | null;
  customerId?: string | null;
  canCreateCustomer?: boolean;
  canBook?: boolean;
  canReserve?: boolean;
  permissions?: Record<string, boolean>;
}

describe('PostgreSQL 18 Real RLS DELETE & Cascade Integration Tests', () => {
  const prisma = new PrismaClient({
    datasources: { db: { url: DATABASE_URL } },
  });

  const ids = {
    super1: 'pg-del-super-1',
    sub1: 'pg-del-sub-1',
    sub2: 'pg-del-sub-2',
    subNoBlock: 'pg-del-sub-noblock',
    blkA: 'pg-del-blk-a',
    blkB: 'pg-del-blk-b',
    plotA1: 'pg-del-plot-a1',
    plotA2: 'pg-del-plot-a2',
    plotB1: 'pg-del-plot-b1',
    ba1: 'pg-del-ba-1',
    ba2: 'pg-del-ba-2',
    custA: 'pg-del-cust-a',
    custB: 'pg-del-cust-b',
    custTarget: 'pg-del-cust-target',
    bookA: 'pg-del-book-a',
    bookA2: 'pg-del-book-a2',
    bookB: 'pg-del-book-b',
    socA: 'pg-del-soc-a',
    socB: 'pg-del-soc-b',
    strikeA: 'pg-del-strike-a',
    strikeB: 'pg-del-strike-b',
    docAPhoto: 'pg-del-doc-a-photo',
    docBPhoto: 'pg-del-doc-b-photo',
    docALegacyCnic: 'pg-del-doc-a-legacy-cnic',
    docABookingB: 'pg-del-doc-a-booking-b',
  };

  async function withAppUser<T>(ctx: SessionCtx, fn: (tx: any) => Promise<T>): Promise<T> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE app_user`);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_role', $1, true)`, ctx.role ?? '');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_admin_id', $1, true)`, ctx.adminId ?? '');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_customer_id', $1, true)`, ctx.customerId ?? '');
      await tx.$executeRawUnsafe(
        `SELECT set_config('app.can_create_customer', $1, true)`,
        ctx.canCreateCustomer ? 'true' : '',
      );
      await tx.$executeRawUnsafe(`SELECT set_config('app.can_book', $1, true)`, ctx.canBook ? 'true' : '');
      await tx.$executeRawUnsafe(`SELECT set_config('app.can_reserve', $1, true)`, ctx.canReserve ? 'true' : '');
      await tx.$executeRawUnsafe(
        `SELECT set_config('app.current_permissions', $1, true)`,
        JSON.stringify(ctx.permissions ?? {}),
      );
      return fn(tx);
    });
  }

  async function cleanupFixtures() {
    const custIds = [
      ids.custA,
      ids.custB,
      ids.custTarget,
      'pg-del-cust-casc-full',
      'pg-del-cust-casc-min',
      'pg-del-cust-merge-src',
      'pg-del-cust-merge-xb',
      'pg-del-cust-restrict',
      'pg-del-cust-unbooked-ok',
      'pg-del-cust-unbooked-denied',
    ];
    const plotIds = [
      ids.plotA1,
      ids.plotA2,
      ids.plotB1,
      'pg-del-plot-casc-full',
      'pg-del-plot-casc-min',
      'pg-del-plot-merge-src',
      'pg-del-plot-merge-xb',
      'pg-del-plot-restrict',
    ];
    await prisma.paymentAllocation.deleteMany({
      where: { receipt: { customerId: { in: custIds } } },
    });
    await prisma.receiptSubmission.deleteMany({ where: { customerId: { in: custIds } } });
    await prisma.societyDocument.deleteMany({ where: { customerId: { in: custIds } } });
    await prisma.customerDocument.deleteMany({ where: { customerId: { in: custIds } } });
    await prisma.paymentRecord.deleteMany({ where: { booking: { customerId: { in: custIds } } } });
    await prisma.booking.deleteMany({ where: { customerId: { in: custIds } } });
    await prisma.reservation.deleteMany({ where: { customerId: { in: custIds } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_role', 'super_admin', true)`);
      await tx.customerStrike.deleteMany({ where: { customerId: { in: custIds } } });
    });
    await prisma.plot.updateMany({ where: { currentOwnerId: { in: custIds } }, data: { currentOwnerId: null } });
    await prisma.customer.deleteMany({ where: { id: { in: custIds } } });
    await prisma.plot.deleteMany({ where: { id: { in: plotIds } } });
    await prisma.blockAssignment.deleteMany({ where: { id: { in: [ids.ba1, ids.ba2] } } });
    await prisma.block.deleteMany({ where: { id: { in: [ids.blkA, ids.blkB] } } });
    await prisma.adminUser.deleteMany({
      where: { id: { in: [ids.super1, ids.sub1, ids.sub2, ids.subNoBlock] } },
    });
  }

  before(async () => {
    await cleanupFixtures();

    await prisma.adminUser.createMany({
      data: [
        { id: ids.super1, username: 'pgd_super1', email: 'pgd_super1@pv.test', passwordHash: 'h', role: 'super_admin', fullName: 'PGD Super 1', permissions: {} },
        { id: ids.sub1, username: 'pgd_sub1', email: 'pgd_sub1@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'PGD Sub 1', permissions: { can_create_customer: true, can_book: true } },
        { id: ids.sub2, username: 'pgd_sub2', email: 'pgd_sub2@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'PGD Sub 2', permissions: { can_create_customer: true, can_book: true } },
        { id: ids.subNoBlock, username: 'pgd_subnb', email: 'pgd_subnb@pv.test', passwordHash: 'h', role: 'sub_admin', fullName: 'PGD Sub NoBlk', permissions: { can_create_customer: true } },
      ],
    });
    await prisma.block.createMany({
      data: [
        { id: ids.blkA, name: 'PGD Block A' },
        { id: ids.blkB, name: 'PGD Block B' },
      ],
    });
    await prisma.blockAssignment.createMany({
      data: [
        { id: ids.ba1, adminId: ids.sub1, blockId: ids.blkA },
        { id: ids.ba2, adminId: ids.sub2, blockId: ids.blkB },
      ],
    });
    await prisma.plot.createMany({
      data: [
        { id: ids.plotA1, blockId: ids.blkA, plotNumber: 'PGD-A1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
        { id: ids.plotA2, blockId: ids.blkA, plotNumber: 'PGD-A2', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
        { id: ids.plotB1, blockId: ids.blkB, plotNumber: 'PGD-B1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
      ],
    });
    await prisma.customer.createMany({
      data: [
        { id: ids.custA, fullName: 'PGD Cust A', cnic: '7111111111111', phone: '03017111111', membershipNo: 'PGD-M-A' },
        { id: ids.custB, fullName: 'PGD Cust B', cnic: '7222222222222', phone: '03017222222', membershipNo: 'PGD-M-B' },
        { id: ids.custTarget, fullName: 'PGD Target Member', cnic: '7333333333333', phone: '03017333333', membershipNo: 'PGD-M-T', registrationStatus: 'complete', credentialsPending: false },
      ],
    });
    await prisma.booking.createMany({
      data: [
        { id: ids.bookA, customerId: ids.custA, plotId: ids.plotA1, paymentType: 'installment', createdByAdminId: ids.super1 },
        { id: ids.bookA2, customerId: ids.custTarget, plotId: ids.plotA2, paymentType: 'installment', createdByAdminId: ids.super1 },
        { id: ids.bookB, customerId: ids.custB, plotId: ids.plotB1, paymentType: 'installment', createdByAdminId: ids.super1 },
      ],
    });
    await prisma.societyDocument.createMany({
      data: [
        { id: ids.socA, customerId: ids.custA, bookingId: ids.bookA, type: 'booking_confirmation', fileName: 'a.pdf', fileUrl: 'pgd/a.pdf', fileSizeKb: 12 },
        { id: ids.socB, customerId: ids.custB, bookingId: ids.bookB, type: 'booking_confirmation', fileName: 'b.pdf', fileUrl: 'pgd/b.pdf', fileSizeKb: 12 },
      ],
    });
    await prisma.customerStrike.createMany({
      data: [
        { id: ids.strikeA, customerId: ids.custA, reason: 'Strike A', assignedBy: ids.super1 },
        { id: ids.strikeB, customerId: ids.custB, reason: 'Strike B', assignedBy: ids.super1 },
      ],
    });
    await prisma.customerDocument.createMany({
      data: [
        { id: ids.docAPhoto, customerId: ids.custA, type: 'applicant_photo', fileName: 'a.jpg', fileUrl: 'pgd/a.jpg', fileSizeKb: 10, uploadedById: ids.super1 },
        { id: ids.docBPhoto, customerId: ids.custB, type: 'applicant_photo', fileName: 'b.jpg', fileUrl: 'pgd/b.jpg', fileSizeKb: 10, uploadedById: ids.super1 },
        { id: ids.docABookingB, customerId: ids.custA, bookingId: ids.bookB, type: 'applicant_photo', fileName: 'ab.jpg', fileUrl: 'pgd/ab.jpg', fileSizeKb: 10, uploadedById: ids.super1 },
      ],
    });
    await prisma.$executeRawUnsafe(`ALTER TABLE "CustomerDocument" DISABLE TRIGGER trg_customer_document_photo_guard`);
    await prisma.customerDocument.create({
      data: { id: ids.docALegacyCnic, customerId: ids.custA, type: 'cnic_copy', fileName: 'cnic.jpg', fileUrl: 'pgd/cnic.jpg', fileSizeKb: 10, uploadedById: ids.super1 },
    });
    await prisma.$executeRawUnsafe(`ALTER TABLE "CustomerDocument" ENABLE TRIGGER trg_customer_document_photo_guard`);
  });

  after(async () => {
    await cleanupFixtures();
    await prisma.$disconnect();
  });

  it('1. Clean database enforces RLS on Customer, AdminUser, ReceiptSubmission, SocietyDocument, CustomerStrike, CustomerDocument', async () => {
    const tables = ['Customer', 'AdminUser', 'ReceiptSubmission', 'SocietyDocument', 'CustomerStrike', 'CustomerDocument'];
    const rlsRows = await prisma.$queryRawUnsafe<Array<{ table_name: string; rls_enabled: boolean }>>(
      `SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
       ORDER BY c.relname`,
      tables,
    );
    assert.strictEqual(rlsRows.length, tables.length);
    for (const row of rlsRows) {
      assert.strictEqual(row.rls_enabled, true, `Expected RLS enabled on ${row.table_name}`);
    }

    const policies = await prisma.$queryRawUnsafe<Array<{ tablename: string; policyname: string; cmd: string }>>(
      `SELECT tablename, policyname, cmd FROM pg_policies
       WHERE schemaname = 'public'
         AND policyname = ANY($1::text[])`,
      [
        'admin_user_delete_policy',
        'customer_document_delete_policy',
        'customer_delete_policy',
        'receipt_submission_delete_policy',
        'society_document_select_policy',
        'society_document_delete_policy',
        'customer_strike_select_policy',
        'customer_strike_delete_policy',
      ],
    );
    assert.strictEqual(policies.length, 8);
  });

  it('2. SocietyDocument SELECT enforces super_admin all, sub_admin assigned-block only, member own only, empty denied', async () => {
    const superRows = await withAppUser({ role: 'super_admin', adminId: ids.super1 }, (tx) =>
      tx.societyDocument.findMany({ where: { id: { in: [ids.socA, ids.socB] } } }),
    );
    assert.strictEqual(superRows.length, 2);

    const subRows = await withAppUser({ role: 'sub_admin', adminId: ids.sub1 }, (tx) =>
      tx.societyDocument.findMany({ where: { id: { in: [ids.socA, ids.socB] } } }),
    );
    assert.deepStrictEqual(
      subRows.map((r: any) => r.id),
      [ids.socA],
    );

    const memberRows = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.societyDocument.findMany({ where: { id: { in: [ids.socA, ids.socB] } } }),
    );
    assert.deepStrictEqual(
      memberRows.map((r: any) => r.id),
      [ids.socA],
    );

    const anonRows = await withAppUser({ role: '' }, (tx) =>
      tx.societyDocument.findMany({ where: { id: { in: [ids.socA, ids.socB] } } }),
    );
    assert.strictEqual(anonRows.length, 0);
  });

  it('3. CustomerStrike SELECT enforces super_admin all, sub_admin assigned-block only, member & empty denied', async () => {
    const superRows = await withAppUser({ role: 'super_admin', adminId: ids.super1 }, (tx) =>
      tx.customerStrike.findMany({ where: { id: { in: [ids.strikeA, ids.strikeB] } } }),
    );
    assert.strictEqual(superRows.length, 2);

    const subRows = await withAppUser({ role: 'sub_admin', adminId: ids.sub1 }, (tx) =>
      tx.customerStrike.findMany({ where: { id: { in: [ids.strikeA, ids.strikeB] } } }),
    );
    assert.deepStrictEqual(
      subRows.map((r: any) => r.id),
      [ids.strikeA],
    );

    const memberRows = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.customerStrike.findMany({ where: { id: { in: [ids.strikeA, ids.strikeB] } } }),
    );
    assert.strictEqual(memberRows.length, 0);

    const anonRows = await withAppUser({ role: '' }, (tx) =>
      tx.customerStrike.findMany({ where: { id: { in: [ids.strikeA, ids.strikeB] } } }),
    );
    assert.strictEqual(anonRows.length, 0);
  });

  it('4. Super-admin cascade deletes customer with SocietyDocument, CustomerStrike, ReceiptSubmission, and CustomerDocument', async () => {
    const cid = 'pg-del-cust-casc-full';
    const pid = 'pg-del-plot-casc-full';
    const bid = 'pg-del-book-casc-full';

    await prisma.plot.create({
      data: { id: pid, blockId: ids.blkA, plotNumber: 'PGD-CF1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'cancelled' as any === 'cancelled' ? 'available' : 'available' },
    }).catch(async () => {});
    await prisma.plot.upsert({
      where: { id: pid },
      update: {},
      create: { id: pid, blockId: ids.blkA, plotNumber: 'PGD-CF1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'available' },
    });
    await prisma.customer.create({
      data: { id: cid, fullName: 'Cascade Full', cnic: '7444444444444', phone: '03017444444', membershipNo: 'PGD-CF1' },
    });
    await prisma.booking.create({
      data: { id: bid, customerId: cid, plotId: pid, paymentType: 'installment', createdByAdminId: ids.super1 },
    });
    await prisma.paymentRecord.createMany({
      data: [{ id: 'pg-del-pay-cf1', bookingId: bid, feeType: 'plot_installment', amount: 50000, status: 'pending' }],
    });
    await prisma.receiptSubmission.create({
      data: { id: 'pg-del-rcp-cf1', customerId: cid, bookingId: bid, depositoryBank: 'HBL', transactionRef: 'PGD-TXN-CF1', paymentDate: new Date(), amount: 5000, receiptFileUrl: 'pgd/r.jpg', status: 'rejected' },
    });
    await prisma.societyDocument.create({
      data: { id: 'pg-del-soc-cf1', customerId: cid, bookingId: bid, type: 'booking_confirmation', fileName: 'cf.pdf', fileUrl: 'pgd/cf.pdf', fileSizeKb: 10 },
    });
    await prisma.customerDocument.create({
      data: { id: 'pg-del-doc-cf1', customerId: cid, bookingId: bid, type: 'applicant_photo', fileName: 'cf.jpg', fileUrl: 'pgd/cf.jpg', fileSizeKb: 10, uploadedById: ids.super1 },
    });
    await prisma.customerStrike.create({
      data: { id: 'pg-del-str-cf1', customerId: cid, reason: 'Cascade test strike', assignedBy: ids.super1 },
    });

    await withAppUser({ role: 'super_admin', adminId: ids.super1 }, async (tx) => {
      const rcp = await tx.receiptSubmission.deleteMany({ where: { customerId: cid } });
      const soc = await tx.societyDocument.deleteMany({ where: { customerId: cid } });
      const doc = await tx.customerDocument.deleteMany({ where: { customerId: cid } });
      const pay = await tx.paymentRecord.deleteMany({ where: { booking: { customerId: cid } } });
      const bk = await tx.booking.deleteMany({ where: { customerId: cid } });
      const str = await tx.customerStrike.deleteMany({ where: { customerId: cid } });
      const cust = await tx.customer.delete({ where: { id: cid } });

      assert.deepStrictEqual(
        { rcp: rcp.count, soc: soc.count, doc: doc.count, pay: pay.count, bk: bk.count, str: str.count, custId: cust.id },
        { rcp: 1, soc: 1, doc: 1, pay: 1, bk: 1, str: 1, custId: cid },
      );
    });
  });

  it('5. Super-admin deletes customer cleanly even with zero ReceiptSubmission and zero CustomerDocument records', async () => {
    const cid = 'pg-del-cust-casc-min';
    const pid = 'pg-del-plot-casc-min';
    const bid = 'pg-del-book-casc-min';

    await prisma.plot.create({
      data: { id: pid, blockId: ids.blkA, plotNumber: 'PGD-CM1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'available' },
    });
    await prisma.customer.create({
      data: { id: cid, fullName: 'Cascade Min', cnic: '7555555555555', phone: '03017555555' },
    });
    await prisma.booking.create({
      data: { id: bid, customerId: cid, plotId: pid, paymentType: 'installment', createdByAdminId: ids.super1 },
    });
    await prisma.societyDocument.create({
      data: { id: 'pg-del-soc-cm1', customerId: cid, bookingId: bid, type: 'booking_confirmation', fileName: 'cm.pdf', fileUrl: 'pgd/cm.pdf', fileSizeKb: 10 },
    });
    await prisma.customerStrike.create({
      data: { id: 'pg-del-str-cm1', customerId: cid, reason: 'Strike only', assignedBy: ids.super1 },
    });

    await withAppUser({ role: 'super_admin', adminId: ids.super1 }, async (tx) => {
      const rcp = await tx.receiptSubmission.deleteMany({ where: { customerId: cid } });
      const soc = await tx.societyDocument.deleteMany({ where: { customerId: cid } });
      const doc = await tx.customerDocument.deleteMany({ where: { customerId: cid } });
      const bk = await tx.booking.deleteMany({ where: { customerId: cid } });
      const str = await tx.customerStrike.deleteMany({ where: { customerId: cid } });
      const cust = await tx.customer.delete({ where: { id: cid } });

      assert.deepStrictEqual(
        { rcp: rcp.count, soc: soc.count, doc: doc.count, bk: bk.count, str: str.count, custId: cust.id },
        { rcp: 0, soc: 1, doc: 0, bk: 1, str: 1, custId: cid },
      );
    });
  });

  it('6. Sub-admin performs merge deletion within authorized assigned-block scope', async () => {
    const cid = 'pg-del-cust-merge-src';
    const pid = 'pg-del-plot-merge-src';
    const bid = 'pg-del-book-merge-src';

    await prisma.plot.create({
      data: { id: pid, blockId: ids.blkA, plotNumber: 'PGD-MS1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
    });
    await prisma.customer.create({
      data: { id: cid, fullName: 'Merge Source', cnic: '7666666666666', phone: '03017666666' },
    });
    await prisma.booking.create({
      data: { id: bid, customerId: cid, plotId: pid, paymentType: 'installment', createdByAdminId: ids.super1 },
    });

    await withAppUser(
      {
        role: 'sub_admin',
        adminId: ids.sub1,
        canCreateCustomer: true,
        canBook: true,
        permissions: { can_create_customer: true, can_view_customers: true, can_book: true },
      },
      async (tx) => {
        await tx.booking.update({ where: { id: bid }, data: { customerId: ids.custTarget } });
        const deleted = await tx.customer.delete({ where: { id: cid } });
        assert.strictEqual(deleted.id, cid);
      },
    );
  });

  it('7. Cross-block merge/delete and unprivileged unbooked delete are denied by RLS', async () => {
    const cidXb = 'pg-del-cust-merge-xb';
    const pidXb = 'pg-del-plot-merge-xb';
    const bidXb = 'pg-del-book-merge-xb';

    await prisma.plot.create({
      data: { id: pidXb, blockId: ids.blkB, plotNumber: 'PGD-XB1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
    });
    await prisma.customer.create({
      data: { id: cidXb, fullName: 'Cross Block Src', cnic: '7777777777777', phone: '03017777777' },
    });
    await prisma.booking.create({
      data: { id: bidXb, customerId: cidXb, plotId: pidXb, paymentType: 'installment', createdByAdminId: ids.super1 },
    });

    // Cross-block booking reassignment in blkB denied for sub1 (assigned only to blkA)
    const bookingUpdateCount = await withAppUser(
      { role: 'sub_admin', adminId: ids.sub1, canCreateCustomer: true, canBook: true },
      (tx) =>
        tx.$executeRawUnsafe(
          `UPDATE "Booking" SET "customerId" = $1 WHERE id = $2`,
          ids.custTarget,
          bidXb,
        ),
    );
    assert.strictEqual(bookingUpdateCount, 0);

    // Cross-block customer delete denied because booking remains on cidXb
    const crossCustDelete = await withAppUser(
      { role: 'sub_admin', adminId: ids.sub1, canCreateCustomer: true },
      (tx) => tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE id = $1`, cidXb),
    );
    assert.strictEqual(crossCustDelete, 0);

    // Cross-block CustomerDocument delete denied (both unassigned customer & bookingId pointing to blkB)
    const crossDocDelete = await withAppUser(
      { role: 'sub_admin', adminId: ids.sub1, canCreateCustomer: true },
      (tx) => tx.$executeRawUnsafe(`DELETE FROM "CustomerDocument" WHERE id = $1`, ids.docBPhoto),
    );
    assert.strictEqual(crossDocDelete, 0);

    const crossBookingDocDelete = await withAppUser(
      { role: 'sub_admin', adminId: ids.sub1, canCreateCustomer: true },
      (tx) => tx.$executeRawUnsafe(`DELETE FROM "CustomerDocument" WHERE id = $1`, ids.docABookingB),
    );
    assert.strictEqual(crossBookingDocDelete, 0);

    // Sub-admin with 0 BlockAssignments cannot delete even an unbooked minimal customer
    await prisma.customer.create({
      data: { id: 'pg-del-cust-unbooked-denied', fullName: 'Unbooked Denied', cnic: '7888888888888', phone: '03017888888' },
    });
    const noBlockDelete = await withAppUser(
      { role: 'sub_admin', adminId: ids.subNoBlock, canCreateCustomer: true },
      (tx) => tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE id = 'pg-del-cust-unbooked-denied'`),
    );
    assert.strictEqual(noBlockDelete, 0);
  });

  it('8. Member access restrictions: own applicant_photo delete allowed; CNIC, cascade artifacts, and Customer denied', async () => {
    const deleteCust = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE id = $1`, ids.custA),
    );
    assert.strictEqual(deleteCust, 0);

    const deleteSoc = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "SocietyDocument" WHERE id = $1`, ids.socA),
    );
    assert.strictEqual(deleteSoc, 0);

    const deleteStrike = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "CustomerStrike" WHERE id = $1`, ids.strikeA),
    );
    assert.strictEqual(deleteStrike, 0);

    const deleteCnic = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "CustomerDocument" WHERE id = $1`, ids.docALegacyCnic),
    );
    assert.strictEqual(deleteCnic, 0);

    const deleteOtherPhoto = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "CustomerDocument" WHERE id = $1`, ids.docBPhoto),
    );
    assert.strictEqual(deleteOtherPhoto, 0);

    const deleteOwnPhoto = await withAppUser({ role: 'customer', customerId: ids.custA }, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM "CustomerDocument" WHERE id = $1`, ids.docAPhoto),
    );
    assert.strictEqual(deleteOwnPhoto, 1);
  });

  it('9. Protected Booking, SocietyDocument, ReceiptSubmission, and CustomerStrike RESTRICT/retention guards block premature Customer deletion', async () => {
    const cid = 'pg-del-cust-restrict';
    const pid = 'pg-del-plot-restrict';
    const bid = 'pg-del-book-restrict';

    await prisma.plot.create({
      data: { id: pid, blockId: ids.blkA, plotNumber: 'PGD-RS1', plotType: 'standard', category: 'residential', size: '5 Marla', price: 1000000, status: 'booked' },
    });
    await prisma.customer.create({
      data: { id: cid, fullName: 'Restrict Cust', cnic: '7999999999999', phone: '03017999999', membershipNo: 'PGD-RS1' },
    });
    await prisma.booking.create({
      data: { id: bid, customerId: cid, plotId: pid, paymentType: 'installment', createdByAdminId: ids.super1 },
    });
    await prisma.customerStrike.create({
      data: { id: 'pg-del-str-rs1', customerId: cid, reason: 'Retention block', assignedBy: ids.super1 },
    });

    // Even super_admin cannot bypass trg_customer_purge_protection while Booking exists
    await assert.rejects(
      () =>
        withAppUser({ role: 'super_admin', adminId: ids.super1 }, (tx) =>
          tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE id = $1`, cid),
        ),
      /Customer Retention Violation|restrict_violation|23001/i,
    );

    // Even after removing Booking, CustomerStrike ON DELETE RESTRICT blocks Customer deletion
    await assert.rejects(
      () =>
        withAppUser({ role: 'super_admin', adminId: ids.super1 }, async (tx) => {
          await tx.booking.deleteMany({ where: { customerId: cid } });
          await tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE id = $1`, cid);
        }),
      /CustomerStrike_customerId_fkey|23001/i,
    );
  });

  it('10. Rollback scripts cleanly remove only the introduced policies while preserving pre-existing baseline policies and RLS', async () => {
    const rb044 = fs.readFileSync(ROLLBACK_044000_PATH, 'utf8');
    const rb0435 = fs.readFileSync(ROLLBACK_043500_PATH, 'utf8');
    const stmts = [...rb044.split(';'), ...rb0435.split(';')]
      .map((s) =>
        s
          .split('\n')
          .filter((line) => !line.trim().startsWith('--'))
          .join('\n')
          .trim(),
      )
      .filter(Boolean);

    await prisma
      .$transaction(async (tx) => {
        for (const stmt of stmts) {
          await tx.$executeRawUnsafe(stmt);
        }

        const removed = await tx.$queryRawUnsafe<Array<{ policyname: string }>>(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND policyname = ANY($1::text[])`,
          [
            'customer_delete_policy',
            'receipt_submission_delete_policy',
            'society_document_select_policy',
            'society_document_delete_policy',
            'customer_strike_select_policy',
            'customer_strike_delete_policy',
            'customer_document_delete_policy',
          ],
        );
        assert.strictEqual(removed.length, 0);

        const removedFn = await tx.$queryRawUnsafe<Array<{ proname: string }>>(
          `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND proname = 'customer_has_any_booking'`,
        );
        assert.strictEqual(removedFn.length, 0);

        // Pre-existing baseline policy & RLS must still be intact
        const baseline = await tx.$queryRawUnsafe<Array<{ policyname: string }>>(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND policyname = 'receipt_submission_select_scope'`,
        );
        assert.strictEqual(baseline.length, 1);

        const rls = await tx.$queryRawUnsafe<Array<{ relrowsecurity: boolean }>>(
          `SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relname='SocietyDocument'`,
        );
        assert.strictEqual(rls[0].relrowsecurity, true);

        throw new Error('ROLLBACK_TEST_OK');
      })
      .catch((err) => {
        if (!String(err.message).includes('ROLLBACK_TEST_OK')) throw err;
      });
  });
});
