import { FeeType, PaymentStatus } from '@prisma/client';
import { generateFixedSchedule, generateSchedule, ScheduleRow } from '../../src/common/schedule-calculator';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`[REGRESSION FAIL] ${msg}`);
  }
}

/**
 * Exact baseline implementation of generateFixedSchedule extracted verbatim from old commit:
 * git show 1ec0ddb:src/common/schedule-calculator.ts
 */
export function baselineV1Generator(options: {
  plotPriceRupees: number;
  planYears: number;
  bookingDate: Date | string;
}): ScheduleRow[] {
  const { plotPriceRupees, planYears, bookingDate } = options;

  if (![1, 2, 3, 4, 5].includes(planYears)) {
    throw new Error('Invalid planYears: must be 1, 2, 3, 4, or 5');
  }

  const pricePaisa = Math.round(plotPriceRupees * 100);
  const downpaymentPaisa = Math.floor((pricePaisa * 250) / 1000);
  const monthlyPoolPaisa = Math.floor((pricePaisa * 382) / 1000);
  const biannualPoolPaisa = Math.floor((pricePaisa * 288) / 1000);
  const possessionPaisa = pricePaisa - (downpaymentPaisa + monthlyPoolPaisa + biannualPoolPaisa);

  const totalRows = planYears * 12;
  const biannualCount = planYears * 2;
  const monthlyCount = totalRows - 1 - biannualCount - 1;

  const baseMonthlyPaisa = Math.floor(monthlyPoolPaisa / monthlyCount);
  const lastMonthlyPaisa = monthlyPoolPaisa - baseMonthlyPaisa * (monthlyCount - 1);

  const baseBiannualPaisa = Math.floor(biannualPoolPaisa / biannualCount);
  const lastBiannualPaisa = biannualPoolPaisa - baseBiannualPaisa * (biannualCount - 1);

  // Parse booking date in Asia/Karachi (UTC+5)
  const bDate = typeof bookingDate === 'string' ? new Date(bookingDate) : bookingDate;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(bDate);
  const bYear = parseInt(parts.find((p) => p.type === 'year')!.value, 10);
  const bMonth = parseInt(parts.find((p) => p.type === 'month')!.value, 10);
  const bDay = parseInt(parts.find((p) => p.type === 'day')!.value, 10);

  const makeUtcNoonDate = (y: number, m: number, d: number) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return new Date(`${y}-${pad(m)}-${pad(d)}T12:00:00.000Z`);
  };

  const schedule: ScheduleRow[] = [];
  let cumulativePaisa = 0;
  let monthlyIdx = 0;
  let biannualIdx = 0;

  for (let r = 1; r <= totalRows; r++) {
    let feeType: FeeType;
    let label: string;
    let installmentNumber: number | null = null;
    let amountPaisa = 0;
    let dueDate: Date;
    const billYear = r === 1 ? 0 : Math.ceil((r - 1) / 12);

    if (r === 1) {
      feeType = FeeType.plot_downpayment;
      label = 'Down payment';
      installmentNumber = 0;
      amountPaisa = downpaymentPaisa;
      dueDate = makeUtcNoonDate(bYear, bMonth, bDay);
    } else {
      const totalMonths = (bMonth - 1) + (r - 1);
      const curYear = bYear + Math.floor(totalMonths / 12);
      const curMonth = (totalMonths % 12) + 1;
      dueDate = makeUtcNoonDate(curYear, curMonth, 1);

      if (r === totalRows) {
        feeType = FeeType.plot_possession;
        label = 'Possession';
        installmentNumber = null;
        amountPaisa = possessionPaisa;
      } else if (r === totalRows - 1 || r % 6 === 0) {
        biannualIdx++;
        feeType = FeeType.plot_biannual;
        label = `Bi-Annual #${biannualIdx}`;
        installmentNumber = biannualIdx;
        amountPaisa = (biannualIdx === biannualCount) ? lastBiannualPaisa : baseBiannualPaisa;
      } else {
        monthlyIdx++;
        feeType = FeeType.plot_installment;
        label = 'Monthly installment';
        installmentNumber = monthlyIdx;
        amountPaisa = (monthlyIdx === monthlyCount) ? lastMonthlyPaisa : baseMonthlyPaisa;
      }
    }

    cumulativePaisa += amountPaisa;
    schedule.push({
      seq: r,
      feeType,
      label,
      installmentNumber,
      year: billYear,
      dueDate,
      amountPaisa,
      amount: amountPaisa / 100,
      cumulativePaid: cumulativePaisa / 100,
      balance: (pricePaisa - cumulativePaisa) / 100,
      status: r === 1 ? PaymentStatus.paid : PaymentStatus.pending,
      paidAmount: r === 1 ? downpaymentPaisa / 100 : 0,
    });
  }

  return schedule;
}

function runRegressionSuite() {
  console.log('===============================================================');
  console.log('RUNNING V1 REGRESSION TEST SUITE (1 TO 5 YEARS, 3 TEST PRICES)');
  console.log('BASELINE COMMIT: 1ec0ddb:src/common/schedule-calculator.ts');
  console.log('===============================================================\n');

  const prices = [2500000, 4800000, 9000000]; // 5 Marla, 10 Marla, 1 Kanal
  const bookingDates = [
    new Date('2026-10-26T10:00:00.000Z'),
    new Date('2026-12-31T23:59:00.000Z'),
  ];

  let testCount = 0;

  for (const price of prices) {
    for (let years = 1; years <= 5; years++) {
      for (const bookingDate of bookingDates) {
        testCount++;
        const expected = baselineV1Generator({
          plotPriceRupees: price,
          planYears: years,
          bookingDate,
        });

        // 1. Test generateFixedSchedule
        const actualFixed = generateFixedSchedule({
          plotPriceRupees: price,
          planYears: years,
          bookingDate,
        });

        // 2. Test generateSchedule({ scheduleVersion: 1 })
        const actualVersioned = generateSchedule({
          plotPriceRupees: price,
          planYears: years,
          bookingDate,
          scheduleVersion: 1,
        });

        assert(
          actualFixed.length === expected.length,
          `Length mismatch for ${years}y at PKR ${price}: expected ${expected.length}, got ${actualFixed.length}`
        );
        assert(
          actualVersioned.rows.length === expected.length,
          `Length mismatch for v1 versioned ${years}y at PKR ${price}`
        );
        assert(
          actualVersioned.rowCount === expected.length,
          `rowCount mismatch for v1 versioned ${years}y at PKR ${price}`
        );

        for (let i = 0; i < expected.length; i++) {
          const exp = expected[i];
          const actFixed = actualFixed[i];
          const actVer = actualVersioned.rows[i];

          // Check every single property
          assert(actFixed.seq === exp.seq, `Row ${i} seq mismatch`);
          assert(actFixed.feeType === exp.feeType, `Row ${i} feeType mismatch`);
          assert(actFixed.label === exp.label, `Row ${i} label mismatch`);
          assert(actFixed.installmentNumber === exp.installmentNumber, `Row ${i} installmentNumber mismatch`);
          assert(actFixed.year === exp.year, `Row ${i} year mismatch`);
          assert(actFixed.dueDate.toISOString() === exp.dueDate.toISOString(), `Row ${i} dueDate mismatch`);
          assert(actFixed.amountPaisa === exp.amountPaisa, `Row ${i} amountPaisa mismatch`);
          assert(actFixed.amount === exp.amount, `Row ${i} amount mismatch`);
          assert(actFixed.cumulativePaid === exp.cumulativePaid, `Row ${i} cumulativePaid mismatch`);
          assert(actFixed.balance === exp.balance, `Row ${i} balance mismatch`);
          assert(actFixed.status === exp.status, `Row ${i} status mismatch`);
          assert(actFixed.paidAmount === exp.paidAmount, `Row ${i} paidAmount mismatch`);

          // Check actVer
          assert(actVer.amountPaisa === exp.amountPaisa, `Row ${i} actVer amountPaisa mismatch`);
          assert(actVer.dueDate.toISOString() === exp.dueDate.toISOString(), `Row ${i} actVer dueDate mismatch`);
        }
      }
    }
  }

  console.log(`✓ Passed ${testCount} regression matrix runs with 100% exact parity to commit 1ec0ddb!\n`);
}

runRegressionSuite();
