import * as crypto from 'crypto';
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';

/**
 * High-entropy Base32 alphabet (32 characters):
 * ABCDEFGHJKLMNPQRSTUVWXYZ23456789
 * Excludes easily confusable characters (I, O, 0, 1) to eliminate human transcription errors.
 */
export const SLIP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const SLIP_SERIAL_LENGTH = 10;
export const SLIP_NUMBER_FORMAT_VERSION = 2;

/**
 * Allowed characters for custom receipt numbers:
 * Alphanumeric, hyphen, underscore, slash, dot, hash, and space.
 * Max 60 characters, min 1 character.
 */
export const VALID_CUSTOM_SLIP_REGEX = /^[A-Za-z0-9\-_./# ]+$/;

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

/**
 * Validates and normalizes an admin-provided custom receipt number.
 * 
 * Rules:
 * - Trims leading and trailing whitespace.
 * - Must not be empty.
 * - Length between 1 and 60 characters.
 * - Allowed characters: [A-Za-z0-9-_./# ]
 * - Preserves leading zeros (e.g. "00145" stays "00145").
 * - Preserves original casing for display.
 * - Returns normalized lowercase comparison key for case-insensitive collision checks.
 */
export function validateCustomReceiptNumber(input?: string): { display: string; normalized: string } {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    throw new BadRequestException({
      error: 'INVALID_SLIP_NUMBER',
      message: 'Receipt number cannot be blank.',
    });
  }

  if (trimmed.length < 1 || trimmed.length > 60) {
    throw new BadRequestException({
      error: 'INVALID_SLIP_NUMBER',
      message: 'Receipt number must be between 1 and 60 characters.',
    });
  }

  if (!VALID_CUSTOM_SLIP_REGEX.test(trimmed)) {
    throw new BadRequestException({
      error: 'INVALID_SLIP_NUMBER',
      message: 'Receipt number contains invalid characters. Only letters, numbers, hyphens, underscores, slashes, hashes, dots, and spaces are allowed.',
    });
  }

  return {
    display: trimmed,
    normalized: trimmed.toLowerCase(),
  };
}

export type ReceiptNumberMode = 'AUTO' | 'CUSTOM';

export interface ReserveOfficialSlipNumberOptions {
  mode?: ReceiptNumberMode;
  customSlipNumber?: string;
  receiptId?: string;
  year?: number | string;
  formatVersion?: number;
  maxAttempts?: number;
  context?: string;
}

export interface ReservedSlipNumber {
  slipNumber: string;
  reservationId: string;
  formatVersion: number;
}

/**
 * Centrally reserve an official receipt number inside an active transaction.
 * Supports both CUSTOM (admin-supplied) and AUTO (system-generated) modes.
 * 
 * Guarantees:
 * 1. Global uniqueness across all receipt types (ReceiptSubmission, ManualReceipt, ReceiptNumberReservation).
 * 2. Concurrency safety via transaction-scoped PostgreSQL advisory lock:
 *    SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))
 * 3. Database uniqueness constraints on ReceiptNumberReservation.slipNumber and functional normalized index.
 * 4. In CUSTOM mode: validates format, checks collisions case-insensitively, rejects with HTTP 409 Conflict if taken.
 * 5. In AUTO mode: generates candidate, checks collisions, retries up to maxAttempts (default 5).
 * 6. Returns the reserved slipNumber, reservationId, and formatVersion.
 */
export async function reserveOfficialSlipNumber(
  tx: any,
  options: ReserveOfficialSlipNumberOptions = {}
): Promise<ReservedSlipNumber> {
  // 1. Acquire transaction-scoped advisory lock to serialize concurrent allocations
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))`;

  const isCustomMode =
    options.mode === 'CUSTOM' ||
    (options.mode !== 'AUTO' && Boolean(options.customSlipNumber && options.customSlipNumber.trim().length > 0));

  // ─────────────────────────────────────────────────────────────────────────────
  // A. CUSTOM RECEIPT NUMBER MODE
  // ─────────────────────────────────────────────────────────────────────────────
  if (isCustomMode) {
    const { display } = validateCustomReceiptNumber(options.customSlipNumber);

    // Cross-table collision check against existing ReceiptSubmissions, ManualReceipts, and active/consumed Reservations
    const inSubmissions = await tx.receiptSubmission.findFirst({
      where: { slipNumber: { equals: display, mode: 'insensitive' } },
      select: { id: true, slipNumber: true },
    });
    const inManual = await tx.manualReceipt.findFirst({
      where: { slipNumber: { equals: display, mode: 'insensitive' } },
      select: { id: true, slipNumber: true },
    });
    const inReservations =
      typeof (tx.receiptNumberReservation as any)?.findFirst === 'function'
        ? await tx.receiptNumberReservation.findFirst({
            where: { slipNumber: { equals: display, mode: 'insensitive' } },
            select: { id: true, slipNumber: true, status: true },
          })
        : null;

    if (inSubmissions || inManual || inReservations) {
      throw new ConflictException({
        error: 'SLIP_NUMBER_CONFLICT',
        message: `Receipt number "${display}" is already in use. Please enter a different receipt number or use automatic generation.`,
      });
    }

    try {
      const resRow = await tx.receiptNumberReservation.create({
        data: {
          slipNumber: display,
          status: 'RESERVED',
          receiptId: options.receiptId,
        },
      });

      return {
        slipNumber: display,
        reservationId: resRow.id,
        formatVersion: 1, // Custom receipt format version
      };
    } catch (resErr: any) {
      if (resErr.code === 'P2002' || resErr.message?.includes('unique') || resErr.message?.includes('duplicate key')) {
        throw new ConflictException({
          error: 'SLIP_NUMBER_CONFLICT',
          message: `Receipt number "${display}" is already in use. Please enter a different receipt number or use automatic generation.`,
        });
      }
      throw resErr;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // B. AUTOMATIC RECEIPT NUMBER MODE
  // ─────────────────────────────────────────────────────────────────────────────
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
    const inSubmissions = await tx.receiptSubmission.findFirst({
      where: { slipNumber: { equals: candidate, mode: 'insensitive' } },
      select: { id: true },
    });
    const inManual = await tx.manualReceipt.findFirst({
      where: { slipNumber: { equals: candidate, mode: 'insensitive' } },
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
