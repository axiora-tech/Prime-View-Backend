import { FeeType, PaymentStatus } from '@prisma/client';
import { validateInstallmentParams, STANDARD_INSTALLMENT_PLAN } from './installment-validation';
export { STANDARD_INSTALLMENT_PLAN };

export interface ScheduleRow {
  seq: number;
  feeType: FeeType;
  label: string;
  installmentNumber: number | null;
  year: number;
  dueDate: Date;
  amountPaisa: number;
  amount: number;
  cumulativePaid: number;
  balance: number;
  status: PaymentStatus;
  paidAmount: number;
}

export interface ScheduleResult {
  rows: ScheduleRow[];
  rowCount: number;
  monthlyInstallmentCount: number;
  biannualInstallmentCount: number;
  numberOfInstallments: number;
}

export interface GenerateFixedScheduleOptions {
  plotPriceRupees: number;
  planYears: number; // 1, 2, 3, 4, or 5
  bookingDate: Date | string;
}

export interface GenerateScheduleOptions {
  plotPriceRupees: number;
  planYears: number; // 1, 2, 3, 4, or 5
  bookingDate: Date | string;
  scheduleVersion?: 1 | 2;
  downPaymentPercent?: number; // v2 only (default 25)
  biannualPercent?: number; // v2 only (default 28.8)
  downPaymentBp?: number; // v2 basis points alternative from stored plan
  biannualBp?: number; // v2 basis points alternative from stored plan
}

export function generateSchedule(options: GenerateScheduleOptions): ScheduleResult {
  const version = options.scheduleVersion ?? 2;

  if (version === 1) {
    return generateV1Schedule(options);
  }

  return generateV2Schedule(options);
}

/**
 * Legacy v1 fixed schedule generator (planYears * 12 rows, fixed 25% / 38.2% / 28.8% / remainder).
 * Kept unchanged for backward compatibility with existing legacy bookings.
 */
function generateV1Schedule(options: GenerateScheduleOptions): ScheduleResult {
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
  const bMonth = parseInt(parts.find((p) => p.type === 'month')!.value, 10); // 1-12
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

  return {
    rows: schedule,
    rowCount: totalRows,
    monthlyInstallmentCount: monthlyCount,
    biannualInstallmentCount: biannualCount,
    numberOfInstallments: monthlyCount + biannualCount,
  };
}

/**
 * v2 configurable schedule generator:
 * - Row count N = (planYears * 12) + 1
 * - Row 1 = Down payment (booking date)
 * - Row N = Possession (month offset 12 * planYears)
 * - Rows 2..N-1: if biBp > 0 and r % 6 === 0 -> Bi-Annual, else Monthly installment
 * - Precision integer arithmetic in paisa and basis points
 */
function generateV2Schedule(options: GenerateScheduleOptions): ScheduleResult {
  const { plotPriceRupees, planYears, bookingDate } = options;

  let downBp: number;
  let biBp: number;
  let possBp: number;
  let monthlyBp: number;

  if (options.downPaymentBp !== undefined && options.biannualBp !== undefined) {
    downBp = options.downPaymentBp;
    biBp = options.biannualBp;
    possBp = 800; // 8% fixed
    monthlyBp = 10000 - downBp - biBp - possBp;
    if (![1, 2, 3, 4, 5].includes(planYears)) {
      throw new Error('Invalid planYears: must be 1, 2, 3, 4, or 5');
    }
  } else {
    const validated = validateInstallmentParams({
      planYears,
      downPaymentPercent: options.downPaymentPercent ?? STANDARD_INSTALLMENT_PLAN.DOWN_PAYMENT_PERCENT,
      biannualPercent: options.biannualPercent ?? STANDARD_INSTALLMENT_PLAN.BIANNUAL_PERCENT,
    });
    downBp = validated.downBp;
    biBp = validated.biBp;
    possBp = validated.possBp;
    monthlyBp = validated.monthlyBp;
  }

  const pricePaisa = Math.round(plotPriceRupees * 100);
  const downpaymentPaisa = Math.floor((pricePaisa * downBp) / 10000);
  const biannualPoolPaisa = Math.floor((pricePaisa * biBp) / 10000);
  const possessionPaisa = Math.floor((pricePaisa * possBp) / 10000);
  const monthlyPoolPaisa = pricePaisa - downpaymentPaisa - biannualPoolPaisa - possessionPaisa;

  const totalRows = planYears * 12 + 1;
  const biannualCount = biBp > 0 ? planYears * 2 : 0;
  const monthlyCount = totalRows - 2 - biannualCount;

  const baseMonthlyPaisa = Math.floor(monthlyPoolPaisa / monthlyCount);
  const lastMonthlyPaisa = monthlyPoolPaisa - baseMonthlyPaisa * (monthlyCount - 1);

  const baseBiannualPaisa = biannualCount > 0 ? Math.floor(biannualPoolPaisa / biannualCount) : 0;
  const lastBiannualPaisa = biannualCount > 0 ? biannualPoolPaisa - baseBiannualPaisa * (biannualCount - 1) : 0;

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
  const bMonth = parseInt(parts.find((p) => p.type === 'month')!.value, 10); // 1-12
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
      } else if (biBp > 0 && r % 6 === 0) {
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

  return {
    rows: schedule,
    rowCount: totalRows,
    monthlyInstallmentCount: monthlyCount,
    biannualInstallmentCount: biannualCount,
    numberOfInstallments: monthlyCount + biannualCount,
  };
}

/**
 * Backward-compatible helper returning ScheduleRow[] (delegates to generateSchedule v1 by default).
 */
export function generateFixedSchedule(options: GenerateFixedScheduleOptions): ScheduleRow[] {
  return generateSchedule({ ...options, scheduleVersion: 1 }).rows;
}