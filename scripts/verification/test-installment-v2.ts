import { generateSchedule } from '../../src/common/schedule-calculator';
import { validateInstallmentParams } from '../../src/common/installment-validation';
import { FeeType } from '@prisma/client';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${msg}`);
  }
}

async function runTests() {
  console.log('===============================================================');
  console.log('RUNNING INSTALLMENT V2 UNIT TESTS (SECTION 5 REFERENCE VECTORS)');
  console.log('===============================================================\n');

  const bookingDate = new Date('2026-10-26T10:00:00.000Z');
  const price = 2500000; // 5 Marla (PKR 2,500,000)

  // ─────────────────────────────────────────────────────────────
  // Case 1: 1 yr, 25% down, 28.8% bi (PKR 2,500,000)
  // Rows: 13, Installments: 9, Bi-annual: 2
  // Down: 625,000. Installments: 106,111.11 (last 106,111.12). Bi-annual: 360,000 each. Possession: 200,000
  // ─────────────────────────────────────────────────────────────
  console.log('Running Case 1: 1 yr, 25% down, 28.8% bi...');
  const res1 = generateSchedule({
    plotPriceRupees: price,
    planYears: 1,
    downPaymentPercent: 25,
    biannualPercent: 28.8,
    bookingDate,
    scheduleVersion: 2,
  });

  assert(res1.rowCount === 13, `Case 1 expected 13 rows, got ${res1.rowCount}`);
  assert(res1.rows.length === 13, `Case 1 expected 13 rows in array, got ${res1.rows.length}`);
  assert(res1.monthlyInstallmentCount === 9, `Case 1 expected 9 monthly installments, got ${res1.monthlyInstallmentCount}`);
  assert(res1.biannualInstallmentCount === 2, `Case 1 expected 2 bi-annual installments, got ${res1.biannualInstallmentCount}`);
  assert(res1.numberOfInstallments === 11, `Case 1 expected 11 total installments, got ${res1.numberOfInstallments}`);

  // Row 1: Down
  assert(res1.rows[0].feeType === FeeType.plot_downpayment, 'Row 1 is down payment');
  assert(res1.rows[0].amount === 625000, `Row 1 expected 625000, got ${res1.rows[0].amount}`);

  // Row 13: Possession
  assert(res1.rows[12].feeType === FeeType.plot_possession, 'Row 13 is possession');
  assert(res1.rows[12].amount === 200000, `Row 13 expected 200000, got ${res1.rows[12].amount}`);

  // Bi-annual rows: r = 6 (idx 5) and r = 12 (idx 11)
  assert(res1.rows[5].feeType === FeeType.plot_biannual, 'Row 6 is bi-annual');
  assert(res1.rows[5].amount === 360000, `Row 6 expected 360000, got ${res1.rows[5].amount}`);
  assert(res1.rows[11].feeType === FeeType.plot_biannual, 'Row 12 is bi-annual');
  assert(res1.rows[11].amount === 360000, `Row 12 expected 360000, got ${res1.rows[11].amount}`);

  // Monthly installments: 106,111.11 each, last 106,111.12
  const monthlyRows1 = res1.rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows1.length === 9, `Expected 9 monthly rows, got ${monthlyRows1.length}`);
  for (let i = 0; i < 8; i++) {
    assert(monthlyRows1[i].amount === 106111.11, `Monthly row ${i + 1} expected 106111.11, got ${monthlyRows1[i].amount}`);
  }
  assert(monthlyRows1[8].amount === 106111.12, `Last monthly expected 106111.12, got ${monthlyRows1[8].amount}`);

  // Sum equals exactly 2,500,000
  const sum1 = res1.rows.reduce((sum, r) => sum + r.amountPaisa, 0);
  assert(sum1 === 250000000, `Case 1 sum in paisa expected 250000000, got ${sum1}`);
  console.log('✓ Case 1 passed');

  // ─────────────────────────────────────────────────────────────
  // Case 2: 3 yr, 25% down, 28.8% bi
  // Rows: 37, Installments: 29, Bi-annual: 6
  // Installments: 32,931.03 (last 32,931.16). Bi-annual: 120,000 each.
  // ─────────────────────────────────────────────────────────────
  console.log('Running Case 2: 3 yr, 25% down, 28.8% bi...');
  const res2 = generateSchedule({
    plotPriceRupees: price,
    planYears: 3,
    downPaymentPercent: 25,
    biannualPercent: 28.8,
    bookingDate,
    scheduleVersion: 2,
  });

  assert(res2.rowCount === 37, `Case 2 expected 37 rows, got ${res2.rowCount}`);
  assert(res2.monthlyInstallmentCount === 29, `Case 2 expected 29 monthly, got ${res2.monthlyInstallmentCount}`);
  assert(res2.biannualInstallmentCount === 6, `Case 2 expected 6 bi-annual, got ${res2.biannualInstallmentCount}`);

  const monthlyRows2 = res2.rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows2.length === 29, `Expected 29 monthly rows, got ${monthlyRows2.length}`);
  for (let i = 0; i < 28; i++) {
    assert(monthlyRows2[i].amount === 32931.03, `Monthly row ${i + 1} expected 32931.03, got ${monthlyRows2[i].amount}`);
  }
  assert(monthlyRows2[28].amount === 32931.16, `Last monthly expected 32931.16, got ${monthlyRows2[28].amount}`);

  const biannualRows2 = res2.rows.filter((r) => r.feeType === FeeType.plot_biannual);
  assert(biannualRows2.length === 6, `Expected 6 bi-annual rows, got ${biannualRows2.length}`);
  for (const b of biannualRows2) {
    assert(b.amount === 120000, `Bi-annual expected 120000, got ${b.amount}`);
  }

  const sum2 = res2.rows.reduce((sum, r) => sum + r.amountPaisa, 0);
  assert(sum2 === 250000000, `Case 2 sum in paisa expected 250000000, got ${sum2}`);
  console.log('✓ Case 2 passed');

  // ─────────────────────────────────────────────────────────────
  // Case 3: 1 yr, 20% down, 0% bi
  // Rows: 13, Installments: 11, Bi-annual: 0
  // Down: 500,000. Installments: 163,636.36 (last 163,636.40). Possession: 200,000
  // ─────────────────────────────────────────────────────────────
  console.log('Running Case 3: 1 yr, 20% down, 0% bi...');
  const res3 = generateSchedule({
    plotPriceRupees: price,
    planYears: 1,
    downPaymentPercent: 20,
    biannualPercent: 0,
    bookingDate,
    scheduleVersion: 2,
  });

  assert(res3.rowCount === 13, `Case 3 expected 13 rows, got ${res3.rowCount}`);
  assert(res3.monthlyInstallmentCount === 11, `Case 3 expected 11 monthly, got ${res3.monthlyInstallmentCount}`);
  assert(res3.biannualInstallmentCount === 0, `Case 3 expected 0 bi-annual, got ${res3.biannualInstallmentCount}`);
  assert(res3.rows[0].amount === 500000, `Row 1 down expected 500000, got ${res3.rows[0].amount}`);
  assert(res3.rows[12].amount === 200000, `Row 13 possession expected 200000, got ${res3.rows[12].amount}`);

  const monthlyRows3 = res3.rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows3.length === 11, `Expected 11 monthly rows, got ${monthlyRows3.length}`);
  for (let i = 0; i < 10; i++) {
    assert(monthlyRows3[i].amount === 163636.36, `Monthly row ${i + 1} expected 163636.36, got ${monthlyRows3[i].amount}`);
  }
  assert(monthlyRows3[10].amount === 163636.4, `Last monthly expected 163636.40, got ${monthlyRows3[10].amount}`);

  const sum3 = res3.rows.reduce((sum, r) => sum + r.amountPaisa, 0);
  assert(sum3 === 250000000, `Case 3 sum in paisa expected 250000000, got ${sum3}`);
  console.log('✓ Case 3 passed');

  // ─────────────────────────────────────────────────────────────
  // Case 4: 3 yr, 20% down, 0% bi
  // Rows: 37, Installments: 35, Bi-annual: 0
  // Installments: 51,428.57 (last 51,428.62)
  // ─────────────────────────────────────────────────────────────
  console.log('Running Case 4: 3 yr, 20% down, 0% bi...');
  const res4 = generateSchedule({
    plotPriceRupees: price,
    planYears: 3,
    downPaymentPercent: 20,
    biannualPercent: 0,
    bookingDate,
    scheduleVersion: 2,
  });

  assert(res4.rowCount === 37, `Case 4 expected 37 rows, got ${res4.rowCount}`);
  assert(res4.monthlyInstallmentCount === 35, `Case 4 expected 35 monthly, got ${res4.monthlyInstallmentCount}`);
  assert(res4.biannualInstallmentCount === 0, `Case 4 expected 0 bi-annual, got ${res4.biannualInstallmentCount}`);

  const monthlyRows4 = res4.rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows4.length === 35, `Expected 35 monthly rows, got ${monthlyRows4.length}`);
  for (let i = 0; i < 34; i++) {
    assert(monthlyRows4[i].amount === 51428.57, `Monthly row ${i + 1} expected 51428.57, got ${monthlyRows4[i].amount}`);
  }
  assert(monthlyRows4[34].amount === 51428.62, `Last monthly expected 51428.62, got ${monthlyRows4[34].amount}`);

  const sum4 = res4.rows.reduce((sum, r) => sum + r.amountPaisa, 0);
  assert(sum4 === 250000000, `Case 4 sum in paisa expected 250000000, got ${sum4}`);
  console.log('✓ Case 4 passed');

  // ─────────────────────────────────────────────────────────────
  // Case 5: 4 yr, 25% down, 0% bi
  // Rows: 49, Installments: 47, Bi-annual: 0
  // Down: 625,000. Monthly pool: 1,675,000. Installments: 35,638.29 for 46 rows, last 35,638.66. Possession: 200,000
  // ─────────────────────────────────────────────────────────────
  console.log('Running Case 5: 4 yr, 25% down, 0% bi...');
  const res5 = generateSchedule({
    plotPriceRupees: price,
    planYears: 4,
    downPaymentPercent: 25,
    biannualPercent: 0,
    bookingDate,
    scheduleVersion: 2,
  });

  assert(res5.rowCount === 49, `Case 5 expected 49 rows, got ${res5.rowCount}`);
  assert(res5.monthlyInstallmentCount === 47, `Case 5 expected 47 monthly, got ${res5.monthlyInstallmentCount}`);
  assert(res5.biannualInstallmentCount === 0, `Case 5 expected 0 bi-annual, got ${res5.biannualInstallmentCount}`);
  assert(res5.rows[0].amount === 625000, `Row 1 down expected 625000, got ${res5.rows[0].amount}`);
  assert(res5.rows[48].amount === 200000, `Row 49 possession expected 200000, got ${res5.rows[48].amount}`);

  const monthlyRows5 = res5.rows.filter((r) => r.feeType === FeeType.plot_installment);
  assert(monthlyRows5.length === 47, `Expected 47 monthly rows, got ${monthlyRows5.length}`);
  for (let i = 0; i < 46; i++) {
    assert(monthlyRows5[i].amount === 35638.29, `Monthly row ${i + 1} expected 35638.29, got ${monthlyRows5[i].amount}`);
  }
  assert(monthlyRows5[46].amount === 35638.66, `Last monthly expected 35638.66, got ${monthlyRows5[46].amount}`);

  const sum5 = res5.rows.reduce((sum, r) => sum + r.amountPaisa, 0);
  assert(sum5 === 250000000, `Case 5 sum in paisa expected 250000000, got ${sum5}`);
  console.log('✓ Case 5 passed');

  // ─────────────────────────────────────────────────────────────
  // Property Tests & Validation Errors (Section 11)
  // ─────────────────────────────────────────────────────────────
  console.log('Running Property Tests & Validation Checks...');

  // Invalid plan years (0, 6)
  let caughtPlanYear = false;
  try {
    validateInstallmentParams({ planYears: 0, downPaymentPercent: 25, biannualPercent: 28.8 });
  } catch (e: any) {
    if (e.response?.error === 'INVALID_PLAN_YEARS') caughtPlanYear = true;
  }
  assert(caughtPlanYear, 'Rejected planYears = 0');

  // Down payment below 10%
  let caughtMinDown = false;
  try {
    validateInstallmentParams({ planYears: 3, downPaymentPercent: 9.9, biannualPercent: 20 });
  } catch (e: any) {
    if (e.response?.error === 'DOWN_PAYMENT_BELOW_MINIMUM') caughtMinDown = true;
  }
  assert(caughtMinDown, 'Rejected down payment < 10%');

  // Sum exceeds 100%
  let caughtSumExceeded = false;
  try {
    validateInstallmentParams({ planYears: 3, downPaymentPercent: 50, biannualPercent: 45 }); // 50 + 45 + 8 = 103%
  } catch (e: any) {
    if (e.response?.error === 'PERCENTAGE_SUM_EXCEEDS_100') caughtSumExceeded = true;
  }
  assert(caughtSumExceeded, 'Rejected sum > 100%');

  // Monthly pool zero (50 + 42 + 8 = 100%)
  let caughtZeroMonthly = false;
  try {
    validateInstallmentParams({ planYears: 3, downPaymentPercent: 50, biannualPercent: 42 }); // monthly = 0%
  } catch (e: any) {
    if (e.response?.error === 'MONTHLY_POOL_ZERO_OR_NEGATIVE') caughtZeroMonthly = true;
  }
  assert(caughtZeroMonthly, 'Rejected monthly = 0%');

  // Decimal precision (> 2 decimals)
  let caughtDecimals = false;
  try {
    validateInstallmentParams({ planYears: 3, downPaymentPercent: 25.125, biannualPercent: 20 });
  } catch (e: any) {
    if (e.response?.error === 'INVALID_DOWNPAYMENT_PERCENT') caughtDecimals = true;
  }
  assert(caughtDecimals, 'Rejected > 2 decimals');

  // Valid 2 decimals (e.g. 28.75%)
  const validDec = validateInstallmentParams({ planYears: 3, downPaymentPercent: 25, biannualPercent: 28.75 });
  assert(validDec.biBp === 2875, `Expected biBp 2875, got ${validDec.biBp}`);
  assert(validDec.monthlyBp === 10000 - 2500 - 2875 - 800, 'Monthly Bp calculated correctly');

  // Dates: row 1 booking date, subsequent rows 1st of month with Dec -> Jan rollover
  const decBooking = new Date('2026-12-15T10:00:00.000Z');
  const resDec = generateSchedule({
    plotPriceRupees: price,
    planYears: 1,
    bookingDate: decBooking,
    scheduleVersion: 2,
  });
  const row2Due = resDec.rows[1].dueDate.toISOString();
  assert(row2Due.startsWith('2027-01-01'), `Row 2 after Dec booking expected 2027-01-01, got ${row2Due}`);

  console.log('✓ Property Tests and Validation Checks passed');
  console.log('\n===============================================================');
  console.log('ALL SECTION 5 REFERENCE VECTORS AND PROPERTY TESTS PASSED!');
  console.log('===============================================================\n');
}

runTests().catch((err) => {
  console.error('\nTest suite failed:', err);
  process.exit(1);
});
