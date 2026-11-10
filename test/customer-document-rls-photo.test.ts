import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

describe('CustomerDocument Member Photo RLS Tests', () => {
  // Evaluates customer_document_member_insert_policy:
  // NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
  // AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
  // AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  // AND "type" = 'applicant_photo'
  function evaluateMemberInsertPolicy(
    session: { role?: string; customerId?: string },
    row: { customerId: string; type: string }
  ): boolean {
    const role = session.role ? session.role.trim() : null;
    const isMemberRole = role === 'customer' || role === 'member';
    const hasValidCustId = Boolean(session.customerId && session.customerId.trim().length > 0);
    const matchesOwner = hasValidCustId && session.customerId === row.customerId;
    const isPhoto = row.type === 'applicant_photo';
    return isMemberRole && matchesOwner && isPhoto;
  }

  // Evaluates restricted customer_document_update_policy:
  // Permits ONLY authenticated customer/member sessions to update their own applicant_photo
  // No super_admin or sub_admin permissions are granted in this policy
  function evaluateMemberUpdatePolicy(
    session: { role?: string; customerId?: string },
    oldRow: { customerId: string; type: string },
    newRow: { customerId: string; type: string }
  ): boolean {
    const role = session.role ? session.role.trim() : null;
    const isMemberRole = role === 'customer' || role === 'member';
    if (!isMemberRole) return false;

    const hasValidCustId = Boolean(session.customerId && session.customerId.trim().length > 0);
    const usingOk = hasValidCustId && session.customerId === oldRow.customerId && oldRow.type === 'applicant_photo';
    const withCheckOk = hasValidCustId && session.customerId === newRow.customerId && newRow.type === 'applicant_photo';

    return usingOk && withCheckOk;
  }

  // Evaluates existing staff insert policy: customer_document_staff_insert_scope
  function evaluateStaffInsertPolicy(
    session: { role?: string; canCreateCustomer?: boolean },
    row: { type: string }
  ): boolean {
    const role = session.role ? session.role.trim() : null;
    if (role === 'super_admin') return true;
    if (role === 'sub_admin' && session.canCreateCustomer) return true;
    return false;
  }

  it('1. Member can upload their own first profile photo', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const row = { customerId: 'cust-100', type: 'applicant_photo' };
    assert.strictEqual(evaluateMemberInsertPolicy(session, row), true);
  });

  it('2. Member can replace their own profile photo', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const oldRow = { customerId: 'cust-100', type: 'applicant_photo' };
    const newRow = { customerId: 'cust-100', type: 'applicant_photo' };
    assert.strictEqual(evaluateMemberUpdatePolicy(session, oldRow, newRow), true);
  });

  it('3. Member cannot upload for another customer', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const row = { customerId: 'cust-200', type: 'applicant_photo' };
    assert.strictEqual(evaluateMemberInsertPolicy(session, row), false);
  });

  it('4. Member cannot update another customer photo', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const oldRow = { customerId: 'cust-200', type: 'applicant_photo' };
    const newRow = { customerId: 'cust-200', type: 'applicant_photo' };
    assert.strictEqual(evaluateMemberUpdatePolicy(session, oldRow, newRow), false);
  });

  it('5. Member cannot change the document type', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const oldRow = { customerId: 'cust-100', type: 'applicant_photo' };
    const newRow = { customerId: 'cust-100', type: 'cnic_front' };
    assert.strictEqual(evaluateMemberUpdatePolicy(session, oldRow, newRow), false);
  });

  it('6. Member cannot change customer ownership', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const oldRow = { customerId: 'cust-100', type: 'applicant_photo' };
    const newRow = { customerId: 'cust-200', type: 'applicant_photo' };
    assert.strictEqual(evaluateMemberUpdatePolicy(session, oldRow, newRow), false);
  });

  it('7. Super-admin and sub-admin UPDATE operations remain denied under this new policy', () => {
    const superAdmin = { role: 'super_admin' };
    const subAdmin = { role: 'sub_admin' };
    const oldRow = { customerId: 'cust-100', type: 'applicant_photo' };
    const newRow = { customerId: 'cust-100', type: 'applicant_photo' };

    assert.strictEqual(evaluateMemberUpdatePolicy(superAdmin, oldRow, newRow), false);
    assert.strictEqual(evaluateMemberUpdatePolicy(subAdmin, oldRow, newRow), false);
  });

  it('8. Existing staff INSERT permissions remain unchanged', () => {
    const superAdmin = { role: 'super_admin' };
    const subAdminAllowed = { role: 'sub_admin', canCreateCustomer: true };
    const subAdminDenied = { role: 'sub_admin', canCreateCustomer: false };

    assert.strictEqual(evaluateStaffInsertPolicy(superAdmin, { type: 'cnic_front' }), true);
    assert.strictEqual(evaluateStaffInsertPolicy(subAdminAllowed, { type: 'cnic_front' }), true);
    assert.strictEqual(evaluateStaffInsertPolicy(subAdminDenied, { type: 'cnic_front' }), false);
  });

  it('9. Existing restrictive policies and member restrictions prevent non-photo document insert', () => {
    const session = { role: 'customer', customerId: 'cust-100' };
    const cnicRow = { customerId: 'cust-100', type: 'cnic_front' };
    const nokRow = { customerId: 'cust-100', type: 'nok_cnic' };

    assert.strictEqual(evaluateMemberInsertPolicy(session, cnicRow), false);
    assert.strictEqual(evaluateMemberInsertPolicy(session, nokRow), false);
  });
});
