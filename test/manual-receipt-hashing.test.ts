import {
  buildManualReceiptCanonicalString,
  encodeCanonicalField,
  generateSecurityHash,
  computeReceiptHmac,
  timingSafeCompare,
} from '../src/receipts/manual-receipt-hashing';

console.log('Running Manual Receipt Hashing & Canonical String Tests...');

// 1. Length-prefix encoding prevents delimiter injection collisions
const valWithPipe = 'Plot 45 | Block A | Special';
const valWithoutPipe = 'Plot 45';
const encoded1 = encodeCanonicalField(valWithPipe);
const encoded2 = encodeCanonicalField(valWithoutPipe);

if (!encoded1.startsWith(`${Buffer.byteLength(valWithPipe, 'utf8')}:`)) {
  console.error('FAIL: Length prefixing failed for pipe string');
  process.exit(1);
}
console.log('PASS: Length prefixing verified:', encoded1);

// Test collision resistance with delimiter injection
// If someone types "A|b=C" into memberName vs "A" with fatherName "C"
const params1 = {
  slipNumber: 'PV-SLIP-2026-1001',
  receiptDate: '2026-10-27',
  paymentMode: 'Bank',
  bankName: 'Meezan Bank',
  transactionReference: 'TRX-12345',
  depositDate: '2026-10-27',
  memberName: 'Ali|fatherOrHusbandName=S:5:Fraud', // Attempt to inject field
  fatherOrHusbandName: 'Real Father',
  cnic: '13101-1234567-1',
  membershipNumber: 'M-101',
  bookingOrFileNumber: 'F-202',
  plotNumber: 'Plot-10',
  blockName: 'Abbott Block',
  plotSize: '5 Marla',
  plotType: 'Residential',
  paymentCategory: 'Installment',
  otherCategoryLabel: null,
  membershipPlan: 'Installments',
  onAccountOf: 'Monthly installment #1',
  amount: 50000,
  amountInWords: 'Fifty Thousand Rupees Only',
  issuedByAdminId: 'admin-01',
  issuedByName: 'Administrator',
  issuedAt: '2026-10-27T10:00:00.000Z',
};

const params2 = {
  ...params1,
  memberName: 'Ali',
  fatherOrHusbandName: 'Fraud',
};

const canonical1 = buildManualReceiptCanonicalString(params1);
const canonical2 = buildManualReceiptCanonicalString(params2);

if (canonical1 === canonical2) {
  console.error('FAIL: Collision detected between injected field and genuine field!');
  process.exit(1);
}
console.log('PASS: Injected delimiter cannot collide with genuine field structure.');

// 2. HMAC Determinism
const testSecret = 'test-secret-key-1234567890abcdef1234567890abcdef';
const hmacA = computeReceiptHmac(canonical1, testSecret);
const hmacB = computeReceiptHmac(canonical1, testSecret);
const hmacDiff = computeReceiptHmac(canonical2, testSecret);

if (hmacA !== hmacB) {
  console.error('FAIL: HMAC is not deterministic');
  process.exit(1);
}
if (hmacA === hmacDiff) {
  console.error('FAIL: Different canonical strings produced identical HMAC');
  process.exit(1);
}
console.log('PASS: HMAC is deterministic and sensitive to input data.');

// 3. Timing-Safe Compare
if (!timingSafeCompare(hmacA, hmacB)) {
  console.error('FAIL: timingSafeCompare returned false for identical hashes');
  process.exit(1);
}
if (timingSafeCompare(hmacA, hmacDiff)) {
  console.error('FAIL: timingSafeCompare returned true for different hashes');
  process.exit(1);
}
console.log('PASS: timingSafeCompare operates correctly.');

// 4. Security Hash Format PV-SEC-XXXX-XXXX-NNNN
for (let i = 0; i < 5; i++) {
  const secHash = generateSecurityHash();
  const regex = /^PV-SEC-[0-9A-F]{4}-[0-9A-F]{4}-[0-9]{4}$/;
  if (!regex.test(secHash)) {
    console.error(`FAIL: Security hash "${secHash}" does not match PV-SEC-XXXX-XXXX-NNNN pattern`);
    process.exit(1);
  }
}
console.log('PASS: Security hash strictly matches PV-SEC-XXXX-XXXX-NNNN format.');

console.log('ALL MANUAL RECEIPT HASHING TESTS PASSED.');
