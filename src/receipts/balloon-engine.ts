export interface PaymentRecordRow {
  id: string;
  feeType?: string;
  installmentNumber: number | null;
  dueDate: Date | null;
  amount: number; // PKR (up to 2 decimal places / paisa)
  paidAmount: number; // PKR (up to 2 decimal places / paisa)
  status: string;
}

export interface Allocation {
  paymentRecordId: string;
  amountApplied: number; // PKR rounded to 2 decimal places
  allocationType: 'full' | 'partial';
  feeType?: string;
  installmentNumber?: number | null;
  identifier: string; // e.g. "Installment1", "Bi-annual1"
  label: string; // e.g. "Installment #1", "Bi-Annual #1"
}

export interface CoveredObligation {
  paymentRecordId: string;
  feeType: string;
  installmentNumber: number | null;
  identifier: string; // e.g. "Installment1", "Bi-annual1"
  label: string; // e.g. "Installment #1", "Bi-Annual #1"
  amountApplied: number;
  allocationType: 'full' | 'partial';
}

export interface BalloonResult {
  allocations: Allocation[];
  fullyCovered: number[];
  coveredObligations: CoveredObligation[];
  coveredIdentifiers: string[];
  onAccountOf: string;
  partial: {
    feeType?: string;
    installmentNumber: number | null;
    identifier?: string;
    label?: string;
    amountApplied: number;
  } | null;
  before: PaymentRecordRow[];
  after: PaymentRecordRow[];
  error?: string;
}

export function getObligationIdentifier(row: { feeType?: string; installmentNumber?: number | null }): { identifier: string; label: string } {
  const feeType = (row.feeType || '').toLowerCase();
  const num = row.installmentNumber;

  if (feeType === 'plot_biannual' || feeType.includes('biannual') || feeType.includes('bi_annual')) {
    const n = num ?? 1;
    return {
      identifier: `Bi-annual${n}`,
      label: `Bi-Annual #${n}`,
    };
  }
  if (feeType === 'plot_downpayment' || feeType.includes('downpayment')) {
    return {
      identifier: 'Downpayment',
      label: 'Down Payment',
    };
  }
  if (feeType === 'plot_possession' || feeType.includes('possession')) {
    return {
      identifier: 'Possession',
      label: 'Possession',
    };
  }
  if (feeType === 'plot_one_time') {
    return {
      identifier: 'FullPayment',
      label: 'Full Payment',
    };
  }
  // Default: monthly installment
  const n = num ?? 1;
  return {
    identifier: `Installment${n}`,
    label: `Installment #${n}`,
  };
}

function toPaisa(amountPkr: number): number {
  return Math.round((Number(amountPkr) || 0) * 100);
}

function fromPaisa(paisa: number): number {
  return Math.round(paisa) / 100;
}

export function allocateBalloon(amountPkr: number, rows: PaymentRecordRow[]): BalloonResult {
  // Sort rows identically to schedule waterfall: downpayment first, possession last, then dueDate, then installmentNumber
  const sortedRows = [...rows].sort((a, b) => {
    if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
    if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
    if (a.feeType === 'plot_possession' && b.feeType !== 'plot_possession') return 1;
    if (b.feeType === 'plot_possession' && a.feeType !== 'plot_possession') return -1;
    const timeA = a.dueDate ? a.dueDate.getTime() : 0;
    const timeB = b.dueDate ? b.dueDate.getTime() : 0;
    if (timeA !== timeB) return timeA - timeB;
    return (a.installmentNumber || 0) - (b.installmentNumber || 0);
  });

  const allocations: Allocation[] = [];
  const fullyCovered: number[] = [];
  const coveredObligations: CoveredObligation[] = [];
  const coveredIdentifiers: string[] = [];
  let partial: {
    feeType?: string;
    installmentNumber: number | null;
    identifier?: string;
    label?: string;
    amountApplied: number;
  } | null = null;
  const after: PaymentRecordRow[] = JSON.parse(JSON.stringify(sortedRows)); // Deep copy to avoid mutating inputs

  let remainingPaisa = toPaisa(amountPkr);
  const enteredAmountPkr = fromPaisa(remainingPaisa);
  let totalOutstandingPaisa = 0;
  let firstOutstandingPaisa = 0;
  let firstFound = false;

  for (const row of after) {
    const outstandingPaisa = Math.max(0, toPaisa(row.amount) - toPaisa(row.paidAmount));
    if (outstandingPaisa > 0) {
      totalOutstandingPaisa += outstandingPaisa;
      if (!firstFound) {
        firstOutstandingPaisa = outstandingPaisa;
        firstFound = true;
      }
    }
  }

  // Enforce D6: amount < next outstanding -> error.
  if (remainingPaisa < firstOutstandingPaisa) {
    const firstOutstandingPkr = fromPaisa(firstOutstandingPaisa);
    return {
      allocations: [],
      fullyCovered: [],
      coveredObligations: [],
      coveredIdentifiers: [],
      onAccountOf: '',
      partial: null,
      before: rows,
      after: rows,
      error: `Balloon payment (${enteredAmountPkr}) cannot be less than the next outstanding installment (${firstOutstandingPkr}).`,
    };
  }

  // Enforce D7: amount > total outstanding -> error + max allowed.
  if (remainingPaisa > totalOutstandingPaisa) {
    const totalOutstandingPkr = fromPaisa(totalOutstandingPaisa);
    return {
      allocations: [],
      fullyCovered: [],
      coveredObligations: [],
      coveredIdentifiers: [],
      onAccountOf: '',
      partial: null,
      before: rows,
      after: rows,
      error: `Balloon payment (${enteredAmountPkr}) exceeds the total outstanding balance (${totalOutstandingPkr}). Maximum allowed is ${totalOutstandingPkr}.`,
    };
  }

  for (let i = 0; i < after.length; i++) {
    const row = after[i];
    const amountPaisa = toPaisa(row.amount);
    const paidPaisa = toPaisa(row.paidAmount);
    const outstandingPaisa = Math.max(0, amountPaisa - paidPaisa);

    if (outstandingPaisa > 0 && remainingPaisa > 0) {
      const appliedPaisa = Math.min(remainingPaisa, outstandingPaisa);
      remainingPaisa -= appliedPaisa;

      const appliedPkr = fromPaisa(appliedPaisa);
      const newPaidPaisa = paidPaisa + appliedPaisa;
      row.paidAmount = fromPaisa(newPaidPaisa);

      const isFull = newPaidPaisa >= amountPaisa;
      const allocType: 'full' | 'partial' = isFull ? 'full' : 'partial';
      const { identifier, label } = getObligationIdentifier(row);

      allocations.push({
        paymentRecordId: row.id,
        amountApplied: appliedPkr,
        allocationType: allocType,
        feeType: row.feeType,
        installmentNumber: row.installmentNumber,
        identifier,
        label,
      });

      coveredObligations.push({
        paymentRecordId: row.id,
        feeType: row.feeType || 'plot_installment',
        installmentNumber: row.installmentNumber,
        identifier,
        label,
        amountApplied: appliedPkr,
        allocationType: allocType,
      });

      coveredIdentifiers.push(identifier);

      if (isFull) {
        row.status = 'paid';
        // Only monthly installments are added to fullyCovered numbers to prevent Bi-Annual #1 from contaminating installment numbers
        if (row.feeType === 'plot_installment' && row.installmentNumber != null) {
          fullyCovered.push(row.installmentNumber);
        }
      } else {
        row.status = 'partially_paid';
        partial = {
          feeType: row.feeType,
          installmentNumber: row.installmentNumber,
          identifier,
          label,
          amountApplied: appliedPkr,
        };
      }
    }

    // Convert Dates back since JSON.parse(JSON.stringify) turned them into strings
    if (typeof row.dueDate === 'string') {
      row.dueDate = new Date(row.dueDate);
    }
  }

  const onAccountOf = coveredIdentifiers.join(', ');

  return {
    allocations,
    fullyCovered,
    coveredObligations,
    coveredIdentifiers,
    onAccountOf,
    partial,
    before: sortedRows, // Return the sorted original as "before"
    after,
  };
}
