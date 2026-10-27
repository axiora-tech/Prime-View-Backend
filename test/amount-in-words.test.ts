import { formatAmountInWords } from '../src/receipts/amount-in-words.util';

function assertEqual(actual: string, expected: string, message: string) {
  if (actual !== expected) {
    console.error(`FAIL: ${message}\n  Expected: "${expected}"\n  Actual:   "${actual}"`);
    process.exit(1);
  } else {
    console.log(`PASS: ${message} -> "${actual}"`);
  }
}

console.log('Running Amount In Words Parity Tests...');

// 1. Specific required test case from prompt: 71130
assertEqual(
  formatAmountInWords(71130),
  'Seventy One Thousand One Hundred Thirty Rupees Only',
  '71130 PKR parity check'
);

// 2. Zero and negative boundary checks
assertEqual(formatAmountInWords(0), 'Zero Rupees Only', '0 PKR');
assertEqual(formatAmountInWords(-500), 'Zero Rupees Only', 'Negative amount');

// 3. Single digit and teens
assertEqual(formatAmountInWords(5), 'Five Rupees Only', '5 PKR');
assertEqual(formatAmountInWords(14), 'Fourteen Rupees Only', '14 PKR');
assertEqual(formatAmountInWords(19), 'Nineteen Rupees Only', '19 PKR');

// 4. Tens and Hundreds
assertEqual(formatAmountInWords(20), 'Twenty Rupees Only', '20 PKR');
assertEqual(formatAmountInWords(45), 'Forty Five Rupees Only', '45 PKR');
assertEqual(formatAmountInWords(100), 'One Hundred Rupees Only', '100 PKR');
assertEqual(formatAmountInWords(999), 'Nine Hundred Ninety Nine Rupees Only', '999 PKR');

// 5. Thousands, Millions, and standard sample installment amounts
assertEqual(formatAmountInWords(5000), 'Five Thousand Rupees Only', '5,000 PKR');
assertEqual(
  formatAmountInWords(520833),
  'Five Hundred Twenty Thousand Eight Hundred Thirty Three Rupees Only',
  '520,833 PKR standard installment'
);
assertEqual(
  formatAmountInWords(1000000),
  'One Million Rupees Only',
  '1,000,000 PKR (1 Million)'
);
assertEqual(
  formatAmountInWords(25000000),
  'Twenty Five Million Rupees Only',
  '25,000,000 PKR (25 Million)'
);

console.log('ALL AMOUNT IN WORDS PARITY TESTS PASSED.');
