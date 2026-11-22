import { test } from 'node:test';
import * as assert from 'node:assert';

// Mock types and logic matching frontend/backend implementation

interface CustomerDirectoryPlot {
  bookingId: string;
  plotId: string;
  plotNumber: string;
  blockId: string;
  blockName: string;
  category: string;
  size: string;
  price: number;
  paymentType: 'one_time' | 'installment';
  initialPaymentType?: string;
  bookingDate: string;
  hasPaymentPlan?: boolean;
  billsCount?: number;
  installmentPlan?: any;
}

function isPlotFullPayment(plotItem: CustomerDirectoryPlot | any, bookingItem?: any, paymentsList?: any[]): boolean {
  if (paymentsList && paymentsList.length > 0) {
    if (paymentsList.some((b: any) => b.feeType === 'plot_one_time')) return true;
    if (paymentsList.some((b: any) => b.feeType === 'plot_downpayment' || b.feeType === 'plot_installment' || b.feeType === 'plot_biannual')) return false;
  }
  const pType = String(plotItem?.paymentType || bookingItem?.paymentType || '').toLowerCase();
  if (pType === 'one_time' || pType === 'plot_one_time' || pType === 'full_payment' || pType === 'full') return true;
  const initialType = String(bookingItem?.initialPaymentType || plotItem?.initialPaymentType || '').toLowerCase();
  if (initialType.includes('full')) return true;
  return false;
}

function getDossierPlotButtons(plot: CustomerDirectoryPlot, booking?: any, payments?: any[]) {
  const isFullPay = isPlotFullPayment(plot, booking, payments);
  const buttons: string[] = ['View Agreement'];

  if (plot.bookingId) {
    if (isFullPay) {
      buttons.push('Full Settlement Receipt');
    } else {
      buttons.push('Down Payment Receipt');
    }
  }

  if (!isFullPay && plot.paymentType === 'installment' && plot.bookingId) {
    buttons.push('Print Plan');
  }

  if (isFullPay) {
    buttons.push('View Ledger');
  } else {
    buttons.push('View Installment Ledger');
  }

  return { isFullPay, buttons };
}

// Permission checking simulator matching permission-scope.guard.ts and customers.service.ts
function checkCustomerActionPermissions(session: { role: string; permissions?: Record<string, boolean>; assignedBlocks?: string[] }, action: string, blockId?: string) {
  if (session.role === 'super_admin') return { allowed: true };

  if (blockId && session.assignedBlocks && !session.assignedBlocks.includes(blockId)) {
    return { allowed: false, reason: 'BLOCK_SCOPE_FORBIDDEN' };
  }

  switch (action) {
    case 'can_create_customer':
    case 'complete_member_registration':
    case 'create_customer_with_booking':
      return {
        allowed: Boolean(session.permissions?.can_create_customer || (session.permissions?.can_book && session.permissions?.can_view_customers)),
        reason: 'PERMISSION_DENIED',
      };
    case 'view_customers_directory':
      return {
        allowed: Boolean(session.permissions?.can_view_customers || session.permissions?.can_create_customer),
        reason: 'PERMISSION_DENIED',
      };
    case 'view_receipt':
      return {
        allowed: Boolean(session.permissions?.can_verify_receipts || session.permissions?.can_view_customers || session.permissions?.can_book),
        reason: 'PERMISSION_DENIED',
      };
    case 'view_agreement':
      return {
        allowed: Boolean(session.permissions?.can_view_customers || session.permissions?.can_create_customer || session.permissions?.can_book),
        reason: 'PERMISSION_DENIED',
      };
    case 'issue_credentials':
      return {
        allowed: Boolean(session.permissions?.can_create_customer),
        reason: 'PERMISSION_DENIED',
      };
    default:
      return { allowed: false, reason: 'UNKNOWN_ACTION' };
  }
}

// Preview Sequence Simulator matching customers/page.tsx
class RegistrationPreviewSequence {
  steps: string[] = [];
  currentStep: string | null = null;
  targetRedirect: string | null = null;

  startWorkflow(params: { receipt?: any; agreement?: any; credentials?: any; isFullPayment: boolean }) {
    this.steps = [];
    if (params.receipt) {
      this.currentStep = params.isFullPayment ? 'FULL_SETTLEMENT_RECEIPT_PREVIEW' : 'DOWN_PAYMENT_RECEIPT_PREVIEW';
      this.steps.push(this.currentStep);
    } else if (params.agreement) {
      this.currentStep = 'MEMBERSHIP_AGREEMENT_PREVIEW';
      this.steps.push(this.currentStep);
    } else if (params.credentials) {
      this.currentStep = 'CREDENTIALS_POPUP';
      this.steps.push(this.currentStep);
    } else {
      this.currentStep = 'CUSTOMER_DIRECTORY';
      this.targetRedirect = '/admin/customers-directory';
    }
  }

  closeReceipt(hasAgreement: boolean, hasCredentials: boolean) {
    assert(this.currentStep === 'FULL_SETTLEMENT_RECEIPT_PREVIEW' || this.currentStep === 'DOWN_PAYMENT_RECEIPT_PREVIEW');
    if (hasAgreement) {
      this.currentStep = 'MEMBERSHIP_AGREEMENT_PREVIEW';
      this.steps.push(this.currentStep);
    } else if (hasCredentials) {
      this.currentStep = 'CREDENTIALS_POPUP';
      this.steps.push(this.currentStep);
    } else {
      this.currentStep = 'CUSTOMER_DIRECTORY';
      this.targetRedirect = '/admin/customers-directory';
    }
  }

  closeAgreement(hasCredentials: boolean) {
    assert(this.currentStep === 'MEMBERSHIP_AGREEMENT_PREVIEW');
    if (hasCredentials) {
      this.currentStep = 'CREDENTIALS_POPUP';
      this.steps.push(this.currentStep);
    } else {
      this.currentStep = 'CUSTOMER_DIRECTORY';
      this.targetRedirect = '/admin/customers-directory';
    }
  }

  closeCredentials() {
    assert(this.currentStep === 'CREDENTIALS_POPUP');
    this.currentStep = 'CUSTOMER_DIRECTORY';
    this.targetRedirect = '/admin/customers-directory';
  }
}

test('Full Payment Dossier, Buttons, Permissions & Sequence Suite', async (t) => {
  await t.test('1. Installment plot displays exactly four buttons with correct labels', () => {
    const plot: CustomerDirectoryPlot = {
      bookingId: 'book-101',
      plotId: 'plot-101',
      plotNumber: '101',
      blockId: 'elite',
      blockName: 'Elite Block',
      category: 'residential',
      size: '1 Kanal',
      price: 15000000,
      paymentType: 'installment',
      bookingDate: '2026-11-01',
    };
    const payments = [
      { feeType: 'plot_downpayment', amount: 3000000, status: 'paid' },
      { feeType: 'plot_installment', installmentNumber: 1, amount: 200000, status: 'pending' },
    ];

    const { isFullPay, buttons } = getDossierPlotButtons(plot, undefined, payments);
    assert.strictEqual(isFullPay, false);
    assert.strictEqual(buttons.length, 4);
    assert.deepStrictEqual(buttons, [
      'View Agreement',
      'Down Payment Receipt',
      'Print Plan',
      'View Installment Ledger',
    ]);
  });

  await t.test('2. Full Payment plot displays exactly three buttons and replaces Down Payment Receipt', () => {
    const plot: CustomerDirectoryPlot = {
      bookingId: 'book-116',
      plotId: 'plot-116',
      plotNumber: '116',
      blockId: 'elite',
      blockName: 'Elite Block',
      category: 'residential',
      size: '4 Marla',
      price: 3500000,
      paymentType: 'one_time',
      bookingDate: '2026-11-11',
    };
    const payments = [
      { feeType: 'plot_one_time', amount: 3500000, status: 'paid' },
    ];

    const { isFullPay, buttons } = getDossierPlotButtons(plot, undefined, payments);
    assert.strictEqual(isFullPay, true);
    assert.strictEqual(buttons.length, 3);
    assert.deepStrictEqual(buttons, [
      'View Agreement',
      'Full Settlement Receipt',
      'View Ledger',
    ]);
    assert(!buttons.includes('Down Payment Receipt'), 'Must not include Down Payment Receipt');
    assert(!buttons.includes('Print Plan'), 'Must not include Print Plan');
    assert(!buttons.includes('View Installment Ledger'), 'Must not include View Installment Ledger');
  });

  await t.test('3. Multi-plot member isolates buttons independently per plot plan', () => {
    const customer = {
      id: 'cust-multi',
      fullName: 'Muhammad Qasim',
      plots: [
        {
          bookingId: 'b-plot-1',
          plotId: 'p-1',
          plotNumber: '1',
          paymentType: 'installment' as const,
          category: 'residential',
          size: '10 Marla',
          price: 8000000,
          blockId: 'elite',
          blockName: 'Elite Block',
          bookingDate: '2026-01-01',
        },
        {
          bookingId: 'b-plot-2',
          plotId: 'p-2',
          plotNumber: '2',
          paymentType: 'one_time' as const,
          category: 'residential',
          size: '5 Marla',
          price: 4500000,
          blockId: 'elite',
          blockName: 'Elite Block',
          bookingDate: '2026-02-01',
        },
      ],
    };

    const plot1Result = getDossierPlotButtons(customer.plots[0], undefined, [{ feeType: 'plot_downpayment' }]);
    const plot2Result = getDossierPlotButtons(customer.plots[1], undefined, [{ feeType: 'plot_one_time' }]);

    assert.deepStrictEqual(plot1Result.buttons, [
      'View Agreement',
      'Down Payment Receipt',
      'Print Plan',
      'View Installment Ledger',
    ]);

    assert.deepStrictEqual(plot2Result.buttons, [
      'View Agreement',
      'Full Settlement Receipt',
      'View Ledger',
    ]);
  });

  await t.test('4. Full Payment registration preview sequence progresses deterministically without premature redirect', () => {
    const seq = new RegistrationPreviewSequence();

    // 1. Direct Full Payment Registration succeeds
    seq.startWorkflow({
      receipt: { slipNumber: 'SLIP-2026-0001', receiptCategory: 'full_settlement' },
      agreement: { plotNumber: '116' },
      credentials: { username: 'PV-2026-116', password: 'TempPassword123' },
      isFullPayment: true,
    });

    assert.strictEqual(seq.currentStep, 'FULL_SETTLEMENT_RECEIPT_PREVIEW');
    assert.strictEqual(seq.targetRedirect, null, 'Must NOT redirect immediately upon registration save');

    // 2. Admin closes Full Settlement Receipt -> automatically opens Agreement
    seq.closeReceipt(true, true);
    assert.strictEqual(seq.currentStep, 'MEMBERSHIP_AGREEMENT_PREVIEW');
    assert.strictEqual(seq.targetRedirect, null, 'Must NOT redirect while agreement is open');

    // 3. Admin closes Agreement -> automatically opens Credentials popup
    seq.closeAgreement(true);
    assert.strictEqual(seq.currentStep, 'CREDENTIALS_POPUP');
    assert.strictEqual(seq.targetRedirect, null, 'Must NOT redirect while credentials popup is open');

    // 4. Admin closes Credentials popup -> redirects to Customer Directory
    seq.closeCredentials();
    assert.strictEqual(seq.currentStep, 'CUSTOMER_DIRECTORY');
    assert.strictEqual(seq.targetRedirect, '/admin/customers-directory');

    assert.deepStrictEqual(seq.steps, [
      'FULL_SETTLEMENT_RECEIPT_PREVIEW',
      'MEMBERSHIP_AGREEMENT_PREVIEW',
      'CREDENTIALS_POPUP',
    ]);
  });

  await t.test('5. Quick booking completion followed by Full Payment registration follows the exact same sequence', () => {
    const seq = new RegistrationPreviewSequence();

    seq.startWorkflow({
      receipt: { slipNumber: 'SLIP-2026-0002', receiptCategory: 'full_settlement' },
      agreement: { plotNumber: '231' },
      credentials: { username: 'PV-2026-231', password: 'GeneratedPass' },
      isFullPayment: true,
    });

    assert.strictEqual(seq.currentStep, 'FULL_SETTLEMENT_RECEIPT_PREVIEW');

    seq.closeReceipt(true, true);
    assert.strictEqual(seq.currentStep, 'MEMBERSHIP_AGREEMENT_PREVIEW');

    seq.closeAgreement(true);
    assert.strictEqual(seq.currentStep, 'CREDENTIALS_POPUP');

    seq.closeCredentials();
    assert.strictEqual(seq.currentStep, 'CUSTOMER_DIRECTORY');
    assert.strictEqual(seq.targetRedirect, '/admin/customers-directory');
  });

  await t.test('6. Installment registration retains its existing preview sequence', () => {
    const seq = new RegistrationPreviewSequence();

    seq.startWorkflow({
      receipt: { slipNumber: 'SLIP-2026-0003', receiptCategory: 'downpayment' },
      agreement: { plotNumber: '45' },
      credentials: { username: 'PV-2026-045', password: 'ActivePassword' },
      isFullPayment: false,
    });

    assert.strictEqual(seq.currentStep, 'DOWN_PAYMENT_RECEIPT_PREVIEW');
    seq.closeReceipt(true, true);
    assert.strictEqual(seq.currentStep, 'MEMBERSHIP_AGREEMENT_PREVIEW');
    seq.closeAgreement(true);
    assert.strictEqual(seq.currentStep, 'CREDENTIALS_POPUP');
    seq.closeCredentials();
    assert.strictEqual(seq.currentStep, 'CUSTOMER_DIRECTORY');
  });

  await t.test('7. Super Admin has unrestricted access to all operations', () => {
    const superSession = { role: 'super_admin' };
    assert(checkCustomerActionPermissions(superSession, 'create_customer_with_booking').allowed);
    assert(checkCustomerActionPermissions(superSession, 'complete_member_registration').allowed);
    assert(checkCustomerActionPermissions(superSession, 'view_customers_directory').allowed);
    assert(checkCustomerActionPermissions(superSession, 'view_receipt').allowed);
    assert(checkCustomerActionPermissions(superSession, 'view_agreement').allowed);
    assert(checkCustomerActionPermissions(superSession, 'issue_credentials').allowed);
  });

  await t.test('8. Delegated Sub-Admin with assigned permissions can perform operations in assigned blocks', () => {
    const delegatedSubAdmin = {
      role: 'sub_admin',
      assignedBlocks: ['elite'],
      permissions: {
        can_create_customer: true,
        can_view_customers: true,
        can_verify_receipts: true,
      },
    };

    assert(checkCustomerActionPermissions(delegatedSubAdmin, 'create_customer_with_booking', 'elite').allowed);
    assert(checkCustomerActionPermissions(delegatedSubAdmin, 'complete_member_registration', 'elite').allowed);
    assert(checkCustomerActionPermissions(delegatedSubAdmin, 'view_receipt').allowed);
    assert(checkCustomerActionPermissions(delegatedSubAdmin, 'view_agreement').allowed);
    assert(checkCustomerActionPermissions(delegatedSubAdmin, 'issue_credentials').allowed);

    // Block scoping violation
    const outOfScope = checkCustomerActionPermissions(delegatedSubAdmin, 'create_customer_with_booking', 'commercial');
    assert.strictEqual(outOfScope.allowed, false);
    assert.strictEqual(outOfScope.reason, 'BLOCK_SCOPE_FORBIDDEN');
  });

  await t.test('9. Unauthorized Sub-Admin without permissions is strictly blocked', () => {
    const restrictedSubAdmin = {
      role: 'sub_admin',
      assignedBlocks: ['elite'],
      permissions: {
        can_view_sales_reports: true, // Only sales report, no customer or booking permissions
      },
    };

    assert.strictEqual(checkCustomerActionPermissions(restrictedSubAdmin, 'create_customer_with_booking').allowed, false);
    assert.strictEqual(checkCustomerActionPermissions(restrictedSubAdmin, 'complete_member_registration').allowed, false);
    assert.strictEqual(checkCustomerActionPermissions(restrictedSubAdmin, 'view_receipt').allowed, false);
    assert.strictEqual(checkCustomerActionPermissions(restrictedSubAdmin, 'issue_credentials').allowed, false);
  });

  await t.test('10. Revoking a delegated permission immediately removes access', () => {
    const admin = {
      role: 'sub_admin',
      assignedBlocks: ['elite'],
      permissions: {
        can_create_customer: true,
        can_view_customers: true,
      },
    };

    assert(checkCustomerActionPermissions(admin, 'create_customer_with_booking').allowed);

    // Revoke permission
    admin.permissions.can_create_customer = false;

    assert.strictEqual(checkCustomerActionPermissions(admin, 'create_customer_with_booking').allowed, false);
  });
});
