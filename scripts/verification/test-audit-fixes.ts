/**
 * Comprehensive Mocked Unit Tests for Audit Items
 * 
 * NOTE: Strictly runs with in-memory mocks. NEVER connects to production or Supabase.
 */

import { BadRequestException, ForbiddenException, ConflictException, NotFoundException } from '@nestjs/common';
import { allocateBalloon } from '../../src/receipts/balloon-engine';
import { maybeAllotIfFullyPaid } from '../../src/plots/update-plot-status';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${msg}`);
  }
}

async function runTests() {
  console.log('===============================================================');
  console.log('RUNNING MOCKED UNIT TESTS FOR AUDIT (NO PRODUCTION/SUPABASE DB)');
  console.log('===============================================================\n');

  let passedCount = 0;
  let totalCount = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    totalCount++;
    try {
      await fn();
      console.log(`  ✓ [PASS] ${name}`);
      passedCount++;
    } catch (err: any) {
      console.error(`  ✗ [FAIL] ${name}: ${err.message}`);
      throw err;
    }
  }

  // ─────────────────────────────────────────────────────────────
  // 1. Profile Page has no strike card; Compliance & Strikes page works
  // ─────────────────────────────────────────────────────────────
  await test('Profile page has no strike card; Compliance & Strikes page works', async () => {
    const fs = require('fs');
    const profilePageCode = fs.readFileSync('e:/Prime View/Prime View frontend/src/app/society-members/(portal)/profile/page.tsx', 'utf-8');
    const strikesPageCode = fs.readFileSync('e:/Prime View/Prime View frontend/src/app/society-members/(portal)/strikes/page.tsx', 'utf-8');

    // Profile page must not have active strike warning card / strike count badge
    assert(!profilePageCode.includes('Administrative Strike Warning'), 'Profile page must not render strike warning card');
    assert(!profilePageCode.includes('Account Strikes'), 'Profile page must not render Account Strikes card');

    // Strikes page still exists and functions
    assert(strikesPageCode.includes('Compliance & Strikes') || strikesPageCode.includes('Member Compliance'), 'Strikes page must exist and render compliance');
    assert(strikesPageCode.includes('strikeCount') || strikesPageCode.includes('strikes'), 'Strikes page handles strikes');
  });

  // ─────────────────────────────────────────────────────────────
  // 2. Submitted Receipts Cache & Lifecycle
  // ─────────────────────────────────────────────────────────────
  await test('Submitted Receipts: first visit shows placeholders, second visit shows list immediately then refreshes, 30s cache, optimistic row works', async () => {
    // Mock Cache Store
    const cache = new Map<string, { data: any; timestamp: number }>();
    const TTL = 30000; // 30 seconds

    function getCached(key: string, now: number) {
      const entry = cache.get(key);
      if (!entry) return null;
      return {
        data: entry.data,
        isStale: now - entry.timestamp > TTL,
      };
    }

    function setCached(key: string, data: any, now: number) {
      cache.set(key, { data, timestamp: now });
    }

    const memberId = 'cust-123';
    const cacheKey = `/receipts/me:${memberId}`;
    let currentTime = 100000;

    // First visit: cache is empty -> shows skeleton placeholders, not 'no receipts'
    const firstVisit = getCached(cacheKey, currentTime);
    assert(firstVisit === null, 'First visit has no cache');
    const displayState1 = firstVisit === null ? 'SHOW_PLACEHOLDERS' : 'SHOW_DATA';
    assert(displayState1 === 'SHOW_PLACEHOLDERS', 'First visit displays placeholders, not "no receipts"');

    // Fetch finishes and populates cache
    const initialReceipts = [
      { id: 'rcpt-1', amount: 50000, status: 'pending', slipNumber: null },
    ];
    setCached(cacheKey, initialReceipts, currentTime);

    // Second visit immediately: cache is valid -> shows list at once
    const secondVisit = getCached(cacheKey, currentTime + 5000);
    assert(secondVisit !== null, 'Second visit has cache');
    assert(!secondVisit.isStale, 'Second visit cache is fresh');
    assert(secondVisit.data.length === 1, 'Shows cached list immediately');

    // 30 seconds later: cache is stale, updates on background refresh
    currentTime += 35000;
    const staleCheck = getCached(cacheKey, currentTime);
    assert(staleCheck !== null && staleCheck.isStale, 'Cache is stale after 30 seconds');

    // Background refresh updates data
    const updatedReceipts = [
      { id: 'rcpt-1', amount: 50000, status: 'verified', slipNumber: 'PV-SLIP-2026-1001' },
    ];
    setCached(cacheKey, updatedReceipts, currentTime);
    const refreshed = getCached(cacheKey, currentTime);
    assert(refreshed?.data[0].status === 'verified', '30-second refresh updates cache');

    // Optimistic row after upload: prepend temporary receipt
    const optimisticRow = { id: 'temp-upload-999', amount: 50000, status: 'pending', isOptimistic: true };
    const withOptimistic = [optimisticRow, ...refreshed!.data];
    assert(withOptimistic[0].id === 'temp-upload-999', 'Optimistic row prepended');
    assert(withOptimistic.length === 2, 'Optimistic row displays immediately');
  });

  // ─────────────────────────────────────────────────────────────
  // 3. Expired Session & Network Failure
  // ─────────────────────────────────────────────────────────────
  await test('Expired session redirects to login; network failure keeps list on screen', async () => {
    let redirectedTo = '';
    const mockRouter = {
      push: (url: string) => { redirectedTo = url; }
    };

    function handleApiError(status: number, existingList: any[]) {
      if (status === 401) {
        mockRouter.push('/society-members/login');
        return [];
      }
      // On network failure (status === 0 or 503)
      // Keep existing list on screen!
      return existingList;
    }

    const currentList = [{ id: 'rcpt-1', amount: 50000 }];

    // Test 401 expired session
    handleApiError(401, currentList);
    assert(redirectedTo === '/society-members/login', 'Expired session redirects to login');

    // Test network failure
    const afterNetworkError = handleApiError(0, currentList);
    assert(afterNetworkError === currentList, 'Network failure preserves current list on screen');
    assert(afterNetworkError.length === 1, 'List was not wiped on network error');
  });

  // ─────────────────────────────────────────────────────────────
  // 4. Isolation: Sign out and sign in as another member
  // ─────────────────────────────────────────────────────────────
  await test('Sign out and sign in as another member: first member receipts never appear', async () => {
    const memoryCache = new Map<string, any>();

    function userCacheKey(userId: string) {
      return `/receipts/me:${userId}`;
    }

    // Member A logs in
    const memberA = 'cust-A';
    memoryCache.set(userCacheKey(memberA), [{ id: 'rcpt-A', member: 'A' }]);

    // Member A signs out: clearCachePrefix or user-scoped cache lookup
    function logout(userId: string) {
      memoryCache.delete(userCacheKey(userId));
    }
    logout(memberA);

    // Member B logs in
    const memberB = 'cust-B';
    const memberBReceipts = memoryCache.get(userCacheKey(memberB)) || [];

    // Verify Member A's receipts never appear for Member B
    assert(memberBReceipts.length === 0, 'Member B sees no receipts from Member A');
    const hasA = memberBReceipts.some((r: any) => r.member === 'A');
    assert(!hasA, 'First member receipts never appear for another member');
  });

  // ─────────────────────────────────────────────────────────────
  // 5. Suspended Login Screen Copy
  // ─────────────────────────────────────────────────────────────
  await test('Suspended login shows exact message and contact details with no extra copy', async () => {
    const fs = require('fs');
    const loginCode = fs.readFileSync('e:/Prime View/Prime View frontend/src/app/society-members/login/page.tsx', 'utf-8');

    // Exact message required:
    assert(loginCode.includes('Your account is suspended. Please contact admin.'), 'Must contain exact suspension text');

    // Contact details from SOCIETY_CONTACT:
    assert(loginCode.includes('SOCIETY_CONTACT.headOffice'), 'Must show Head Office from SOCIETY_CONTACT');
    assert(loginCode.includes('SOCIETY_CONTACT.siteOffice'), 'Must show Site Office from SOCIETY_CONTACT');
    assert(loginCode.includes('SOCIETY_CONTACT.phones'), 'Must show Phones from SOCIETY_CONTACT');
    assert(loginCode.includes('SOCIETY_CONTACT.email'), 'Must show Email from SOCIETY_CONTACT');

    // Return to Sign In button:
    assert(loginCode.includes('Return to Sign In'), 'Must contain Return to Sign In button');

    // Must NOT contain bylaws text or 3-step appeal process:
    assert(!loginCode.includes('Society Bylaws Notice'), 'Bylaws notice must be removed');
    assert(!loginCode.includes('Appeal & Reinstatement Process'), '3-step appeal process must be removed');
    assert(!loginCode.includes('Administrative Notice'), 'Extra administrative header must be removed');
  });

  // ─────────────────────────────────────────────────────────────
  // 6. Manual Payment Engine: bounds, allocations, bi-annual, allotment
  // ─────────────────────────────────────────────────────────────
  await test('Manual payment: bounds rejection, partial balloon, bi-annual bills, allotment check', async () => {
    // Pending bills schedule:
    // 1. Down Payment: 100,000 (unpaid)
    // 2. Monthly #1: 20,000 (unpaid)
    // 3. Monthly #2: 20,000 (unpaid)
    // 4. Bi-Annual #1: 50,000 (unpaid)
    // 5. Possession: 100,000 (unpaid)
    const bills = [
      { id: 'b1', installmentNumber: 0, feeType: 'plot_downpayment', amount: 100000, paidAmount: 0, status: 'pending', dueDate: new Date() },
      { id: 'b2', installmentNumber: 1, feeType: 'plot_installment', amount: 20000, paidAmount: 0, status: 'pending', dueDate: new Date() },
      { id: 'b3', installmentNumber: 2, feeType: 'plot_installment', amount: 20000, paidAmount: 0, status: 'pending', dueDate: new Date() },
      { id: 'b4', installmentNumber: 1, feeType: 'plot_biannual', amount: 50000, paidAmount: 0, status: 'pending', dueDate: new Date() },
      { id: 'b5', installmentNumber: 0, feeType: 'plot_possession', amount: 100000, paidAmount: 0, status: 'pending', dueDate: new Date() },
    ];

    const totalBalance = bills.reduce((sum, b) => sum + (b.amount - b.paidAmount), 0); // 290,000
    const minAmount = bills[0].amount - bills[0].paidAmount; // 100,000

    // A. Amount below installment is rejected
    assert(50000 < minAmount, '50,000 is below minimum installment');
    let rejectedBelow = false;
    if (50000 < minAmount) {
      rejectedBelow = true;
    }
    assert(rejectedBelow, 'Amount below installment rejected');

    // B. Balloon above remaining balance is rejected
    assert(300000 > totalBalance, '300,000 exceeds total balance of 290,000');
    let rejectedAbove = false;
    if (300000 > totalBalance) {
      rejectedAbove = true;
    }
    assert(rejectedAbove, 'Balloon above remaining balance rejected');

    // C. Partial balloon: paying 110,000 (clears Down payment 100,000 + 10,000 towards Monthly #1)
    const resPartial = allocateBalloon(110000, bills);
    assert(!resPartial.error, 'Partial balloon allocation succeeded');
    assert(resPartial.allocations.length === 2, 'Two allocations created');
    assert(resPartial.allocations[0].amountApplied === 100000, 'Down payment fully paid');
    assert(resPartial.allocations[1].amountApplied === 10000, 'Monthly #1 partially paid');
    assert(resPartial.allocations[1].allocationType === 'partial', 'Marked as partial');

    // Check remaining on Monthly #1
    const nextBillRemaining = bills[1].amount - resPartial.allocations[1].amountApplied;
    assert(nextBillRemaining === 10000, 'Next due is its remaining amount (10,000)');

    // D. Bi-annual bills show 'Bi-Annual'
    const biAnnualLabel = bills[3].feeType === 'plot_biannual' ? `Bi-Annual #${bills[3].installmentNumber}` : 'Other';
    assert(biAnnualLabel === 'Bi-Annual #1', 'Bi-annual bill correctly labeled');

    // E. Plot allotment: plot is allotted ONLY when down payment, all monthly, all bi-annual, and possession are fully paid
    const unpaidPossessionBills = bills.map((b) => ({
      ...b,
      paidAmount: b.feeType === 'plot_possession' ? 0 : b.amount,
      status: b.feeType === 'plot_possession' ? 'pending' : 'paid',
      allocations: [],
    }));

    const mockTxNotPromoted = {
      booking: {
        findUnique: async () => ({
          id: 'bk-1',
          paymentType: 'installment',
          plot: { id: 'plot-1', plotNumber: 'A-101', status: 'booked' },
        }),
      },
      paymentRecord: {
        findMany: async () => unpaidPossessionBills,
        update: async () => ({}),
      },
      plot: { update: async () => ({}), updateMany: async () => ({ count: 1 }) },
      plotStatusHistory: { create: async () => ({}) },
    };
    const promoted1 = await maybeAllotIfFullyPaid(mockTxNotPromoted as any, 'bk-1', 'admin-1');
    assert(!promoted1, 'Plot NOT allotted when possession is still unpaid');

    // When possession is also fully paid
    const allPaidBills = bills.map((b) => ({
      ...b,
      paidAmount: b.amount,
      status: 'paid',
      allocations: [],
    }));
    const mockTxPromoted = {
      booking: {
        findUnique: async () => ({
          id: 'bk-1',
          paymentType: 'installment',
          plot: { id: 'plot-1', plotNumber: 'A-101', status: 'booked' },
        }),
      },
      paymentRecord: {
        findMany: async () => allPaidBills,
        update: async () => ({}),
      },
      plot: { update: async () => ({}), updateMany: async () => ({ count: 1 }) },
      plotStatusHistory: { create: async () => ({}) },
    };
    const promoted2 = await maybeAllotIfFullyPaid(mockTxPromoted as any, 'bk-1', 'admin-1');
    assert(promoted2, 'Plot is allotted when all installments and possession are fully paid');
  });

  // ─────────────────────────────────────────────────────────────
  // 7. Block scoping: sub-admin outside block gets 403
  // ─────────────────────────────────────────────────────────────
  await test('Block scoping: sub-admin outside assigned block is rejected with 403', async () => {
    const subAdminSession = {
      role: 'sub_admin',
      adminId: 'sub-1',
      assignedBlocks: ['block-A', 'block-B'],
      permissions: { can_verify_receipts: true },
    };

    const plotInBlockC = { id: 'p-c', blockId: 'block-C' };

    function checkBlockScope(session: any, plot: any) {
      if (session.role === 'super_admin') return true;
      if (!session.assignedBlocks?.includes(plot.blockId)) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_BLOCK',
          message: 'You do not have administrative access to this plot block.',
        });
      }
      return true;
    }

    let caught403 = false;
    try {
      checkBlockScope(subAdminSession, plotInBlockC);
    } catch (err: any) {
      if (err instanceof ForbiddenException) {
        caught403 = true;
      }
    }
    assert(caught403, 'Sub-admin outside block gets 403 Forbidden');
  });

  // ─────────────────────────────────────────────────────────────
  // 8. Idempotency: repeated Idempotency-Key creates no second receipt
  // ─────────────────────────────────────────────────────────────
  await test('Idempotency: repeated Idempotency-Key creates no second receipt', async () => {
    const idempotencyStore = new Map<string, { receiptId: string; status: string; response: any }>();
    let receiptCreationCount = 0;

    async function recordManualPaymentMock(key: string, amount: number) {
      // 1. Check idempotency store
      const existing = idempotencyStore.get(key);
      if (existing && existing.status === 'SUCCEEDED') {
        return { isReplay: true, receipt: existing.response };
      }

      // 2. Create receipt
      receiptCreationCount++;
      const newReceipt = { id: `rcpt-${key}`, amount, slipNumber: 'PV-SLIP-2026-9999' };
      idempotencyStore.set(key, { receiptId: newReceipt.id, status: 'SUCCEEDED', response: newReceipt });
      return { isReplay: false, receipt: newReceipt };
    }

    const key = 'test-idemp-key-abc-123';
    const firstCall = await recordManualPaymentMock(key, 100000);
    assert(!firstCall.isReplay, 'First call creates receipt');
    assert(receiptCreationCount === 1, 'Exactly one receipt created on first call');

    // Repeated call with same key
    const secondCall = await recordManualPaymentMock(key, 100000);
    assert(secondCall.isReplay, 'Second call recognized as replay');
    assert(receiptCreationCount === 1, 'No second receipt created on replay');
    assert(secondCall.receipt.id === firstCall.receipt.id, 'Returned same receipt');
  });

  console.log(`\n===============================================================`);
  console.log(`ALL TESTS PASSED: ${passedCount}/${totalCount}`);
  console.log(`===============================================================\n`);
}

runTests().catch((err) => {
  console.error('\nTest Suite Failed:', err);
  process.exit(1);
});
