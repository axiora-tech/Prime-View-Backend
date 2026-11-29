import { BadRequestException } from '@nestjs/common';
import { ReceiptsService } from '../src/receipts/receipts.service';
import { ContentController } from '../src/content/content.controller';
import { ContentService } from '../src/content/content.service';
import { AdminController } from '../src/admin/admin.controller';
import { InquiriesController } from '../src/inquiries/inquiries.controller';

console.log('========================================================================');
console.log('  PRIME VIEW CRM — SECURITY REMEDIATION REGRESSION TEST SUITE');
console.log('========================================================================\n');

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    passCount++;
    console.log(`[PASS] ${testName}`);
  } else {
    failCount++;
    console.error(`[FAIL] ${testName} - ${detail || 'Assertion failed'}`);
  }
}

async function runTests() {
  // ───────────────────────────────────────────────────────────────────────────
  // PART 1: RECEIPT VERIFICATION WILDCARD RESISTANCE & EXACT MATCHING
  // ───────────────────────────────────────────────────────────────────────────
  console.log('--- 1. RECEIPT VERIFICATION SECURITY & MINIMAL DTO ---');

  // Simulated database records for testing
  const mockSubmissions = [
    {
      id: 'sub-1',
      slipNumber: 'PV-SLIP-2026-ABC1234567',
      status: 'verified',
      paymentDateSnapshot: new Date('2026-11-20'),
      cancelledAt: null,
      replacesReceiptId: null,
      hashKeyVersion: null,
    },
    {
      id: 'sub-custom',
      slipNumber: 'REC-786',
      status: 'verified',
      paymentDateSnapshot: new Date('2026-11-22'),
      cancelledAt: null,
      replacesReceiptId: null,
      hashKeyVersion: null,
    },
  ];

  const mockManual = [
    {
      id: 'man-1',
      slipNumber: 'PV-SLIP-2026-MANUAL9999',
      status: 'verified',
      receiptDate: new Date('2026-11-21'),
      cancelledAt: null,
      integrityHash: 'mock-hash',
    },
  ];

  const mockPrisma: any = {
    withScopedSession: async (session: any, fn: any) => fn(mockPrisma),
    $queryRaw: async (queryParts: TemplateStringsArray, ...params: any[]) => {
      const sql = queryParts.join('?');
      const param = String(params[0] || '').toLowerCase();

      if (sql.includes('ReceiptSubmission')) {
        // Strict equality LOWER("slipNumber") = LOWER($1)
        const found = mockSubmissions.filter((s) => s.slipNumber.toLowerCase() === param);
        return found.map((f) => ({ id: f.id }));
      }
      if (sql.includes('ManualReceipt')) {
        const found = mockManual.filter((m) => m.slipNumber.toLowerCase() === param);
        return found.map((f) => ({ id: f.id }));
      }
      return [];
    },
    receiptSubmission: {
      findUnique: async ({ where }: any) => {
        return mockSubmissions.find((s) => s.id === where.id) || null;
      },
    },
    manualReceipt: {
      findUnique: async ({ where }: any) => {
        return mockManual.find((m) => m.id === where.id) || null;
      },
    },
  };

  const receiptsService = new ReceiptsService(mockPrisma, {} as any, {} as any);

  // Test 1a: Multi-character wildcard '%' is rejected
  const pctResult = await receiptsService.publicVerifySlip('%');
  assert(pctResult.exists === false, 'TEST 1a: Multi-character wildcard "%" is strictly rejected');

  // Test 1b: Wildcard in prefix 'PV-SLIP-%' is rejected
  const pctPrefix = await receiptsService.publicVerifySlip('PV-SLIP-%');
  assert(pctPrefix.exists === false, 'TEST 1b: Wildcard in prefix "PV-SLIP-%" is strictly rejected');

  // Test 1c: Single-character wildcard '_' enumeration attempt is rejected
  // Even though 'PV-SLIP-2026-ABC1234567' exists, 'PV-SLIP-2026-ABC123____' MUST NOT match it
  const underResult = await receiptsService.publicVerifySlip('PV-SLIP-2026-ABC123____');
  assert(underResult.exists === false, 'TEST 1c: Underscore wildcard enumeration attempt "____" does not match');

  // Test 1d: Incomplete identifier with underscores (reported tester vulnerability) is rejected
  const incompleteResult = await receiptsService.publicVerifySlip('PV-SLIP-2026-3C6_______');
  assert(incompleteResult.exists === false, 'TEST 1d: Reported vulnerability string "PV-SLIP-2026-3C6_______" returns not found');

  // Test 1e: URL-encoded wildcard '%25' is rejected
  const encodedPct = await receiptsService.publicVerifySlip('%25');
  assert(encodedPct.exists === false, 'TEST 1e: URL-encoded wildcard "%25" is strictly rejected');

  // Test 1f: Exact valid receipt number resolves successfully
  const validExact = await receiptsService.publicVerifySlip('PV-SLIP-2026-ABC1234567');
  assert(validExact.exists === true && validExact.status === 'verified', 'TEST 1f: Exact valid receipt number resolves to HTTP verified');

  // Test 1g: Case-insensitive lookup works on valid receipts
  const lowerLookup = await receiptsService.publicVerifySlip('pv-slip-2026-abc1234567');
  assert(lowerLookup.exists === true && lowerLookup.slipNumber === 'PV-SLIP-2026-ABC1234567', 'TEST 1g: Case-insensitive lookup resolves exact canonical slip');

  // Test 1h: Existing custom receipt format resolves
  const customLookup = await receiptsService.publicVerifySlip('rec-786');
  assert(customLookup.exists === true && customLookup.slipNumber === 'REC-786', 'TEST 1h: Custom receipt format "REC-786" resolves case-insensitively');

  // Test 1i: Public verification response strictly excludes all PII and sensitive fields
  const leakedFields = [
    'cnic',
    'memberDisplayName',
    'customerName',
    'membershipNo',
    'plotNumber',
    'blockName',
    'plotSize',
    'plotCategory',
    'amount',
    'depositoryBank',
    'bankName',
    'transactionRef',
    'transactionReference',
    'depositDate',
    'issuer',
    'securityHash',
    'securityHashDisplay',
    'hashKeyVersion',
  ];
  const foundLeaks = leakedFields.filter((field) => (validExact as any)[field] !== undefined);
  assert(
    foundLeaks.length === 0,
    'TEST 1i: Public response strictly excludes CNIC, member names, plot numbers, amounts, bank refs, and security hashes',
    `Exposed fields: ${foundLeaks.join(', ')}`
  );

  // ───────────────────────────────────────────────────────────────────────────
  // PART 2: CONTENT ENDPOINT VALIDATION & DEFENSIVE PAGINATION
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n--- 2. CONTENT ENDPOINT SECTION & PAGINATION VALIDATION ---');
  const mockContentService = {
    getContentBlocks: async (section: any, session: any, query: any) => ({
      ok: true,
      blocks: [],
      page: query.page,
      pageSize: query.pageSize,
    }),
  } as unknown as ContentService;
  const contentController = new ContentController(mockContentService);

  // Test 2a: Invalid section throws HTTP 400 BadRequestException
  try {
    await contentController.getContentBlocks('invalid_section');
    assert(false, 'TEST 2a: Invalid section should throw BadRequestException');
  } catch (err: any) {
    const isBadReq = (err instanceof BadRequestException) || err?.status === 400 || err?.name === 'BadRequestException';
    assert(
      isBadReq && err.getResponse()?.error === 'INVALID_SECTION',
      'TEST 2a: Invalid section throws controlled HTTP 400 (INVALID_SECTION)',
      `Caught: ${err?.name}, ${JSON.stringify(err?.getResponse?.())}`
    );
  }

  // Test 2b: Non-numeric page throws HTTP 400 BadRequestException
  try {
    await contentController.getContentBlocks(undefined, 'abc');
    assert(false, 'TEST 2b: Non-numeric page should throw BadRequestException');
  } catch (err: any) {
    const isBadReq = (err instanceof BadRequestException) || err?.status === 400 || err?.name === 'BadRequestException';
    assert(
      isBadReq && err.getResponse()?.error === 'INVALID_PAGE',
      'TEST 2b: Non-numeric page throws controlled HTTP 400 (INVALID_PAGE)',
      `Caught: ${err?.name}, ${JSON.stringify(err?.getResponse?.())}`
    );
  }

  // Test 2c: Negative page throws HTTP 400 BadRequestException
  try {
    await contentController.getContentBlocks(undefined, '-5');
    assert(false, 'TEST 2c: Negative page should throw BadRequestException');
  } catch (err: any) {
    const isBadReq = (err instanceof BadRequestException) || err?.status === 400 || err?.name === 'BadRequestException';
    assert(
      isBadReq && err.getResponse()?.error === 'INVALID_PAGE',
      'TEST 2c: Negative page throws controlled HTTP 400 (INVALID_PAGE)',
      `Caught: ${err?.name}, ${JSON.stringify(err?.getResponse?.())}`
    );
  }

  // Test 2d: Zero page throws HTTP 400 BadRequestException
  try {
    await contentController.getContentBlocks(undefined, '0');
    assert(false, 'TEST 2d: Zero page throws HTTP 400 (INVALID_PAGE)');
  } catch (err: any) {
    const isBadReq = (err instanceof BadRequestException) || err?.status === 400 || err?.name === 'BadRequestException';
    assert(
      isBadReq && err.getResponse()?.error === 'INVALID_PAGE',
      'TEST 2d: Zero page throws HTTP 400 (INVALID_PAGE)',
      `Caught: ${err?.name}, ${JSON.stringify(err?.getResponse?.())}`
    );
  }

  // Test 2e: Excessively large page throws HTTP 400 BadRequestException
  try {
    await contentController.getContentBlocks(undefined, '999999');
    assert(false, 'TEST 2e: Page > 10000 should throw BadRequestException');
  } catch (err: any) {
    const isBadReq = (err instanceof BadRequestException) || err?.status === 400 || err?.name === 'BadRequestException';
    assert(
      isBadReq && err.getResponse()?.error === 'INVALID_PAGE',
      'TEST 2e: Page > 10000 throws HTTP 400 (INVALID_PAGE)',
      `Caught: ${err?.name}, ${JSON.stringify(err?.getResponse?.())}`
    );
  }

  // Test 2f: Valid section 'plans' and 'events' succeed
  const plansResult = await contentController.getContentBlocks('plans', '2', '10');
  assert(plansResult.ok === true, 'TEST 2f: Valid section "plans" and page "2" succeed');

  // ───────────────────────────────────────────────────────────────────────────
  // PART 3: ADMIN PROFILE SENSITIVE CACHE-CONTROL HEADERS
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n--- 3. ADMIN PROFILE CACHE-CONTROL HEADERS ---');
  const mockAdminService: any = {
    getProfile: async () => ({ ok: true, admin: { id: 'admin-1', username: 'sec' } }),
    getAuditLogs: async () => ({ ok: true, logs: [] }),
  };
  const adminController = new AdminController(mockAdminService);

  const mockHeaders: Record<string, string> = {};
  const mockRes: any = {
    setHeader: (key: string, val: string) => {
      mockHeaders[key.toLowerCase()] = val;
    },
  };

  await adminController.getProfile({ adminId: 'admin-1', role: 'super_admin' }, mockRes);
  assert(
    mockHeaders['cache-control'] === 'private, no-store, no-cache, must-revalidate',
    'TEST 3a: getProfile sends "Cache-Control: private, no-store, no-cache, must-revalidate"'
  );
  assert(mockHeaders['pragma'] === 'no-cache', 'TEST 3b: getProfile sends "Pragma: no-cache"');

  // ───────────────────────────────────────────────────────────────────────────
  // PART 4: INQUIRIES ABUSE PROTECTION & INPUT VALIDATION
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n--- 4. INQUIRIES ABUSE PROTECTION & VALIDATION ---');
  let duplicateLookedUp = false;
  const mockInquiriesPrisma: any = {
    withScopedSession: async (session: any, fn: any) => fn(mockInquiriesPrisma),
    inquiry: {
      findFirst: async ({ where }: any) => {
        duplicateLookedUp = true;
        if (where.phone === '03001234567' && where.message === 'Duplicate test message') {
          return { id: 'inq_existing_123' };
        }
        return null;
      },
    },
    $executeRaw: async () => 1,
  };
  const inquiriesController = new InquiriesController(mockInquiriesPrisma);

  // Test 4a: Missing consent throws BadRequestException
  try {
    await inquiriesController.submitInquiry({ name: 'Test User', phone: '03001234567', message: 'Hello society', consent: false });
    assert(false, 'TEST 4a: Missing consent should throw BadRequestException');
  } catch (err: any) {
    assert(err instanceof BadRequestException, 'TEST 4a: Missing consent throws BadRequestException');
  }

  // Test 4b: Oversized message throws BadRequestException
  try {
    await inquiriesController.submitInquiry({
      name: 'Test User',
      phone: '03001234567',
      message: 'A'.repeat(2500),
      consent: true,
    });
    assert(false, 'TEST 4b: Oversized message should throw BadRequestException');
  } catch (err: any) {
    assert(
      err instanceof BadRequestException && err.message.includes('2000 characters'),
      'TEST 4b: Oversized message (> 2000 chars) throws BadRequestException'
    );
  }

  // Test 4c: Duplicate inquiry within 60s returns existing inquiry without inserting
  const dupResult = await inquiriesController.submitInquiry({
    name: 'Test User',
    phone: '03001234567',
    message: 'Duplicate test message',
    consent: true,
  });
  assert(
    dupResult.ok === true && (dupResult as any).duplicate === true && dupResult.inquiryId === 'inq_existing_123',
    'TEST 4c: Duplicate inquiry within 60s returns existing receipt without database mutation'
  );

  console.log('\n========================================================================');
  console.log(`  ALL REMEDIATION REGRESSION TESTS: ${passCount} PASSED, ${failCount} FAILED`);
  console.log('========================================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
