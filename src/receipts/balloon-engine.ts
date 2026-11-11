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
}

export interface BalloonResult {
  allocations: Allocation[];
  fullyCovered: number[];
  partial: { installmentNumber: number; amountApplied: number } | null;
  before: PaymentRecordRow[];
  after: PaymentRecordRow[];
  error?: string;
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
  let partial: { installmentNumber: number; amountApplied: number } | null = null;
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
      if (newPaidPaisa >= amountPaisa) {
        row.status = 'paid';
        allocations.push({
          paymentRecordId: row.id,
          amountApplied: appliedPkr,
          allocationType: 'full',
        });
        if (row.installmentNumber != null) {
          fullyCovered.push(row.installmentNumber);
        }
      } else {
        row.status = 'partially_paid';
        allocations.push({
          paymentRecordId: row.id,
          amountApplied: appliedPkr,
          allocationType: 'partial',
        });
        if (row.installmentNumber != null) {
          partial = {
            installmentNumber: row.installmentNumber,
            amountApplied: appliedPkr,
          };
        }
      }
    }
    
    // Convert Dates back since JSON.parse(JSON.stringify) turned them into strings
    if (typeof row.dueDate === 'string') {
      row.dueDate = new Date(row.dueDate);
    }
  }

  return {
    allocations,
    fullyCovered,
    partial,
    before: sortedRows, // Return the sorted original as "before"
    after,
  };
}
