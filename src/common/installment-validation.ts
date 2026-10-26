import { BadRequestException, ForbiddenException } from '@nestjs/common';

export interface ValidatedBasisPoints {
  downBp: number;
  biBp: number;
  possBp: number;
  monthlyBp: number;
}

export interface ValidateInstallmentOptions {
  planYears: number;
  downPaymentPercent: number;
  biannualPercent: number;
}

function hasAtMostTwoDecimals(val: number): boolean {
  return Number.isFinite(val) && Math.round(val * 100) === Number((val * 100).toFixed(6));
}

export function validateInstallmentParams(options: ValidateInstallmentOptions): ValidatedBasisPoints {
  const { planYears, downPaymentPercent, biannualPercent } = options;

  if (![1, 2, 3, 4, 5].includes(planYears)) {
    throw new BadRequestException({
      error: 'INVALID_PLAN_YEARS',
      message: 'Plan length must be 1, 2, 3, 4, or 5 years.',
    });
  }

  if (
    typeof downPaymentPercent !== 'number' ||
    !Number.isFinite(downPaymentPercent) ||
    downPaymentPercent < 0 ||
    !hasAtMostTwoDecimals(downPaymentPercent)
  ) {
    throw new BadRequestException({
      error: 'INVALID_DOWNPAYMENT_PERCENT',
      message: 'Down payment percentage must be a non-negative number with at most 2 decimal places.',
    });
  }

  if (downPaymentPercent < 10) {
    throw new BadRequestException({
      error: 'DOWN_PAYMENT_BELOW_MINIMUM',
      message: 'Down payment must be at least 10%.',
    });
  }

  if (
    typeof biannualPercent !== 'number' ||
    !Number.isFinite(biannualPercent) ||
    biannualPercent < 0 ||
    !hasAtMostTwoDecimals(biannualPercent)
  ) {
    throw new BadRequestException({
      error: 'INVALID_BIANNUAL_PERCENT',
      message: 'Bi-annual percentage must be a non-negative number with at most 2 decimal places.',
    });
  }

  const downBp = Math.round(downPaymentPercent * 100);
  const biBp = Math.round(biannualPercent * 100);
  const possBp = 800; // 8% fixed

  if (downBp + biBp + possBp > 10000) {
    throw new BadRequestException({
      error: 'PERCENTAGE_SUM_EXCEEDS_100',
      message: 'The sum of down payment, bi-annual, and possession percentages exceeds 100%.',
    });
  }

  const monthlyBp = 10000 - downBp - biBp - possBp;
  if (monthlyBp <= 0) {
    throw new BadRequestException({
      error: 'MONTHLY_POOL_ZERO_OR_NEGATIVE',
      message: 'Monthly pool must be greater than 0% on an installment plan.',
    });
  }

  return {
    downBp,
    biBp,
    possBp,
    monthlyBp,
  };
}

export const STANDARD_INSTALLMENT_PLAN = {
  DOWN_PAYMENT_PERCENT: 25,
  BIANNUAL_PERCENT: 28.8,
  POSSESSION_PERCENT: 8,
  MONTHLY_PERCENT: 38.2,
  DOWN_PAYMENT_BP: 2500,
  BIANNUAL_BP: 2880,
  POSSESSION_BP: 800,
  MONTHLY_BP: 3820,
} as const;

export function assertAuthorizedForCustomPercentages(
  session: any,
  downPaymentPercent?: number,
  biannualPercent?: number,
): void {
  if (!session) return;
  const isSuperAdmin = session.role === 'super_admin';
  const hasCustomDown =
    downPaymentPercent !== undefined &&
    downPaymentPercent !== null &&
    Number(downPaymentPercent) !== STANDARD_INSTALLMENT_PLAN.DOWN_PAYMENT_PERCENT;
  const hasCustomBi =
    biannualPercent !== undefined &&
    biannualPercent !== null &&
    Number(biannualPercent) !== STANDARD_INSTALLMENT_PLAN.BIANNUAL_PERCENT;

  if (!isSuperAdmin && (hasCustomDown || hasCustomBi)) {
    throw new ForbiddenException({
      error: 'CUSTOM_PERCENTAGES_SUPER_ADMIN_ONLY',
      message:
        'Only Super Admin can customize installment percentages. Sub-admins must use the standard 25% down payment and 28.8% bi-annual rates.',
    });
  }
}

