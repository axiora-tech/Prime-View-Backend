import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  generateSlipNumber,
  generateReceiptSerial,
  validateCustomReceiptNumber,
  reserveOfficialSlipNumber,
  commitOfficialSlipNumber,
  SLIP_ALPHABET,
  VALID_CUSTOM_SLIP_REGEX,
} from '../src/receipts/receipt-number.generator';
import { ReceiptsService } from '../src/receipts/receipts.service';

describe('Receipt Numbering & Public Verification Security Comprehensive Regression Suite', () => {

  // =========================================================================
  // 1. AUTOMATIC RECEIPT NUMBER GENERATION & RESERVATION
  // =========================================================================
  describe('1. Automatic Receipt Numbering Mode', () => {
    test('1a. Generates slip number in standard format PV-SLIP-YYYY-XXXXXXXXXX', () => {
      const year = 2026;
      const slip = generateSlipNumber(year);
      assert.match(slip, /^PV-SLIP-2026-[A-Z0-9]{10}$/);
    });

    test('1b. Generates serial from High-Entropy Base32 alphabet excluding confusable characters (I, O, 0, 1)', () => {
      // Excludes I, O, 0, 1
      assert.equal(SLIP_ALPHABET.includes('I'), false);
      assert.equal(SLIP_ALPHABET.includes('O'), false);
      assert.equal(SLIP_ALPHABET.includes('0'), false);
      assert.equal(SLIP_ALPHABET.includes('1'), false);
      assert.equal(SLIP_ALPHABET.length, 32);

      for (let i = 0; i < 50; i++) {
        const serial = generateReceiptSerial();
        assert.equal(serial.length, 10);
        for (const ch of serial) {
          assert.ok(SLIP_ALPHABET.includes(ch), `Character ${ch} must be in Base32 alphabet`);
        }
      }
    });

    test('1c. Auto reservation acquires transaction-scoped advisory lock', async () => {
      let lockAcquired = false;
      const mockTx: any = {
        $executeRaw: async (parts: TemplateStringsArray) => {
          if (parts[0].includes('pg_advisory_xact_lock')) {
            lockAcquired = true;
          }
          return 1;
        },
        receiptNumberReservation: {
          findFirst: async () => null,
          create: async (args: any) => ({ id: 'res-auto-1', ...args.data }),
        },
        receiptSubmission: { findFirst: async () => null },
        manualReceipt: { findFirst: async () => null },
      };

      const res = await reserveOfficialSlipNumber(mockTx, { mode: 'AUTO' });
      assert.equal(lockAcquired, true, 'Must acquire pg_advisory_xact_lock');
      assert.match(res.slipNumber, /^PV-SLIP-\d{4}-[A-Z0-9]{10}$/);
      assert.equal(res.reservationId, 'res-auto-1');
      assert.equal(res.formatVersion, 2);
    });

    test('1d. Auto reservation detects collisions across all 3 tables and retries', async () => {
      let submissionChecks = 0;
      let manualChecks = 0;
      let reservationChecks = 0;

      const mockTx: any = {
        $executeRaw: async () => 1,
        receiptNumberReservation: {
          findFirst: async () => {
            reservationChecks++;
            // Collide on attempt 1 in reservations
            return reservationChecks === 1 ? { id: 'existing-res', slipNumber: 'COLLIDE-1' } : null;
          },
          create: async (args: any) => ({ id: 'res-retry-success', ...args.data }),
        },
        receiptSubmission: {
          findFirst: async () => {
            submissionChecks++;
            // Collide on attempt 2 in submissions
            return submissionChecks === 2 ? { id: 'existing-sub', slipNumber: 'COLLIDE-2' } : null;
          },
        },
        manualReceipt: {
          findFirst: async () => {
            manualChecks++;
            // Collide on attempt 3 in manual receipts
            return manualChecks === 3 ? { id: 'existing-man', slipNumber: 'COLLIDE-3' } : null;
          },
        },
      };

      const res = await reserveOfficialSlipNumber(mockTx, { mode: 'AUTO', maxAttempts: 5 });
      assert.ok(res);
      assert.equal(res.reservationId, 'res-retry-success');
      assert.equal(submissionChecks, 4); // Attempt 4 succeeded
    });

    test('1e. Commits reserved number marking status CONSUMED', async () => {
      let updatedData: any = null;
      const mockTx: any = {
        receiptNumberReservation: {
          update: async (args: any) => {
            updatedData = args;
            return { id: args.where.id, ...args.data };
          },
        },
      };

      await commitOfficialSlipNumber(mockTx, 'res-auto-1', 'receipt-final-id');
      assert.equal(updatedData.where.id, 'res-auto-1');
      assert.equal(updatedData.data.status, 'CONSUMED');
      assert.equal(updatedData.data.receiptId, 'receipt-final-id');
    });
  });

  // =========================================================================
  // 2. CUSTOM RECEIPT NUMBER VALIDATION & FORMAT PRESERVATION
  // =========================================================================
  describe('2. Custom Receipt Number Validation', () => {
    test('2a. Preserves leading zeros (e.g., "00145", "00001", "2026-00042")', () => {
      const samples = ['00145', '00001', '01025', '2026-00042'];
      for (const s of samples) {
        const v = validateCustomReceiptNumber(s);
        assert.equal(v.display, s, `Display must preserve exact leading zeros for ${s}`);
        assert.equal(v.normalized, s.toLowerCase());
      }
    });

    test('2b. Preserves supported special characters: hyphens, underscores, dots, slashes, hashes, spaces', () => {
      const validCases = [
        'REC-786',
        'REC_2026_01',
        'PV/2026/01',
        'REC#786',
        'REC.2026.01',
        'PV 1025',
        'A-45892',
        'B/102-A',
        'PL#114.2',
        'MANUAL_REC-2026/01 #5',
      ];

      for (const sample of validCases) {
        assert.ok(VALID_CUSTOM_SLIP_REGEX.test(sample), `VALID_CUSTOM_SLIP_REGEX must match ${sample}`);
        const validated = validateCustomReceiptNumber(sample);
        assert.equal(validated.display, sample);
        assert.equal(validated.normalized, sample.toLowerCase());
      }
    });

    test('2c. Preserves exact display casing while returning lowercase normalized for duplicate checks', () => {
      const v = validateCustomReceiptNumber('Rec-786/AbC_XyZ');
      assert.equal(v.display, 'Rec-786/AbC_XyZ');
      assert.equal(v.normalized, 'rec-786/abc_xyz');
    });

    test('2d. Trims accidental leading/trailing whitespace without altering inner spacing', () => {
      const v = validateCustomReceiptNumber('   REC 786 - PART 1   ');
      assert.equal(v.display, 'REC 786 - PART 1');
      assert.equal(v.normalized, 'rec 786 - part 1');
    });

    test('2e. Rejects empty, whitespace-only, or over-60 character strings', () => {
      assert.throws(() => validateCustomReceiptNumber(''), (err: any) => err.message.includes('cannot be blank'));
      assert.throws(() => validateCustomReceiptNumber('    '), (err: any) => err.message.includes('cannot be blank'));
      assert.throws(() => validateCustomReceiptNumber('X'.repeat(61)), (err: any) => err.message.includes('between 1 and 60'));
    });

    test('2f. Rejects unsafe or invalid characters (quotes, %, $, <, >, ;, braces)', () => {
      const invalidChars = [
        'REC%786',
        'REC$100',
        'REC<SCRIPT>',
        'REC"TEST"',
        "REC'TEST'",
        'DROP TABLE;',
        'REC{1}',
        'REC[2]',
        'REC@DOMAIN',
        'REC!ALERT',
      ];

      for (const inv of invalidChars) {
        assert.throws(
          () => validateCustomReceiptNumber(inv),
          (err: any) => err.message.includes('invalid characters'),
          `Must reject invalid receipt input: ${inv}`
        );
      }
    });
  });

  // =========================================================================
  // 3. CUSTOM RECEIPT NUMBER RESERVATION & CROSS-TABLE UNIQUENESS
  // =========================================================================
  describe('3. Custom Receipt Number Reservation & Uniqueness', () => {
    test('3a. Custom mode acquires advisory lock and reserves number', async () => {
      let lockAcquired = false;
      let createdRow: any = null;

      const mockTx: any = {
        $executeRaw: async (parts: TemplateStringsArray) => {
          if (parts[0].includes('pg_advisory_xact_lock')) lockAcquired = true;
          return 1;
        },
        receiptNumberReservation: {
          findFirst: async () => null,
          create: async (args: any) => {
            createdRow = args.data;
            return { id: 'custom-res-id', ...args.data };
          },
        },
        receiptSubmission: { findFirst: async () => null },
        manualReceipt: { findFirst: async () => null },
      };

      const res = await reserveOfficialSlipNumber(mockTx, {
        mode: 'CUSTOM',
        customSlipNumber: '  REC_2026_01  ',
      });

      assert.equal(lockAcquired, true);
      assert.equal(res.slipNumber, 'REC_2026_01');
      assert.equal(res.reservationId, 'custom-res-id');
      assert.equal(createdRow.slipNumber, 'REC_2026_01');
      assert.equal(createdRow.status, 'RESERVED');
    });

    test('3b. Rejects duplicate in ReceiptSubmission with HTTP 409 Conflict', async () => {
      const mockTx: any = {
        $executeRaw: async () => 1,
        receiptNumberReservation: { findFirst: async () => null },
        receiptSubmission: {
          findFirst: async () => ({ id: 'sub-existing', slipNumber: 'REC-786' }),
        },
        manualReceipt: { findFirst: async () => null },
      };

      await assert.rejects(
        async () => {
          await reserveOfficialSlipNumber(mockTx, {
            mode: 'CUSTOM',
            customSlipNumber: 'rec-786',
          });
        },
        (err: any) => {
          assert.equal(err.status, 409);
          assert.ok(err.message.includes('is already in use'));
          return true;
        }
      );
    });

    test('3c. Rejects duplicate in ManualReceipt case-insensitively with HTTP 409 Conflict', async () => {
      const mockTx: any = {
        $executeRaw: async () => 1,
        receiptNumberReservation: { findFirst: async () => null },
        receiptSubmission: { findFirst: async () => null },
        manualReceipt: {
          findFirst: async () => ({ id: 'man-existing', slipNumber: 'PV_1025' }),
        },
      };

      await assert.rejects(
        async () => {
          await reserveOfficialSlipNumber(mockTx, {
            mode: 'CUSTOM',
            customSlipNumber: 'pv_1025',
          });
        },
        (err: any) => {
          assert.equal(err.status, 409);
          assert.ok(err.message.includes('is already in use'));
          return true;
        }
      );
    });

    test('3d. Rejects duplicate in ReceiptNumberReservation with HTTP 409 Conflict', async () => {
      const mockTx: any = {
        $executeRaw: async () => 1,
        receiptNumberReservation: {
          findFirst: async () => ({ id: 'res-existing', slipNumber: '00145', status: 'CONSUMED' }),
        },
        receiptSubmission: { findFirst: async () => null },
        manualReceipt: { findFirst: async () => null },
      };

      await assert.rejects(
        async () => {
          await reserveOfficialSlipNumber(mockTx, {
            mode: 'CUSTOM',
            customSlipNumber: '00145',
          });
        },
        (err: any) => {
          assert.equal(err.status, 409);
          assert.ok(err.message.includes('is already in use'));
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 4. PUBLIC VERIFICATION EXACT MATCHING, UNDERSCORE & WILDCARD REJECTION
  // =========================================================================
  describe('4. Public Verification Exact Matching & Wildcard Resistance', () => {
    const mockDbSubmissions = [
      {
        id: 'sub-auto',
        slipNumber: 'PV-SLIP-2026-ABC1234567',
        status: 'verified',
        paymentDateSnapshot: new Date('2026-11-20'),
        cancelledAt: null,
        replacesReceiptId: null,
        hashKeyVersion: null,
      },
      {
        id: 'sub-custom-zeros',
        slipNumber: '00145',
        status: 'verified',
        paymentDateSnapshot: new Date('2026-11-21'),
        cancelledAt: null,
        replacesReceiptId: null,
        hashKeyVersion: null,
      },
      {
        id: 'sub-custom-underscore',
        slipNumber: 'REC_2026_01',
        status: 'verified',
        paymentDateSnapshot: new Date('2026-11-22'),
        cancelledAt: null,
        replacesReceiptId: null,
        hashKeyVersion: null,
      },
      {
        id: 'sub-custom-slash',
        slipNumber: 'PV/2026/99',
        status: 'verified',
        paymentDateSnapshot: new Date('2026-11-23'),
        cancelledAt: null,
        replacesReceiptId: null,
        hashKeyVersion: null,
      },
    ];

    const mockDbManual = [
      {
        id: 'man-custom',
        slipNumber: 'REC-786',
        status: 'verified',
        receiptDate: new Date('2026-11-24'),
        cancelledAt: null,
        integrityHash: 'hash-val',
      },
      {
        id: 'man-custom-underscore',
        slipNumber: 'MAN_REC_42',
        status: 'verified',
        receiptDate: new Date('2026-11-25'),
        cancelledAt: null,
        integrityHash: 'hash-val',
      },
    ];

    const mockPrisma: any = {
      withScopedSession: async (session: any, fn: any) => fn(mockPrisma),
      $queryRaw: async (parts: TemplateStringsArray, ...params: any[]) => {
        const sql = parts.join('?');
        const param = String(params[0] || '').toLowerCase();

        // Exact comparison matching PostgreSQL LOWER("slipNumber") = LOWER($1)
        if (sql.includes('ReceiptSubmission')) {
          const matched = mockDbSubmissions.filter((s) => s.slipNumber.toLowerCase() === param);
          return matched.map((m) => ({ id: m.id }));
        }
        if (sql.includes('ManualReceipt')) {
          const matched = mockDbManual.filter((m) => m.slipNumber.toLowerCase() === param);
          return matched.map((m) => ({ id: m.id }));
        }
        return [];
      },
      receiptSubmission: {
        findUnique: async ({ where }: any) => mockDbSubmissions.find((s) => s.id === where.id) || null,
      },
      manualReceipt: {
        findUnique: async ({ where }: any) => mockDbManual.find((m) => m.id === where.id) || null,
      },
    };

    const receiptsService = new ReceiptsService(mockPrisma, {} as any, {} as any);

    test('4a. Exact automatic slip resolves successfully', async () => {
      const res = await receiptsService.publicVerifySlip('PV-SLIP-2026-ABC1234567');
      assert.equal(res.exists, true);
      assert.equal(res.status, 'verified');
      assert.equal(res.slipNumber, 'PV-SLIP-2026-ABC1234567');
    });

    test('4b. Case-insensitive automatic slip resolves canonical casing', async () => {
      const res = await receiptsService.publicVerifySlip('pv-slip-2026-abc1234567');
      assert.equal(res.exists, true);
      assert.equal(res.slipNumber, 'PV-SLIP-2026-ABC1234567');
    });

    test('4c. Custom receipt with leading zeros ("00145") resolves exactly', async () => {
      const res = await receiptsService.publicVerifySlip('00145');
      assert.equal(res.exists, true);
      assert.equal(res.slipNumber, '00145');

      // "145" must not resolve "00145"
      const resWrong = await receiptsService.publicVerifySlip('145');
      assert.equal(resWrong.exists, false);
    });

    test('4d. Custom receipt with underscore ("REC_2026_01") is NOT rejected and resolves exactly', async () => {
      // Direct lookup with underscore
      const res = await receiptsService.publicVerifySlip('REC_2026_01');
      assert.equal(res.exists, true);
      assert.equal(res.slipNumber, 'REC_2026_01');

      // Case-insensitive lookup with underscore
      const resLower = await receiptsService.publicVerifySlip('rec_2026_01');
      assert.equal(resLower.exists, true);
      assert.equal(resLower.slipNumber, 'REC_2026_01');

      // Manual receipt with underscore
      const resMan = await receiptsService.publicVerifySlip('MAN_REC_42');
      assert.equal(resMan.exists, true);
      assert.equal(resMan.slipNumber, 'MAN_REC_42');
    });

    test('4e. Underscore enumeration attempt ("REC_2026_0_") does NOT match "REC_2026_01"', async () => {
      const res = await receiptsService.publicVerifySlip('REC_2026_0_');
      assert.equal(res.exists, false, 'Underscore wildcard attempt must not match real receipt');
    });

    test('4f. Incomplete tester identifier with trailing underscores ("PV-SLIP-2026-3C6_______") returns not found', async () => {
      const res = await receiptsService.publicVerifySlip('PV-SLIP-2026-3C6_______');
      assert.equal(res.exists, false);
    });

    test('4g. Multi-character wildcard "%" is strictly rejected and returns not found', async () => {
      assert.equal((await receiptsService.publicVerifySlip('%')).exists, false);
      assert.equal((await receiptsService.publicVerifySlip('PV-SLIP-%')).exists, false);
      assert.equal((await receiptsService.publicVerifySlip('%25')).exists, false);
      assert.equal((await receiptsService.publicVerifySlip('REC%')).exists, false);
    });

    test('4h. Custom receipt with slash ("PV/2026/99") resolves exactly', async () => {
      const res = await receiptsService.publicVerifySlip('PV/2026/99');
      assert.equal(res.exists, true);
      assert.equal(res.slipNumber, 'PV/2026/99');
    });
  });

  // =========================================================================
  // 5. QR CODE & VERIFICATION URL ENCODING / DECODING
  // =========================================================================
  describe('5. QR Code & Public Verification URL Stability', () => {
    test('5a. Encodes and decodes automatic slip numbers correctly', () => {
      const slip = 'PV-SLIP-2026-JY4NLGNQGG';
      const encoded = encodeURIComponent(slip);
      const url = `https://www.primeview.pk/verify/${encoded}`;
      const decoded = decodeURIComponent(url.split('/verify/')[1]);
      assert.equal(decoded, slip);
    });

    test('5b. Encodes and decodes custom slip numbers with special characters and leading zeros', () => {
      const testCases = [
        '00145',
        'REC-786',
        'REC_2026_01',
        'PV/2026/99',
        'REC#786',
        'REC.2026.01',
        'REC 786',
      ];

      for (const slip of testCases) {
        const encoded = encodeURIComponent(slip);
        const url = `https://www.primeview.pk/verify/${encoded}`;
        const rawParam = url.split('/verify/')[1];
        const decoded = decodeURIComponent(rawParam).trim().replace(/[.,;:/\\]+$/, '');
        assert.equal(decoded, slip, `URL round-trip must preserve exact slip number: ${slip}`);
      }
    });
  });

  // =========================================================================
  // 6. MINIMAL DISCLOSURE DTO VERIFICATION (ZERO PII EXPOSURE)
  // =========================================================================
  describe('6. Zero PII & Minimal Disclosure Verification DTO', () => {
    const mockFullRecord = {
      id: 'sub-sensitive-id',
      slipNumber: 'PV-SLIP-2026-JY4NLGNQGG',
      status: 'verified',
      paymentDateSnapshot: new Date('2026-11-25'),
      amount: 6666666.33,
      amountSnapshot: 6666666.33,
      depositoryBank: 'Meezan Bank Ltd',
      transactionRef: 'TRX-99887766',
      verifiedByAdminId: 'admin-super-id',
      securityHash: 'f195c30d4cc7b7a4',
      integrityHash: null,
      hashKeyVersion: null,
      customer: {
        fullName: 'Hassan Ali Mashwani',
        cnic: '13101-1234567-0',
        membershipNo: 'PV-2026-549',
        fatherOrHusbandName: 'Father Name',
      },
      cancelledAt: null,
      replacesReceiptId: null,
    };

    const mockPrisma: any = {
      withScopedSession: async (session: any, fn: any) => fn(mockPrisma),
      $queryRaw: async () => [{ id: 'sub-sensitive-id' }],
      receiptSubmission: {
        findUnique: async () => mockFullRecord,
      },
      manualReceipt: {
        findUnique: async () => null,
      },
    };

    const receiptsService = new ReceiptsService(mockPrisma, {} as any, {} as any);

    test('6a. Returns strictly authorized fields: exists, status, slipNumber, paymentDate, receiptType, verificationBadge', async () => {
      const res = await receiptsService.publicVerifySlip('PV-SLIP-2026-JY4NLGNQGG');
      assert.equal(res.exists, true);
      assert.equal(res.status, 'verified');
      assert.equal(res.slipNumber, 'PV-SLIP-2026-JY4NLGNQGG');
      assert.ok(res.paymentDate);
      assert.equal(res.receiptType, 'standard');
      assert.equal(res.verificationBadge, 'GENUINE & VERIFIED');
    });

    test('6b. Strictly suppresses all sensitive PII, banking, financial, and internal hash values', async () => {
      const res: any = await receiptsService.publicVerifySlip('PV-SLIP-2026-JY4NLGNQGG');

      const prohibitedFields = [
        'customer',
        'customerName',
        'fullName',
        'memberDisplayName',
        'cnic',
        'customerCnic',
        'cnicLast4Snapshot',
        'membershipNo',
        'membershipNumberSnapshot',
        'plotNumber',
        'plotNumberSnapshot',
        'blockName',
        'blockNameSnapshot',
        'plotSize',
        'plotCategory',
        'amount',
        'amountSnapshot',
        'depositoryBank',
        'bankName',
        'transactionRef',
        'transactionReference',
        'depositDate',
        'issuer',
        'issuedByNameSnapshot',
        'verifiedByAdminId',
        'securityHash',
        'securityHashDisplay',
        'integrityHash',
        'hashKeyVersion',
      ];

      for (const field of prohibitedFields) {
        assert.equal(
          res[field],
          undefined,
          `Prohibited field "${field}" must NOT exist on public verification response`
        );
      }
    });
  });

  // =========================================================================
  // 7. REAL IMPLEMENTATION AUDIT & CODE CONTRACT CHECKS
  // =========================================================================
  describe('7. Implementation Code Contract & Security Checks', () => {
    const fs = require('fs');
    const path = require('path');

    test('7a. Raw SQL uses safe parameter binding ($queryRaw tagged template), NOT concatenated user input or $queryRawUnsafe', () => {
      const receiptsServicePath = path.join(__dirname, '../src/receipts/receipts.service.ts');
      const content = fs.readFileSync(receiptsServicePath, 'utf8');

      // 1. Must NOT use $queryRawUnsafe in publicVerifySlip
      const verifyFnIdx = content.indexOf('async publicVerifySlip(');
      assert.ok(verifyFnIdx > 0, 'publicVerifySlip function must exist');
      const verifyFnBody = content.slice(verifyFnIdx, verifyFnIdx + 4000);

      assert.equal(
        verifyFnBody.includes('$queryRawUnsafe'),
        false,
        'publicVerifySlip must NOT use $queryRawUnsafe'
      );

      // 2. Must use tagged template syntax: tx.$queryRaw`...` with parameterized ${cleanSlipNumber}
      assert.match(
        verifyFnBody,
        /tx\.\$queryRaw<[^>]*>`[^`]*LOWER\("slipNumber"\)\s*=\s*LOWER\(\$\{cleanSlipNumber\}\)[^`]*`/,
        'publicVerifySlip must use tagged template string with LOWER("slipNumber") = LOWER(${cleanSlipNumber})'
      );

      // 3. No string concatenation in raw queries inside publicVerifySlip
      assert.equal(
        verifyFnBody.includes('LOWER("slipNumber") = \'' + '+'),
        false,
        'Must never concatenate user input into SQL strings'
      );
    });

    test('7b. Both custom and automatic receipts use the central reservation mechanism', () => {
      const receiptsServicePath = path.join(__dirname, '../src/receipts/receipts.service.ts');
      const content = fs.readFileSync(receiptsServicePath, 'utf8');

      // In createManualReceipt:
      const manualReceiptIdx = content.indexOf('async createManualReceipt(');
      assert.ok(manualReceiptIdx > 0, 'createManualReceipt must exist');
      const nextFnIdx = content.indexOf('async getManualReceiptById', manualReceiptIdx);
      const manualReceiptBody = content.slice(manualReceiptIdx, nextFnIdx > 0 ? nextFnIdx : manualReceiptIdx + 12000);

      // Must call reserveOfficialSlipNumber with dynamic mode and customSlipNumber
      assert.ok(
        manualReceiptBody.includes('reserveOfficialSlipNumber(tx,'),
        'createManualReceipt must call reserveOfficialSlipNumber'
      );
      assert.ok(
        manualReceiptBody.includes("mode: isCustomMode ? 'CUSTOM' : 'AUTO'"),
        'createManualReceipt must pass CUSTOM or AUTO mode'
      );
      assert.ok(
        manualReceiptBody.includes('customSlipNumber: isCustomMode ? dto.slipNumber : undefined'),
        'createManualReceipt must pass dto.slipNumber when custom'
      );
    });

    test('7c. Existing issued receipts (legacy formats, hashKeyVersion null, manual) still verify correctly', async () => {
      const legacySubmissions = [
        {
          id: 'sub-legacy-4digit',
          slipNumber: 'PV-SLIP-2026-9264',
          status: 'verified',
          paymentDateSnapshot: new Date('2026-10-15'),
          cancelledAt: null,
          replacesReceiptId: null,
          hashKeyVersion: null, // Legacy receipt without HMAC
        },
        {
          id: 'sub-legacy-alt',
          slipNumber: 'PV-2026-549',
          status: 'verified',
          paymentDateSnapshot: new Date('2026-09-01'),
          cancelledAt: null,
          replacesReceiptId: null,
          hashKeyVersion: null,
        },
      ];

      const mockPrismaLegacy: any = {
        withScopedSession: async (session: any, fn: any) => fn(mockPrismaLegacy),
        $queryRaw: async (parts: TemplateStringsArray, ...params: any[]) => {
          const param = String(params[0] || '').toLowerCase();
          const match = legacySubmissions.find((s) => s.slipNumber.toLowerCase() === param);
          return match ? [{ id: match.id }] : [];
        },
        receiptSubmission: {
          findUnique: async ({ where }: any) => legacySubmissions.find((s) => s.id === where.id) || null,
        },
        manualReceipt: { findUnique: async () => null },
      };

      const svc = new ReceiptsService(mockPrismaLegacy, {} as any, {} as any);

      // 1. Legacy 4-digit serial verifies
      const res1 = await svc.publicVerifySlip('PV-SLIP-2026-9264');
      assert.equal(res1.exists, true);
      assert.equal(res1.status, 'verified');
      assert.equal(res1.slipNumber, 'PV-SLIP-2026-9264');

      // 2. Legacy alternative format verifies
      const res2 = await svc.publicVerifySlip('PV-2026-549');
      assert.equal(res2.exists, true);
      assert.equal(res2.status, 'verified');
      assert.equal(res2.slipNumber, 'PV-2026-549');
    });

    test('7d. QR links work for custom numbers containing /, #, _, and leading zeros', () => {
      const frontendSlipPath = path.join(__dirname, '../../Prime View frontend/src/components/receipts/OfficialA4PaymentSlip.tsx');
      const frontendDalPath = path.join(__dirname, '../../Prime View frontend/src/lib/dal/receipts.ts');
      const frontendPagePath = path.join(__dirname, '../../Prime View frontend/src/app/(site)/verify/[slipNumber]/page.tsx');

      const slipCode = fs.readFileSync(frontendSlipPath, 'utf8');
      const dalCode = fs.readFileSync(frontendDalPath, 'utf8');
      const pageCode = fs.readFileSync(frontendPagePath, 'utf8');

      // 1. getSlipVerifyUrl must use encodeURIComponent
      assert.match(
        slipCode,
        /encodeURIComponent\(\(slipNumber\s*\|\|\s*''\)\.trim\(\)/,
        'getSlipVerifyUrl must encode slip number'
      );

      // 2. verifySlipPublic must use encodeURIComponent when calling API
      assert.ok(
        dalCode.includes('encodeURIComponent') && dalCode.includes('/receipts/verify/'),
        'verifySlipPublic must encode slipNumber before calling API'
      );

      // 3. VerifySlipPage decodes slip number
      assert.match(
        pageCode,
        /decodeURIComponent\(rawSlipNumber\)/,
        'VerifySlipPage must decode slipNumber from URL params'
      );
    });

    test('7e. Public verification does not expose sensitive information through error responses', async () => {
      const mockPrismaEmpty: any = {
        withScopedSession: async (session: any, fn: any) => fn(mockPrismaEmpty),
        $queryRaw: async () => [],
        receiptSubmission: { findUnique: async () => null },
        manualReceipt: { findUnique: async () => null },
      };

      const svc = new ReceiptsService(mockPrismaEmpty, {} as any, {} as any);

      // 1. Not found returns standard exists: false without leaking DB state
      const notFoundRes = await svc.publicVerifySlip('NON-EXISTENT-RECEIPT');
      assert.deepEqual(notFoundRes, { exists: false, status: 'not_found' });

      // 2. Wildcard probe returns exists: false
      const wildcardRes = await svc.publicVerifySlip('%');
      assert.deepEqual(wildcardRes, { exists: false, status: 'not_found' });

      // 3. Malformed character probe returns exists: false
      const malformedRes = await svc.publicVerifySlip('RECEIPT<SCRIPT>');
      assert.deepEqual(malformedRes, { exists: false, status: 'not_found' });
    });
  });
});
