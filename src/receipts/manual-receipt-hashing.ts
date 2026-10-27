import * as crypto from 'crypto';
import { computeReceiptHmac, timingSafeCompare } from './receipts.service';

export interface ManualReceiptCanonicalParams {
  slipNumber: string;
  receiptDate: Date | string;
  paymentMode: string;
  bankName?: string | null;
  transactionReference?: string | null;
  depositDate?: Date | string | null;
  memberName: string;
  fatherOrHusbandName?: string | null;
  cnic?: string | null;
  membershipNumber?: string | null;
  bookingOrFileNumber?: string | null;
  plotNumber?: string | null;
  blockName?: string | null;
  plotSize?: string | null;
  plotType?: string | null;
  paymentCategory: string;
  otherCategoryLabel?: string | null;
  membershipPlan?: string | null;
  onAccountOf: string;
  amount: number;
  amountInWords: string;
  issuedByAdminId: string;
  issuedByName: string;
  issuedAt: Date | string;
}

/**
 * Length-prefixed encoding for every value so delimiter characters ('|', '=', newlines)
 * inside user free-text fields can NEVER mutate the canonical field boundaries.
 */
export function encodeCanonicalField(val: any): string {
  if (val === null || val === undefined) {
    return '0:';
  }
  if (val instanceof Date) {
    const iso = val.toISOString();
    return `${Buffer.byteLength(iso, 'utf8')}:${iso}`;
  }
  const str = String(val).trim();
  if (str === '') {
    return '0:';
  }
  const bytes = Buffer.byteLength(str, 'utf8');
  return `${bytes}:${str}`;
}

export function formatCanonicalDateOnly(date: Date | string | null | undefined): string {
  if (!date) return '0:';
  if (date instanceof Date) {
    const d = date.toISOString().split('T')[0];
    return `${Buffer.byteLength(d, 'utf8')}:${d}`;
  }
  const s = String(date).trim().split('T')[0];
  if (!s) return '0:';
  return `${Buffer.byteLength(s, 'utf8')}:${s}`;
}

export function formatCanonicalTimestamp(d: Date | string | null | undefined): string {
  if (!d) return '0:';
  if (d instanceof Date) {
    const iso = d.toISOString();
    return `${Buffer.byteLength(iso, 'utf8')}:${iso}`;
  }
  const s = String(d).trim();
  if (!s) return '0:';
  return `${Buffer.byteLength(s, 'utf8')}:${s}`;
}

/**
 * Builds the canonical string for a standalone Manual Payment Receipt.
 * Encodes all printed fields + slip number, issuer id/name, issuedAt, and amount in paisa.
 * Status is intentionally excluded so cancelling does not invalidate the original issue integrity.
 */
export function buildManualReceiptCanonicalString(params: ManualReceiptCanonicalParams): string {
  const amountNum = Math.round(Number(params.amount) || 0);
  const amountPaisa = (amountNum * 100).toString();

  const entries: [string, string][] = [
    ['v', '1'],
    ['type', 'manual_payment_receipt'],
    ['slipNumber', encodeCanonicalField(params.slipNumber)],
    ['receiptDate', formatCanonicalDateOnly(params.receiptDate)],
    ['paymentMode', encodeCanonicalField(params.paymentMode)],
    ['bankName', encodeCanonicalField(params.bankName)],
    ['transactionReference', encodeCanonicalField(params.transactionReference)],
    ['depositDate', formatCanonicalDateOnly(params.depositDate)],
    ['memberName', encodeCanonicalField(params.memberName)],
    ['fatherOrHusbandName', encodeCanonicalField(params.fatherOrHusbandName)],
    ['cnic', encodeCanonicalField(params.cnic)],
    ['membershipNumber', encodeCanonicalField(params.membershipNumber)],
    ['bookingOrFileNumber', encodeCanonicalField(params.bookingOrFileNumber)],
    ['plotNumber', encodeCanonicalField(params.plotNumber)],
    ['blockName', encodeCanonicalField(params.blockName)],
    ['plotSize', encodeCanonicalField(params.plotSize)],
    ['plotType', encodeCanonicalField(params.plotType)],
    ['paymentCategory', encodeCanonicalField(params.paymentCategory)],
    ['otherCategoryLabel', encodeCanonicalField(params.otherCategoryLabel)],
    ['membershipPlan', encodeCanonicalField(params.membershipPlan)],
    ['onAccountOf', encodeCanonicalField(params.onAccountOf)],
    ['amount', encodeCanonicalField(amountNum)],
    ['amountPaisa', encodeCanonicalField(amountPaisa)],
    ['amountInWords', encodeCanonicalField(params.amountInWords)],
    ['issuedByAdminId', encodeCanonicalField(params.issuedByAdminId)],
    ['issuedByName', encodeCanonicalField(params.issuedByName)],
    ['issuedAt', formatCanonicalTimestamp(params.issuedAt)],
  ];

  return entries.map(([key, encodedVal]) => `${key}=${encodedVal}`).join('|');
}

/**
 * Generate official security hash in the PV-SEC-XXXX-XXXX-NNNN format.
 */
export function generateSecurityHash(): string {
  const hexA = crypto.randomBytes(2).toString('hex').toUpperCase();
  const hexB = crypto.randomBytes(2).toString('hex').toUpperCase();
  const nnnn = Math.floor(1000 + Math.random() * 9000).toString();
  return `PV-SEC-${hexA}-${hexB}-${nnnn}`;
}

export { computeReceiptHmac, timingSafeCompare };
