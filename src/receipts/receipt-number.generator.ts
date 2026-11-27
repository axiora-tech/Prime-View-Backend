import * as crypto from 'crypto';
import { ServiceUnavailableException } from '@nestjs/common';

/**
 * High-entropy Base32 alphabet (32 characters):
 * ABCDEFGHJKLMNPQRSTUVWXYZ23456789
 * Excludes easily confusable characters (I, O, 0, 1) to eliminate human transcription errors.
 */
export const SLIP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const SLIP_SERIAL_LENGTH = 10;

/**
 * Generate a cryptographically secure random serial of length 10 using crypto.randomInt.
 * Math.random() is strictly prohibited.
 */
export function generateReceiptSerial(): string {
  let serial = '';
  for (let i = 0; i < SLIP_SERIAL_LENGTH; i++) {
    const idx = crypto.randomInt(0, SLIP_ALPHABET.length);
    serial += SLIP_ALPHABET[idx];
  }
  return serial;
}

/**
 * Generate an official slip number formatted as: PV-SLIP-{year}-{serial}
 * e.g. PV-SLIP-2026-K7M4Q9X2R8
 */
export function generateSlipNumber(year: number | string = new Date().getFullYear()): string {
  const serial = generateReceiptSerial();
  return `PV-SLIP-${year}-${serial}`;
}

export interface ReserveOfficialSlipNumberOptions {
  receiptId?: string;
  year?: number | string;
  formatVersion?: number;
  maxAttempts?: number;
}

export interface ReservedSlipNumber {
  slipNumber: string;
  reservationId: string;
  formatVersion: number;
}

/**
 * Centrally reserve an official receipt number inside an active transaction.
 * 
 * Guarantees:
 * 1. Global uniqueness across all receipt types (ReceiptSubmission, ManualReceipt, ReceiptNumberReservation).
 * 2. Concurrency safety via transaction-scoped PostgreSQL advisory lock:
 *    SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))
 * 3. Database uniqueness constraints on ReceiptNumberReservation.slipNumber.
 * 4. Collision retry loop (default 5 attempts) before throwing 503 Service Unavailable.
 * 5. Returns the reserved slipNumber and reservationId for immediate binding and subsequent commit.
 */
export async function reserveOfficialSlipNumber(
  tx: any,
  options: ReserveOfficialSlipNumberOptions = {}
): Promise<ReservedSlipNumber> {
  // Acquire transaction-scoped advisory lock to prevent concurrent slip allocation races
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))`;

  const formatVersion = options.formatVersion ?? Number(process.env.RECEIPT_NUMBER_FORMAT_VERSION || '2');
  const year = options.year ?? new Date().getFullYear();
  const maxAttempts = options.maxAttempts ?? 5;

  let slipNumber: string | null = null;
  let reservationId: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = formatVersion === 2
      ? generateSlipNumber(year)
      : `PV-SLIP-${year}-${Math.floor(1000 + Math.random() * 9000)}`;

    // Cross-table collision check against existing ReceiptSubmissions, ManualReceipts, and active/consumed Reservations
    const inSubmissions = await tx.receiptSubmission.findUnique({
      where: { slipNumber: candidate },
      select: { id: true },
    });
    const inManual = await tx.manualReceipt.findUnique({
      where: { slipNumber: candidate },
      select: { id: true },
    });
    const inReservations =
      typeof (tx.receiptNumberReservation as any)?.findFirst === 'function'
        ? await tx.receiptNumberReservation.findFirst({
            where: { slipNumber: { equals: candidate, mode: 'insensitive' } },
            select: { id: true, slipNumber: true },
          })
        : null;

    if (inSubmissions || inManual || inReservations) {
      if (attempt === maxAttempts) {
        throw new ServiceUnavailableException({
          error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
          message: `Unable to reserve a unique slip number after ${maxAttempts} attempts. Please retry.`,
        });
      }
      continue;
    }

    try {
      const resRow = await tx.receiptNumberReservation.create({
        data: {
          slipNumber: candidate,
          status: 'RESERVED',
          receiptId: options.receiptId,
        },
      });
      slipNumber = candidate;
      reservationId = resRow.id;
      break;
    } catch (resErr: any) {
      if (resErr.code === 'P2002' || resErr.message?.includes('unique') || resErr.message?.includes('duplicate key')) {
        if (attempt === maxAttempts) {
          throw new ServiceUnavailableException({
            error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
            message: `Unable to reserve a unique slip number after ${maxAttempts} attempts. Please retry.`,
          });
        }
        continue;
      }
      throw resErr;
    }
  }

  if (!slipNumber || !reservationId) {
    throw new ServiceUnavailableException({
      error: 'SLIP_NUMBER_RESERVATION_FAILED',
      message: 'Failed to reserve an official slip number.',
    });
  }

  return { slipNumber, reservationId, formatVersion };
}

/**
 * Mark a previously reserved receipt number as permanently consumed/committed upon successful receipt insertion.
 */
export async function commitOfficialSlipNumber(
  tx: any,
  reservationId: string,
  receiptId?: string
): Promise<void> {
  if (!reservationId) return;
  try {
    await tx.receiptNumberReservation.update({
      where: { id: reservationId },
      data: {
        status: 'CONSUMED',
        ...(receiptId ? { receiptId } : {}),
      },
    });
  } catch (err) {
    // If updating reservation record fails, log warning; receipt itself is already committed
    console.warn(`[ReceiptReservation] Failed to mark reservation ${reservationId} as CONSUMED:`, err);
  }
}
