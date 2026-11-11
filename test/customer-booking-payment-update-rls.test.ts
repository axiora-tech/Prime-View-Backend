import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface SessionCtx {
  role?: string | null;
  adminId?: string | null;
  customerId?: string | null;
  can_create_customer?: boolean;
  can_book?: boolean;
  permissions?: Record<string, boolean>;
}

const norm = (val?: string | null): string | null => {
  if (!val) return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
};

describe('Customer, Booking & PaymentRecord UPDATE RLS Security Tests', () => {
  // Block assignments mapping for test simulation
  const blockAssignments: Record<string, string[]> = {
    'sub-a': ['blk-a'],
    'sub-b': ['blk-b'],
    'sub-unpriv': ['blk-a'],
  };

  const plots: Record<string, { blockId: string }> = {
    'plot-a': { blockId: 'blk-a' },
    'plot-b': { blockId: 'blk-b' },
  };

  const bookings = [
    { id: 'book-a', customerId: 'cust-a', plotId: 'plot-a' },
    { id: 'book-b', customerId: 'cust-b', plotId: 'plot-b' },
  ];

  // ── 1. Customer UPDATE RLS & Trigger Simulation ────────────────────────────
  function evaluateCustomerUpdate(
    session: SessionCtx,
    oldRow: Record<string, any>,
    newRow: Record<string, any>,
  ): { ok: boolean; reason?: string } {
    const role = norm(session.role);
    const adminId = norm(session.adminId);
    const customerId = norm(session.customerId);
    const perms = session.permissions || {};

    let rlsOk = false;
    if (role === 'super_admin') {
      rlsOk = true;
    } else if (role === 'customer' || role === 'member') {
      rlsOk = Boolean(customerId && oldRow.id === customerId && newRow.id === customerId);
    } else if (role === 'sub_admin' && adminId) {
      const hasPerm =
        Boolean(session.can_create_customer) ||
        Boolean(session.can_book) ||
        perms.can_view_customers === true ||
        perms.can_verify_receipts === true;
      const assigned = blockAssignments[adminId] || [];
      const inBlock = (cid: string) =>
        bookings.some((b) => b.customerId === cid && assigned.includes(plots[b.plotId]?.blockId));
      rlsOk = hasPerm && inBlock(oldRow.id) && inBlock(newRow.id);
    }

    if (!rlsOk) {
      return { ok: false, reason: 'RLS_DENIED' };
    }

    // Trigger: guard_customer_protected_fields()
    if (role === 'super_admin') {
      if (newRow.id !== oldRow.id) return { ok: false, reason: 'TRIGGER_IMMUTABLE_ID' };
      return { ok: true };
    }

    if (role === 'sub_admin') {
      if (newRow.id !== oldRow.id || newRow.createdDate !== oldRow.createdDate) {
        return { ok: false, reason: 'TRIGGER_IMMUTABLE_METADATA' };
      }
      if (newRow.accountStatus !== oldRow.accountStatus && perms.can_view_customers !== true) {
        return { ok: false, reason: 'TRIGGER_ACCOUNT_STATUS_DENIED' };
      }
      if (
        newRow.strikeCount !== oldRow.strikeCount &&
        perms.can_view_customers !== true &&
        perms.can_verify_receipts !== true
      ) {
        return { ok: false, reason: 'TRIGGER_STRIKE_DENIED' };
      }
      const credOrRegChanged =
        newRow.membershipNo !== oldRow.membershipNo ||
        newRow.registrationStatus !== oldRow.registrationStatus ||
        newRow.passwordHash !== oldRow.passwordHash ||
        newRow.credentialsPending !== oldRow.credentialsPending ||
        newRow.failedLoginAttempts !== oldRow.failedLoginAttempts ||
        newRow.lockedUntil !== oldRow.lockedUntil;
      if (credOrRegChanged && (!session.can_create_customer || perms.can_view_customers !== true)) {
        return { ok: false, reason: 'TRIGGER_REG_OR_CRED_DENIED' };
      }
      if (
        newRow.termsAccepted !== oldRow.termsAccepted ||
        newRow.termsAcceptedAt !== oldRow.termsAcceptedAt ||
        newRow.lastLogin !== oldRow.lastLogin
      ) {
        return { ok: false, reason: 'TRIGGER_TERMS_OR_LOGIN_DENIED' };
      }
      return { ok: true };
    }

    if (role === 'customer' || role === 'member') {
      const immutableForCustomer = [
        'id',
        'membershipNo',
        'registrationStatus',
        'fullName',
        'cnic',
        'accountStatus',
        'strikeCount',
        'failedLoginAttempts',
        'lockedUntil',
        'createdDate',
        'lastLogin',
      ];
      for (const col of immutableForCustomer) {
        if (newRow[col] !== oldRow[col]) {
          return { ok: false, reason: `TRIGGER_CUSTOMER_PROTECTED_${col}` };
        }
      }
      if (oldRow.termsAccepted === true && newRow.termsAccepted !== true) {
        return { ok: false, reason: 'TRIGGER_CANNOT_REVOKE_TERMS' };
      }
      if (oldRow.credentialsPending === false && newRow.credentialsPending === true) {
        return { ok: false, reason: 'TRIGGER_CANNOT_REVERT_CREDENTIALS_PENDING' };
      }
      return { ok: true };
    }

    return { ok: false, reason: 'TRIGGER_UNAUTHORIZED_ROLE' };
  }

  // ── 2. Booking UPDATE RLS & Trigger Simulation ─────────────────────────────
  function evaluateBookingUpdate(
    session: SessionCtx,
    oldRow: Record<string, any>,
    newRow: Record<string, any>,
  ): { ok: boolean; reason?: string } {
    const role = norm(session.role);
    const adminId = norm(session.adminId);
    const perms = session.permissions || {};

    let rlsOk = false;
    if (role === 'super_admin') {
      rlsOk = true;
    } else if (role === 'sub_admin' && adminId) {
      const hasPerm =
        Boolean(session.can_book) ||
        Boolean(session.can_create_customer);
      const assigned = blockAssignments[adminId] || [];
      rlsOk =
        hasPerm &&
        assigned.includes(plots[oldRow.plotId]?.blockId) &&
        assigned.includes(plots[newRow.plotId]?.blockId);
    }

    if (!rlsOk) return { ok: false, reason: 'RLS_DENIED' };

    if (role === 'super_admin') {
      if (newRow.id !== oldRow.id) return { ok: false, reason: 'TRIGGER_IMMUTABLE_ID' };
      return { ok: true };
    }

    if (role === 'sub_admin') {
      if (
        newRow.id !== oldRow.id ||
        newRow.plotId !== oldRow.plotId ||
        newRow.bookingDate !== oldRow.bookingDate ||
        newRow.createdByAdminId !== oldRow.createdByAdminId
      ) {
        return { ok: false, reason: 'TRIGGER_IMMUTABLE_BOOKING_FIELD' };
      }
      if (
        newRow.customerId !== oldRow.customerId &&
        (!session.can_create_customer || perms.can_view_customers !== true)
      ) {
        return { ok: false, reason: 'TRIGGER_CUSTOMER_REASSIGN_DENIED' };
      }
      return { ok: true };
    }

    return { ok: false, reason: 'TRIGGER_UNAUTHORIZED_ROLE' };
  }

  // ── 3. PaymentRecord UPDATE RLS & Trigger Simulation ───────────────────────
  function evaluatePaymentRecordUpdate(
    session: SessionCtx,
    oldRow: Record<string, any>,
    newRow: Record<string, any>,
  ): { ok: boolean; reason?: string } {
    const role = norm(session.role);
    const adminId = norm(session.adminId);
    const perms = session.permissions || {};

    let rlsOk = false;
    if (role === 'super_admin') {
      rlsOk = true;
    } else if (role === 'sub_admin' && adminId && perms.can_verify_receipts === true) {
      const assigned = blockAssignments[adminId] || [];
      const bookingBlock = (bookingId: string) => {
        const b = bookings.find((x) => x.id === bookingId);
        return b ? plots[b.plotId]?.blockId : undefined;
      };
      rlsOk =
        assigned.includes(bookingBlock(oldRow.bookingId) || '') &&
        assigned.includes(bookingBlock(newRow.bookingId) || '');
    }

    if (!rlsOk) return { ok: false, reason: 'RLS_DENIED' };

    if (role === 'super_admin') {
      if (newRow.id !== oldRow.id) return { ok: false, reason: 'TRIGGER_IMMUTABLE_ID' };
      return { ok: true };
    }

    if (role === 'sub_admin') {
      if (perms.can_verify_receipts !== true) {
        return { ok: false, reason: 'TRIGGER_VERIFY_PERM_REQUIRED' };
      }
      if (
        newRow.id !== oldRow.id ||
        newRow.bookingId !== oldRow.bookingId ||
        newRow.feeType !== oldRow.feeType ||
        newRow.installmentNumber !== oldRow.installmentNumber ||
        newRow.amount !== oldRow.amount ||
        newRow.dueDate !== oldRow.dueDate
      ) {
        return { ok: false, reason: 'TRIGGER_OBLIGATION_TERMS_IMMUTABLE' };
      }
      return { ok: true };
    }

    return { ok: false, reason: 'TRIGGER_UNAUTHORIZED_ROLE' };
  }

  it('Migration and rollback SQL files exist with required security constructs', () => {
    const migrationsRoot = path.resolve(__dirname, '..', 'prisma', 'migrations');
    const checks: Array<{ dir: string; migMustContain: string[]; rbMustContain: string[] }> = [
      {
        dir: '20261111060000_customer_update_rls_security',
        migMustContain: [
          'customer_update_super_admin_policy',
          'customer_update_self_policy',
          'customer_update_sub_admin_policy',
          'trg_guard_customer_protected_fields',
        ],
        rbMustContain: [
          'DROP TRIGGER IF EXISTS trg_guard_customer_protected_fields',
          'customer_update_scope',
        ],
      },
      {
        dir: '20261111061000_booking_update_rls_security',
        migMustContain: [
          'booking_update_super_admin_policy',
          'booking_update_sub_admin_policy',
          'trg_guard_booking_protected_fields',
        ],
        rbMustContain: [
          'DROP TRIGGER IF EXISTS trg_guard_booking_protected_fields',
          'booking_update_scope',
        ],
      },
      {
        dir: '20261111062000_payment_record_update_rls_security',
        migMustContain: [
          'payment_record_select_policy',
          'payment_record_insert_policy',
          'payment_record_update_super_admin_policy',
          'payment_record_update_sub_admin_policy',
          'payment_record_delete_policy',
          'trg_guard_payment_record_role',
        ],
        rbMustContain: [
          'DROP TRIGGER IF EXISTS trg_guard_payment_record_role',
          'payment_record_scope',
        ],
      },
    ];

    for (const c of checks) {
      const migSql = fs.readFileSync(path.join(migrationsRoot, c.dir, 'migration.sql'), 'utf8');
      const rbSql = fs.readFileSync(path.join(migrationsRoot, c.dir, 'rollback.sql'), 'utf8');
      for (const token of c.migMustContain) {
        assert.ok(migSql.includes(token), `Missing ${token} in ${c.dir}/migration.sql`);
      }
      for (const token of c.rbMustContain) {
        assert.ok(rbSql.includes(token), `Missing ${token} in ${c.dir}/rollback.sql`);
      }
    }
  });

  it('Customer: allows own safe contact/terms/password updates and blocks cross-customer & protected field tampering', () => {
    const baseCust = {
      id: 'cust-a',
      membershipNo: 'PV-M-1001',
      registrationStatus: 'complete',
      fullName: 'Alice Member',
      cnic: '3740511111111',
      phone: '03001111111',
      email: 'alice@test.local',
      mailingAddress: 'Old Address',
      accountStatus: 'active',
      strikeCount: 0,
      failedLoginAttempts: 0,
      lockedUntil: null,
      createdDate: '2026-01-01T00:00:00Z',
      lastLogin: null,
      termsAccepted: false,
      termsAcceptedAt: null,
      credentialsPending: true,
      passwordHash: 'hash1',
    };

    const safeUpdate = evaluateCustomerUpdate(
      { role: 'customer', customerId: 'cust-a' },
      baseCust,
      { ...baseCust, phone: '03009998887', mailingAddress: 'New Address', termsAccepted: true },
    );
    assert.equal(safeUpdate.ok, true);

    const otherCustomer = evaluateCustomerUpdate(
      { role: 'customer', customerId: 'cust-b' },
      baseCust,
      { ...baseCust, phone: '03009998887' },
    );
    assert.equal(otherCustomer.ok, false);

    for (const patch of [
      { membershipNo: 'PV-M-9999' },
      { registrationStatus: 'minimal' },
      { fullName: 'Hacked' },
      { cnic: '3740599999999' },
      { accountStatus: 'suspended' },
      { strikeCount: 5 },
      { failedLoginAttempts: 3 },
      { createdDate: '2020-01-01T00:00:00Z' },
    ]) {
      const blocked = evaluateCustomerUpdate(
        { role: 'customer', customerId: 'cust-a' },
        baseCust,
        { ...baseCust, ...patch },
      );
      assert.equal(blocked.ok, false, `Expected ${Object.keys(patch)[0]} update to be blocked`);
    }
  });

  it('Customer: enforces block scoping, sub-admin permissions, super_admin authority, and empty/missing role denial', () => {
    const baseCust = {
      id: 'cust-a',
      membershipNo: 'PV-M-1001',
      registrationStatus: 'complete',
      fullName: 'Alice Member',
      cnic: '3740511111111',
      accountStatus: 'active',
      strikeCount: 0,
      failedLoginAttempts: 0,
      lockedUntil: null,
      createdDate: '2026-01-01T00:00:00Z',
      lastLogin: null,
      termsAccepted: true,
      termsAcceptedAt: '2026-01-02T00:00:00Z',
      credentialsPending: false,
      passwordHash: 'hash1',
    };

    assert.equal(
      evaluateCustomerUpdate(
        { role: 'sub_admin', adminId: 'sub-a', can_create_customer: true, permissions: { can_view_customers: true, can_verify_receipts: true } },
        baseCust,
        { ...baseCust, strikeCount: 1, accountStatus: 'suspended' },
      ).ok,
      true,
    );

    // Out-of-block sub-admin denied
    assert.equal(
      evaluateCustomerUpdate(
        { role: 'sub_admin', adminId: 'sub-b', can_create_customer: true, permissions: { can_view_customers: true } },
        baseCust,
        { ...baseCust, strikeCount: 1 },
      ).ok,
      false,
    );

    // Content-only sub-admin denied
    assert.equal(
      evaluateCustomerUpdate(
        { role: 'sub_admin', adminId: 'sub-unpriv', permissions: { can_edit_content: true } },
        baseCust,
        { ...baseCust, accountStatus: 'suspended' },
      ).ok,
      false,
    );

    // Empty / missing roles denied
    assert.equal(evaluateCustomerUpdate({ role: '' }, baseCust, { ...baseCust, phone: '1' }).ok, false);
    assert.equal(evaluateCustomerUpdate({}, baseCust, { ...baseCust, phone: '1' }).ok, false);

    // Super admin allowed
    assert.equal(
      evaluateCustomerUpdate({ role: 'super_admin', adminId: 'sa-1' }, baseCust, { ...baseCust, cnic: '3740500000000' }).ok,
      true,
    );
  });

  it('Booking: denies all customer updates, enforces block-scoped sub-admin permissions & plotId immutability', () => {
    const baseBooking = {
      id: 'book-a',
      customerId: 'cust-a',
      plotId: 'plot-a',
      paymentType: 'installment',
      status: 'active',
      registrationStatus: 'complete',
      bookingDate: '2026-01-01T00:00:00Z',
      createdByAdminId: 'sa-1',
    };

    // Customer / member completely denied
    assert.equal(
      evaluateBookingUpdate({ role: 'customer', customerId: 'cust-a' }, baseBooking, { ...baseBooking, status: 'completed' }).ok,
      false,
    );
    assert.equal(
      evaluateBookingUpdate({ role: 'member', customerId: 'cust-a' }, baseBooking, { ...baseBooking, paymentType: 'one_time' }).ok,
      false,
    );

    // Sub-admin with can_book in Block A allowed to update plan/status
    assert.equal(
      evaluateBookingUpdate(
        { role: 'sub_admin', adminId: 'sub-a', can_book: true, permissions: { can_book: true } },
        baseBooking,
        { ...baseBooking, status: 'completed' },
      ).ok,
      true,
    );

    // Sub-admin with can_create_customer in Block A allowed to set payment plan
    assert.equal(
      evaluateBookingUpdate(
        { role: 'sub_admin', adminId: 'sub-a', can_create_customer: true, permissions: { can_create_customer: true } },
        baseBooking,
        { ...baseBooking, status: 'completed' },
      ).ok,
      true,
    );

    // Sub-admin denied cross-block move or out-of-block access or unprivileged update
    assert.equal(
      evaluateBookingUpdate(
        { role: 'sub_admin', adminId: 'sub-a', can_book: true, permissions: { can_book: true } },
        baseBooking,
        { ...baseBooking, plotId: 'plot-b' },
      ).ok,
      false,
    );
    assert.equal(
      evaluateBookingUpdate(
        { role: 'sub_admin', adminId: 'sub-b', can_book: true, permissions: { can_book: true } },
        baseBooking,
        { ...baseBooking, status: 'completed' },
      ).ok,
      false,
    );
    assert.equal(
      evaluateBookingUpdate(
        { role: 'sub_admin', adminId: 'sub-unpriv', permissions: { can_edit_content: true } },
        baseBooking,
        { ...baseBooking, status: 'completed' },
      ).ok,
      false,
    );

    // Super admin allowed
    assert.equal(
      evaluateBookingUpdate({ role: 'super_admin', adminId: 'sa-1' }, baseBooking, { ...baseBooking, status: 'completed' }).ok,
      true,
    );
  });

  it('PaymentRecord: denies customer UPDATE, requires can_verify_receipts + block scoping for sub_admin', () => {
    const basePr = {
      id: 'pay-a-unpaid',
      bookingId: 'book-a',
      feeType: 'plot_installment',
      installmentNumber: 1,
      dueDate: '2026-12-01',
      amount: 100000,
      paidAmount: 0,
      status: 'pending',
    };

    // Customer completely denied updating own PaymentRecord
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'customer', customerId: 'cust-a' },
        basePr,
        { ...basePr, status: 'paid', paidAmount: 100000 },
      ).ok,
      false,
    );

    // Sub-admin without can_verify_receipts denied
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'sub_admin', adminId: 'sub-a', can_book: true, permissions: { can_book: true } },
        basePr,
        { ...basePr, status: 'paid', paidAmount: 100000 },
      ).ok,
      false,
    );

    // Assigned sub-admin with can_verify_receipts allowed to mark paid
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'sub_admin', adminId: 'sub-a', permissions: { can_verify_receipts: true } },
        basePr,
        { ...basePr, status: 'paid', paidAmount: 100000 },
      ).ok,
      true,
    );

    // Assigned sub-admin with can_verify_receipts blocked from modifying obligation amount or bookingId
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'sub_admin', adminId: 'sub-a', permissions: { can_verify_receipts: true } },
        basePr,
        { ...basePr, amount: 1 },
      ).ok,
      false,
    );
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'sub_admin', adminId: 'sub-a', permissions: { can_verify_receipts: true } },
        basePr,
        { ...basePr, bookingId: 'book-b' },
      ).ok,
      false,
    );

    // Out-of-block sub-admin denied
    assert.equal(
      evaluatePaymentRecordUpdate(
        { role: 'sub_admin', adminId: 'sub-b', permissions: { can_verify_receipts: true } },
        basePr,
        { ...basePr, status: 'paid', paidAmount: 100000 },
      ).ok,
      false,
    );

    // Empty / missing role denied
    assert.equal(
      evaluatePaymentRecordUpdate({ role: '' }, basePr, { ...basePr, status: 'paid', paidAmount: 100000 }).ok,
      false,
    );
    assert.equal(
      evaluatePaymentRecordUpdate({}, basePr, { ...basePr, status: 'paid', paidAmount: 100000 }).ok,
      false,
    );

    // Super admin allowed
    assert.equal(
      evaluatePaymentRecordUpdate({ role: 'super_admin', adminId: 'sa-1' }, basePr, { ...basePr, amount: 120000 }).ok,
      true,
    );
  });

  it('CustomersService.updateProfile: allows member unchanged CNIC submission, blocks member CNIC change, allows super_admin CNIC change', async () => {
    const { CustomersService } = require('../src/customers/customers.service');

    let customerState: Record<string, any> = {
      id: 'cust-a',
      fullName: 'Alice Member',
      cnic: '3740511111111',
      phone: '03001111111',
      email: 'alice@test.local',
      mailingAddress: 'Old Address',
      city: 'Islamabad',
      fatherOrHusbandName: null,
      nokName: null,
      nokCnic: null,
    };
    let lastUpdateData: Record<string, any> | null = null;

    const mockPrisma = {
      withScopedSession: async (_session: any, cb: (tx: any) => Promise<any>) => {
        const tx = {
          customer: {
            findUnique: async ({ where }: any) => (where.id === customerState.id ? { ...customerState } : null),
            findFirst: async () => null,
            update: async ({ data }: any) => {
              lastUpdateData = data;
              customerState = { ...customerState, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) };
              return { ...customerState };
            },
          },
          customerDocument: {
            findFirst: async () => null,
            create: async () => ({}),
            update: async () => ({}),
            deleteMany: async () => ({ count: 0 }),
          },
          auditEntry: {
            create: async () => ({}),
          },
        };
        return cb(tx);
      },
    };
    const mockRealtime = { broadcast: async () => {} };
    const service = new CustomersService(mockPrisma as any, mockRealtime as any);

    // 1. Member submits phone update + unchanged formatted CNIC (matches frontend profile form)
    const okRes = await service.updateProfile(
      'cust-a',
      { phone: '03009998887', cnic: '37405-1111111-1' },
      { role: 'customer', customerId: 'cust-a', fullName: 'Alice Member' },
    );
    assert.equal(okRes.ok, true);
    assert.equal(customerState.phone, '03009998887');
    assert.equal((lastUpdateData as any)?.cnic, undefined);

    // 2. Member tries to change CNIC to a different value -> ForbiddenException (403)
    await assert.rejects(
      async () => {
        await service.updateProfile(
          'cust-a',
          { cnic: '37405-9999999-9' },
          { role: 'customer', customerId: 'cust-a', fullName: 'Alice Member' },
        );
      },
      (err: any) => err.status === 403 && err.response?.error === 'FORBIDDEN',
    );

    // 3. Super admin modifies CNIC -> succeeds and writes normalized CNIC
    const adminRes = await service.updateProfile(
      'cust-a',
      { cnic: '37405-9999999-9' },
      { role: 'super_admin', adminId: 'sa-1', fullName: 'Super Admin' },
    );
    assert.equal(adminRes.ok, true);
    assert.equal(customerState.cnic, '3740599999999');
  });
});
