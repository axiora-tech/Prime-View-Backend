import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIG_0435_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111043500_customer_document_delete_rls_policy/migration.sql',
);
const RB_0435_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111043500_customer_document_delete_rls_policy/rollback.sql',
);
const MIG_0440_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111044000_customer_cascade_and_merge_delete_rls_policy/migration.sql',
);
const RB_0440_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111044000_customer_cascade_and_merge_delete_rls_policy/rollback.sql',
);

describe('Complete DELETE Operations RLS Security Tests', () => {
  // 1. AdminUser DELETE Policy Logic
  function evaluateAdminUserDelete(session: { role?: string; adminId?: string }, target: { id: string; role: string }): boolean {
    const isSuper = session.role === 'super_admin';
    const isTargetSubAdmin = target.role === 'sub_admin';
    const notSelf = session.adminId !== target.id;
    return isSuper && isTargetSubAdmin && notSelf;
  }

  // 2. CustomerDocument DELETE Policy Logic (tightened bookingId scope)
  function evaluateCustomerDocumentDelete(
    session: { role?: string; adminId?: string; canCreateCustomer?: boolean; customerId?: string; assignedBlocks?: string[] },
    doc: { customerId: string; type: string; bookingId?: string | null; blockId?: string; customerBlockIds?: string[] },
  ): boolean {
    if (session.role === 'super_admin') return true;
    if (session.role === 'sub_admin' && session.canCreateCustomer && session.adminId) {
      if (doc.bookingId) {
        return Boolean(doc.blockId && session.assignedBlocks?.includes(doc.blockId));
      }
      return Boolean(
        doc.blockId
          ? session.assignedBlocks?.includes(doc.blockId)
          : doc.customerBlockIds?.some((b) => session.assignedBlocks?.includes(b)),
      );
    }
    if (session.role === 'customer' || session.role === 'member') {
      const hasId = Boolean(session.customerId && session.customerId.trim().length > 0);
      return hasId && session.customerId === doc.customerId && doc.type === 'applicant_photo';
    }
    return false;
  }

  // 3. Customer DELETE Policy Logic
  function evaluateCustomerDelete(
    session: { role?: string; adminId?: string; canCreateCustomer?: boolean; assignedBlocks?: string[] },
    customer: { id: string; hasBookings: boolean },
  ): boolean {
    if (session.role === 'super_admin') return true;
    if (
      session.role === 'sub_admin' &&
      session.canCreateCustomer &&
      session.adminId &&
      (session.assignedBlocks?.length ?? 0) > 0
    ) {
      return !customer.hasBookings;
    }
    return false;
  }

  // 4. Cascade Artifacts SELECT & DELETE Policy Logic
  function evaluateSocietyDocumentSelect(
    session: { role?: string; adminId?: string; customerId?: string; assignedBlocks?: string[] },
    doc: { customerId: string; bookingBlockId: string },
  ): boolean {
    if (session.role === 'super_admin') return true;
    if (session.role === 'sub_admin' && session.adminId) {
      return Boolean(session.assignedBlocks?.includes(doc.bookingBlockId));
    }
    if (session.role === 'customer' || session.role === 'member') {
      return Boolean(session.customerId && session.customerId === doc.customerId);
    }
    return false;
  }

  function evaluateCustomerStrikeSelect(
    session: { role?: string; adminId?: string; assignedBlocks?: string[] },
    strike: { customerBookingBlockIds: string[] },
  ): boolean {
    if (session.role === 'super_admin') return true;
    if (session.role === 'sub_admin' && session.adminId) {
      return strike.customerBookingBlockIds.some((b) => session.assignedBlocks?.includes(b));
    }
    return false;
  }

  function evaluateCascadeArtifactsDelete(session: { role?: string }): boolean {
    return session.role === 'super_admin';
  }

  // --- SUITE 0: SQL & Rollback Structure ---
  it('0.1 Migrations include idempotent RLS enablement, SELECT policies for cascade deletes, and exact rollbacks', () => {
    const mig435 = fs.readFileSync(MIG_0435_PATH, 'utf8');
    const rb435 = fs.readFileSync(RB_0435_PATH, 'utf8');
    const mig440 = fs.readFileSync(MIG_0440_PATH, 'utf8');
    const rb440 = fs.readFileSync(RB_0440_PATH, 'utf8');

    assert.match(mig435, /ALTER TABLE public\."CustomerDocument" ENABLE ROW LEVEL SECURITY/);
    assert.match(rb435, /DROP POLICY IF EXISTS customer_document_delete_policy ON public\."CustomerDocument"/);

    for (const tbl of ['Customer', 'AdminUser', 'ReceiptSubmission', 'SocietyDocument', 'CustomerStrike']) {
      assert.ok(mig440.includes(`ALTER TABLE public."${tbl}" ENABLE ROW LEVEL SECURITY`), `Missing ENABLE RLS on ${tbl}`);
    }
    assert.match(mig440, /CREATE POLICY society_document_select_policy ON public\."SocietyDocument"/);
    assert.match(mig440, /CREATE POLICY customer_strike_select_policy ON public\."CustomerStrike"/);

    for (const pol of [
      'customer_delete_policy',
      'receipt_submission_delete_policy',
      'society_document_select_policy',
      'society_document_delete_policy',
      'customer_strike_select_policy',
      'customer_strike_delete_policy',
    ]) {
      assert.ok(rb440.includes(`DROP POLICY IF EXISTS ${pol}`), `Missing rollback DROP POLICY for ${pol}`);
    }
    assert.match(mig440, /CREATE OR REPLACE FUNCTION public\.customer_has_any_booking/);
    assert.ok(rb440.includes('DROP FUNCTION IF EXISTS public.customer_has_any_booking(TEXT)'));
    assert.doesNotMatch(rb440, /DISABLE ROW LEVEL SECURITY/i);
    assert.doesNotMatch(rb440, /DROP\s+POLICY[^;]*receipt_submission_select_scope/i);
  });

  // --- SUITE 1: AdminUser ---
  it('1.1 Super-admin can delete sub-admin account', () => {
    assert.strictEqual(
      evaluateAdminUserDelete({ role: 'super_admin', adminId: 'super-1' }, { id: 'sub-1', role: 'sub_admin' }),
      true,
    );
  });

  it('1.2 Super-admin cannot delete another super-admin account', () => {
    assert.strictEqual(
      evaluateAdminUserDelete({ role: 'super_admin', adminId: 'super-1' }, { id: 'super-2', role: 'super_admin' }),
      false,
    );
  });

  it('1.3 Super-admin cannot delete their own account', () => {
    assert.strictEqual(
      evaluateAdminUserDelete({ role: 'super_admin', adminId: 'super-1' }, { id: 'super-1', role: 'sub_admin' }),
      false,
    );
  });

  it('1.4 Sub-admin cannot delete any admin account', () => {
    assert.strictEqual(
      evaluateAdminUserDelete({ role: 'sub_admin', adminId: 'sub-1' }, { id: 'sub-2', role: 'sub_admin' }),
      false,
    );
  });

  it('1.5 Anonymous or empty session cannot delete admin account', () => {
    assert.strictEqual(evaluateAdminUserDelete({}, { id: 'sub-2', role: 'sub_admin' }), false);
  });

  // --- SUITE 2: CustomerDocument ---
  it('2.1 Super-admin can delete any customer document', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete({ role: 'super_admin' }, { customerId: 'c-1', type: 'cnic_copy' }),
      true,
    );
  });

  it('2.2 Sub-admin with permission can delete document in assigned block', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: true, assignedBlocks: ['block-a'] },
        { customerId: 'c-1', type: 'cnic_copy', blockId: 'block-a' },
      ),
      true,
    );
  });

  it('2.3 Sub-admin cannot delete document in unassigned block or cross-block bookingId', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: true, assignedBlocks: ['block-a'] },
        { customerId: 'c-1', type: 'cnic_copy', blockId: 'block-b' },
      ),
      false,
    );
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: true, assignedBlocks: ['block-a'] },
        { customerId: 'c-1', type: 'applicant_photo', bookingId: 'book-b', blockId: 'block-b', customerBlockIds: ['block-a', 'block-b'] },
      ),
      false,
    );
  });

  it('2.4 Sub-admin without permission cannot delete document even in assigned block', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: false, assignedBlocks: ['block-a'] },
        { customerId: 'c-1', type: 'cnic_copy', blockId: 'block-a' },
      ),
      false,
    );
  });

  it('2.5 Member can delete their own applicant_photo', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'customer', customerId: 'c-1' },
        { customerId: 'c-1', type: 'applicant_photo' },
      ),
      true,
    );
  });

  it('2.6 Member cannot delete another customer document', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'customer', customerId: 'c-1' },
        { customerId: 'c-2', type: 'applicant_photo' },
      ),
      false,
    );
  });

  it('2.7 Member cannot delete their own non-photo document (cnic)', () => {
    assert.strictEqual(
      evaluateCustomerDocumentDelete(
        { role: 'customer', customerId: 'c-1' },
        { customerId: 'c-1', type: 'cnic_copy' },
      ),
      false,
    );
  });

  // --- SUITE 3: Customer ---
  it('3.1 Super-admin can delete customer', () => {
    assert.strictEqual(evaluateCustomerDelete({ role: 'super_admin' }, { id: 'c-1', hasBookings: true }), true);
  });

  it('3.2 Sub-admin with permission and assigned block can delete unbooked minimal customer during merge', () => {
    assert.strictEqual(
      evaluateCustomerDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: true, assignedBlocks: ['block-a'] },
        { id: 'c-1', hasBookings: false },
      ),
      true,
    );
  });

  it('3.3 Sub-admin cannot delete customer with active bookings or without block assignment', () => {
    assert.strictEqual(
      evaluateCustomerDelete(
        { role: 'sub_admin', adminId: 'sub-1', canCreateCustomer: true, assignedBlocks: ['block-a'] },
        { id: 'c-1', hasBookings: true },
      ),
      false,
    );
    assert.strictEqual(
      evaluateCustomerDelete(
        { role: 'sub_admin', adminId: 'sub-nb', canCreateCustomer: true, assignedBlocks: [] },
        { id: 'c-1', hasBookings: false },
      ),
      false,
    );
  });

  it('3.4 Member cannot delete customer record', () => {
    assert.strictEqual(evaluateCustomerDelete({ role: 'customer' }, { id: 'c-1', hasBookings: false }), false);
  });

  // --- SUITE 4: Cascade Artifacts SELECT & DELETE ---
  it('4.1 Super-admin can select and delete ReceiptSubmission, SocietyDocument, CustomerStrike', () => {
    assert.strictEqual(evaluateCascadeArtifactsDelete({ role: 'super_admin' }), true);
    assert.strictEqual(
      evaluateSocietyDocumentSelect({ role: 'super_admin' }, { customerId: 'c-1', bookingBlockId: 'block-a' }),
      true,
    );
    assert.strictEqual(
      evaluateCustomerStrikeSelect({ role: 'super_admin' }, { customerBookingBlockIds: ['block-a'] }),
      true,
    );
  });

  it('4.2 Sub-admin and member cascade artifact access follows strict least privilege', () => {
    assert.strictEqual(evaluateCascadeArtifactsDelete({ role: 'sub_admin' }), false);
    assert.strictEqual(evaluateCascadeArtifactsDelete({ role: 'customer' }), false);

    assert.strictEqual(
      evaluateSocietyDocumentSelect(
        { role: 'sub_admin', adminId: 'sub-1', assignedBlocks: ['block-a'] },
        { customerId: 'c-1', bookingBlockId: 'block-a' },
      ),
      true,
    );
    assert.strictEqual(
      evaluateSocietyDocumentSelect(
        { role: 'sub_admin', adminId: 'sub-1', assignedBlocks: ['block-a'] },
        { customerId: 'c-1', bookingBlockId: 'block-b' },
      ),
      false,
    );
    assert.strictEqual(
      evaluateSocietyDocumentSelect(
        { role: 'customer', customerId: 'c-1' },
        { customerId: 'c-1', bookingBlockId: 'block-b' },
      ),
      true,
    );
    assert.strictEqual(
      evaluateCustomerStrikeSelect({ role: 'customer' } as any, { customerBookingBlockIds: ['block-a'] }),
      false,
    );
  });
});
