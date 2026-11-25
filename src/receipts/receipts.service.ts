import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  UnprocessableEntityException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { SubmitReceiptDto } from './dto/submit-receipt.dto';
import { VerifyReceiptDto } from './dto/verify-receipt.dto';
import { RejectReceiptDto } from './dto/reject-receipt.dto';
import { CancelReceiptDto } from './dto/cancel-receipt.dto';
import { RecordManualPaymentDto } from './dto/record-manual-payment.dto';
import { CreateManualReceiptDto } from './dto/create-manual-receipt.dto';
import { CancelManualReceiptDto } from './dto/cancel-manual-receipt.dto';
import { QueryManualReceiptsDto } from './dto/query-manual-receipts.dto';
import { Prisma, ReceiptStatus, PlotStatus } from '@prisma/client';

import { StorageService } from '../storage/storage.service';
import { allocateBalloon, PaymentRecordRow } from './balloon-engine';
import { updatePlotStatus, maybeAllotIfFullyPaid } from '../plots/update-plot-status';
import { generateSlipNumber } from './receipt-number.generator';
import {
  buildManualReceiptCanonicalString,
  generateSecurityHash,
} from './manual-receipt-hashing';
import { formatAmountInWords } from './amount-in-words.util';

export function stripRoleFromOfficerName(name?: string | null): string {
  if (!name) return '';
  return name
    .replace(/\s*\((?:super\s*admin(?:istrator)?|sub\s*admin(?:istrator)?)\)\s*$/i, '')
    .trim();
}

export function formatCanonicalVal(val: any): string {
  if (val === null || val === undefined) {
    return '<NULL>';
  }
  return String(val);
}

export function toAmountPaisa(amount: any): string {
  if (amount === null || amount === undefined) {
    return '<NULL>';
  }
  const dec = new Prisma.Decimal(amount);
  return dec.mul(100).toFixed(0);
}

export function formatPaymentDate(date: any): string {
  if (!date) return '<NULL>';
  if (date instanceof Date) {
    return date.toISOString().split('T')[0];
  }
  const str = String(date).trim();
  if (!str) return '<NULL>';
  return str.split('T')[0];
}

export function buildReceiptCanonicalString(params: {
  receiptId: any;
  slipNumber: any;
  memberId: any;
  memberName: any;
  membershipNumber: any;
  amount: any;
  paymentDate: any;
  plotId: any;
  plotNumber: any;
  paymentRecordId: any;
  issuedByAdminId: any;
  issuedByName: any;
  issuedAt: any;
}): string {
  const formatIssuedAt = (d: any) => {
    if (!d) return '<NULL>';
    if (d instanceof Date) return d.toISOString();
    const s = String(d).trim();
    return s || '<NULL>';
  };

  return [
    'v=1',
    `receiptId=${formatCanonicalVal(params.receiptId)}`,
    `slipNumber=${formatCanonicalVal(params.slipNumber)}`,
    `memberId=${formatCanonicalVal(params.memberId)}`,
    `memberName=${formatCanonicalVal(params.memberName)}`,
    `membershipNumber=${formatCanonicalVal(params.membershipNumber)}`,
    `amountPaisa=${toAmountPaisa(params.amount)}`,
    `paymentDate=${formatPaymentDate(params.paymentDate)}`,
    `plotId=${formatCanonicalVal(params.plotId)}`,
    `plotNumber=${formatCanonicalVal(params.plotNumber)}`,
    `paymentRecordId=${formatCanonicalVal(params.paymentRecordId)}`,
    `issuedByAdminId=${formatCanonicalVal(params.issuedByAdminId)}`,
    `issuedByName=${formatCanonicalVal(params.issuedByName)}`,
    `issuedAt=${formatIssuedAt(params.issuedAt)}`,
  ].join('|');
}

export function computeReceiptHmac(canonicalString: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(canonicalString, 'utf8').digest('hex');
}

export function timingSafeCompare(hashA: string, hashB: string): boolean {
  if (!hashA || !hashB) return false;
  const bufA = Buffer.from(hashA, 'utf8');
  const bufB = Buffer.from(hashB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const lightweightReceiptSelect = {
  id: true,
  customerId: true,
  bookingId: true,
  paymentRecordId: true,
  depositoryBank: true,
  transactionRef: true,
  paymentDate: true,
  amount: true,
  paymentKind: true,
  previewData: true,
  status: true,
  verifiedByAdminId: true,
  verifiedAt: true,
  rejectionReason: true,
  slipNumber: true,
  slipNumberFormatVersion: true,
  verificationToken: true,
  qrTarget: true,
  securityHash: true,
  hashKeyVersion: true,
  uploadedAt: true,
  replacesReceiptId: true,
  issuedByNameSnapshot: true,
  cancelledAt: true,
  cancelledByAdminId: true,
  cancellationReason: true,
  cancellationReasonCode: true,
};

@Injectable()
export class ReceiptsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private storageService: StorageService,
  ) {}

  /**
   * Helper: Validate receipt image/document upload against 5MB limit and real mime/executable check.
   */
  private async validateReceiptImageUpload(receiptFileUrl: string, receiptFileName?: string) {
    const trimmedUrl = (receiptFileUrl || '').trim();
    if (!trimmedUrl) return;

    if (trimmedUrl.startsWith('data:')) {
      const match = trimmedUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.+)$/s);
      if (!match) {
        throw new BadRequestException({
          error: 'INVALID_DATA_URL',
          message: 'Receipt upload rejected: INVALID_DATA_URL',
        });
      }

      const dataMime = (match[1] || '').toLowerCase().trim();
      const base64Payload = match[2].trim();

      if (!base64Payload) {
        throw new BadRequestException({
          error: 'INVALID_DATA_URL',
          message: 'Receipt upload rejected: INVALID_DATA_URL',
        });
      }

      // Cap decoded size before allocating huge buffers (5MB = 5120 * 1024)
      const maxBytes = 5120 * 1024;
      let padding = 0;
      if (base64Payload.endsWith('==')) padding = 2;
      else if (base64Payload.endsWith('=')) padding = 1;
      const estimatedSize = Math.floor((base64Payload.length * 3) / 4) - padding;
      if (estimatedSize > maxBytes) {
        throw new BadRequestException({
          error: 'FILE_TOO_LARGE',
          message: 'Receipt upload rejected: FILE_TOO_LARGE',
        });
      }

      let buffer: Buffer;
      try {
        buffer = Buffer.from(base64Payload, 'base64');
        if (buffer.length === 0) {
          throw new Error('Empty buffer');
        }
      } catch {
        throw new BadRequestException({
          error: 'INVALID_DATA_URL',
          message: 'Receipt upload rejected: INVALID_DATA_URL',
        });
      }

      if (buffer.length > maxBytes) {
        throw new BadRequestException({
          error: 'FILE_TOO_LARGE',
          message: 'Receipt upload rejected: FILE_TOO_LARGE',
        });
      }

      let syntheticName = 'upload.jpg';
      if (receiptFileName && typeof receiptFileName === 'string') {
        const dotIdx = receiptFileName.lastIndexOf('.');
        if (dotIdx > 0) {
          const ext = receiptFileName.substring(dotIdx + 1).toLowerCase();
          const EXT_TO_MIME: Record<string, string> = {
            jpg: 'image/jpeg',
            jpeg: 'image/jpeg',
            png: 'image/png',
            webp: 'image/webp',
            pdf: 'application/pdf',
          };
          if (EXT_TO_MIME[ext]) {
            syntheticName = receiptFileName;
          }
        }
      }
      if (syntheticName === 'upload.jpg') {
        if (dataMime === 'image/png') syntheticName = 'upload.png';
        else if (dataMime === 'application/pdf') syntheticName = 'upload.pdf';
        else if (dataMime === 'image/webp') syntheticName = 'upload.webp';
      }

      const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
      const expectedMime = allowedMimes.includes(dataMime) ? dataMime : (dataMime || 'image/jpeg');

      const fileCheck = await this.storageService.verifyUploadedObject(
        'receipts',
        syntheticName,
        expectedMime,
        maxBytes,
        buffer,
      );
      if (!fileCheck.valid) {
        const isExecutable = fileCheck.error === 'DISALLOWED_EXECUTABLE_CONTENT';
        throw new BadRequestException({
          error: fileCheck.error || 'INVALID_UPLOADED_FILE',
          message: isExecutable
            ? 'This file was not accepted. A receipt must be a photo or a PDF. This file contains program content, so it cannot be uploaded.'
            : `Receipt upload rejected: ${fileCheck.error}`,
        });
      }
    } else {
      const rawKey = trimmedUrl.includes('receipts:')
        ? trimmedUrl.split('receipts:')[1]
        : trimmedUrl.split('/receipts/')[1] || trimmedUrl;
      const cleanKey = rawKey.split('?')[0].trim();
      const dotIdx = cleanKey.lastIndexOf('.');
      const ext = dotIdx > 0 ? cleanKey.substring(dotIdx + 1).toLowerCase() : 'jpg';
      const EXT_TO_MIME: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        pdf: 'application/pdf',
      };
      const expectedMime = EXT_TO_MIME[ext] || 'image/jpeg';
      const fileCheck = await this.storageService.verifyUploadedObject('receipts', cleanKey, expectedMime);
      if (!fileCheck.valid) {
        if (cleanKey) {
          await this.storageService.deleteUploadedObject('receipts', cleanKey).catch(() => {});
        }
        const isExecutable = fileCheck.error === 'DISALLOWED_EXECUTABLE_CONTENT';
        throw new BadRequestException({
          error: fileCheck.error || 'INVALID_UPLOADED_FILE',
          message: isExecutable
            ? 'This file was not accepted. A receipt must be a photo or a PDF. This file contains program content, so it cannot be uploaded.'
            : `Receipt upload rejected: ${fileCheck.error}`,
        });
      }
    }
  }

  /**
   * 1. POST /receipts
   * Customer submits a deposit receipt for verification.
   */
  async submitPaymentReceipt(dto: SubmitReceiptDto, session: any) {
    // Resolve customer identity
    let customerId: string;
    if (session.role === 'customer') {
      if (dto.customerId && dto.customerId !== session.customerId) {
        throw new ForbiddenException({
          error: 'IDOR_FORBIDDEN',
          message: 'You cannot submit receipts on behalf of another member account.',
        });
      }
      customerId = session.customerId;
    } else {
      customerId = dto.customerId || session.customerId || session.id;
    }

    if (!customerId) {
      throw new BadRequestException({
        error: 'CUSTOMER_REQUIRED',
        message: 'Customer ID could not be identified.',
      });
    }

    const bank = (dto.depositoryBank || dto.bankName || '').trim();
    if (!bank) {
      throw new BadRequestException({
        error: 'BANK_REQUIRED',
        message: 'Depository Bank is required.',
      });
    }

    // Post-Upload Verification Step (Method B - Doc 10 §6) - outside DB transaction
    if (dto.receiptFileUrl) {
      await this.validateReceiptImageUpload(dto.receiptFileUrl, dto.receiptFileName);
    }

    const receiptId = `rcpt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date();
    const paymentDateParsed = new Date(dto.paymentDate);
    const dueStatuses = ['pending', 'overdue', 'partially_paid'];
    const installmentFeeTypes = ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'];
    let paymentKind = dto.paymentKind || 'regular';

    // ── Single Scoped Transaction for entire submission ─────────────────
    let customer: any = null;
    let booking: any = null;
    let targetPaymentRecord: any = null;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Read & verify customer
      customer = await tx.customer.findUnique({ where: { id: customerId } });
      if (!customer) {
        throw new NotFoundException({
          error: 'CUSTOMER_NOT_FOUND',
          message: 'Customer account not found.',
        });
      }

      // 2. Read & verify booking with plot & payments
      booking = await tx.booking.findFirst({
        where: {
          customerId: customer.id,
          plotId: dto.plotId,
          status: { in: ['active', 'completed'] },
        },
        include: {
          plot: { include: { block: true } },
          payments: {
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              installmentNumber: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
            },
          },
        },
      });

      if (!booking) {
        throw new ForbiddenException({
          error: 'UNAUTHORIZED_PLOT',
          message: 'You do not own this property.',
        });
      }

      if (session.role === 'sub_admin') {
        const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
        if (!booking.plot?.blockId || !assigned.includes(booking.plot.blockId)) {
          throw new ForbiddenException({
            error: 'FORBIDDEN_BLOCK',
            message: 'You do not have administrative access to this plot block.',
          });
        }
      }

      // 3. Identify target payment record, next unpaid bill & plot balance
      let unpaidOnNextBill = 0;
      let totalStillOwedOnPlot = 0;
      let replacedReceipt: any = null;

      if (dto.replacesReceiptId) {
        replacedReceipt = await tx.receiptSubmission.findUnique({
          where: { id: dto.replacesReceiptId },
        });
        if (!replacedReceipt || replacedReceipt.customerId !== customer.id || replacedReceipt.bookingId !== booking.id) {
          throw new BadRequestException({
            error: 'INVALID_REPLACED_RECEIPT',
            message: 'The receipt to be replaced was not found on this member booking.',
          });
        }
        if (replacedReceipt.status !== 'rejected' && replacedReceipt.status !== 'cancelled') {
          throw new BadRequestException({
            error: 'RECEIPT_NOT_DECLINED',
            message: 'Only a declined or cancelled receipt can be re-uploaded.',
          });
        }
        const existingReplacements = await tx.receiptSubmission.findMany({
          where: {
            replacesReceiptId: dto.replacesReceiptId,
          },
          orderBy: { uploadedAt: 'desc' },
        });
        const activeReplacement = existingReplacements.find(
          (r) => r.status === 'pending' || r.status === 'verified',
        );
        if (activeReplacement) {
          throw new ConflictException({
            error: 'REPLACEMENT_ALREADY_EXISTS',
            message:
              activeReplacement.status === 'pending'
                ? 'A replacement receipt is already pending verification for this bill.'
                : 'This declined receipt has already been successfully replaced and verified.',
          });
        }
        const rejectedReplacement = existingReplacements.find((r) => r.status === 'rejected');
        if (rejectedReplacement) {
          dto.replacesReceiptId = rejectedReplacement.id;
        }
      }

      if (replacedReceipt) {
        if (replacedReceipt.paymentRecordId) {
          targetPaymentRecord = booking.payments.find((p: any) => p.id === replacedReceipt.paymentRecordId);
        }
        if (!targetPaymentRecord && replacedReceipt.feeType) {
          targetPaymentRecord = booking.payments.find(
            (p: any) =>
              p.feeType === replacedReceipt.feeType &&
              (p.installmentNumber || 1) === (replacedReceipt.installmentNumber || 1),
          );
        }
        const billDue = targetPaymentRecord
          ? Math.max(0, Number(targetPaymentRecord.amount) - Number(targetPaymentRecord.paidAmount || 0))
          : Number(replacedReceipt.amount);

        unpaidOnNextBill = billDue;

        const remainingUnpaidBills = booking.payments
          .filter((p: any) => installmentFeeTypes.includes(p.feeType) && (dueStatuses.includes(p.status) || Number(p.paidAmount || 0) < Number(p.amount)))
          .reduce((acc: number, p: any) => acc + Math.max(0, Number(p.amount) - Number(p.paidAmount)), 0);

        totalStillOwedOnPlot = Math.max(billDue, remainingUnpaidBills);
      } else if (dto.paymentType === 'installment') {
        const unpaidBills = booking.payments
          .filter((p: any) => installmentFeeTypes.includes(p.feeType) && (dueStatuses.includes(p.status) || Number(p.paidAmount || 0) < Number(p.amount)))
          .sort((a: any, b: any) => {
            if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
            if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
            if (a.dueDate && b.dueDate) {
              const cmp = new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
              if (cmp !== 0) return cmp;
            }
            return (a.installmentNumber || 0) - (b.installmentNumber || 0);
          });

        targetPaymentRecord = unpaidBills[0];

        if (!targetPaymentRecord) {
          throw new BadRequestException({
            error: 'NO_OUTSTANDING_INSTALLMENTS',
            message: 'No outstanding installments found for this plot.',
          });
        }

        unpaidOnNextBill = Math.max(0, Number(targetPaymentRecord.amount) - Number(targetPaymentRecord.paidAmount));
        totalStillOwedOnPlot = unpaidBills.reduce((acc: number, p: any) => acc + Math.max(0, Number(p.amount) - Number(p.paidAmount)), 0);

      } else if (dto.paymentType === 'one_time') {
        targetPaymentRecord = booking.payments.find(
          (p: any) => p.feeType === 'plot_one_time',
        );

        const plotPrice = Number(booking.plot?.price || targetPaymentRecord?.amount || 0);
        const paidOnPlot = Number(targetPaymentRecord?.paidAmount || 0);
        const unpaidOnPlot = Math.max(0, plotPrice - paidOnPlot);

        totalStillOwedOnPlot = unpaidOnPlot > 0 ? unpaidOnPlot : plotPrice;

        if (targetPaymentRecord) {
          // Allow exactly ONE record receipt for an already-settled one-time payment
          const existingRecordReceipt = await tx.receiptSubmission.findFirst({
            where: {
              bookingId: booking.id,
              paymentRecordId: targetPaymentRecord.id,
            },
          });

          if (existingRecordReceipt) {
            throw new ConflictException({
              error: 'ALREADY_RECORDED',
              message: 'A record receipt has already been submitted for this payment.',
            });
          }
        }
      }

      // Strict validation for payment kind and deposited amounts
      let previewData: any = null;

      if (dto.paymentType === 'one_time' || booking.paymentType === 'one_time') {
        if (paymentKind === 'balloon') {
          throw new BadRequestException({
            error: 'BALLOON_NOT_ALLOWED',
            message: 'Balloon payments are not permitted on full-payment plots.',
          });
        }
        if (Math.abs(Number(dto.amount) - totalStillOwedOnPlot) > 0.01) {
          throw new BadRequestException({
            error: 'INVALID_AMOUNT',
            message: `Deposited amount must be the full amount still unpaid on this plot (PKR ${Math.round(totalStillOwedOnPlot).toLocaleString()}).`,
          });
        }
      } else if (dto.paymentType === 'installment') {
        if (paymentKind === 'regular') {
          if (Math.abs(Number(dto.amount) - unpaidOnNextBill) > 0.01) {
            if (Number(dto.amount) > unpaidOnNextBill) {
              const billName = targetPaymentRecord
                ? (targetPaymentRecord.feeType === 'plot_downpayment'
                    ? 'Down Payment'
                    : targetPaymentRecord.feeType === 'plot_possession'
                    ? 'Possession'
                    : targetPaymentRecord.feeType === 'plot_biannual'
                    ? `Bi-Annual #${targetPaymentRecord.installmentNumber || 1}`
                    : `Monthly installment #${targetPaymentRecord.installmentNumber || 1}`)
                : 'this bill';
              throw new BadRequestException({
                error: 'INVALID_REGULAR_AMOUNT',
                message: `Regular payment for ${billName} is Rs ${Math.round(unpaidOnNextBill).toLocaleString()}. To pay more, choose Balloon / Bulk.`,
              });
            }
            throw new BadRequestException({
              error: 'INVALID_REGULAR_AMOUNT',
              message: `Regular payment must be exactly what is still unpaid on the next bill (PKR ${Math.round(unpaidOnNextBill).toLocaleString()}).`,
            });
          }
        } else if (paymentKind === 'balloon') {
          if (Number(dto.amount) < unpaidOnNextBill) {
            throw new BadRequestException({
              error: 'BALLOON_TOO_LOW',
              message: `A balloon payment cannot be smaller than the next bill (PKR ${Math.round(unpaidOnNextBill).toLocaleString()}).`,
            });
          }
          if (Number(dto.amount) > totalStillOwedOnPlot) {
            throw new BadRequestException({
              error: 'BALLOON_EXCEEDS_BALANCE',
              message: `A balloon payment cannot exceed the total balance owed on the plot (PKR ${Math.round(totalStillOwedOnPlot).toLocaleString()}).`,
            });
          }

          // Calculate balloon preview
          const pendingInst = booking.payments
            .filter((p: any) => installmentFeeTypes.includes(p.feeType) && (dueStatuses.includes(p.status) || Number(p.paidAmount || 0) < Number(p.amount)))
            .sort((a: any, b: any) => {
              if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
              if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
              if (a.feeType === 'plot_possession' && b.feeType !== 'plot_possession') return 1;
              if (b.feeType === 'plot_possession' && a.feeType !== 'plot_possession') return -1;
              const timeA = a.dueDate ? new Date(a.dueDate).getTime() : 0;
              const timeB = b.dueDate ? new Date(b.dueDate).getTime() : 0;
              if (timeA !== timeB) return timeA - timeB;
              return (a.installmentNumber || 0) - (b.installmentNumber || 0);
            })
            .map((p: any) => ({
              id: p.id,
              feeType: p.feeType,
              installmentNumber: p.installmentNumber,
              dueDate: p.dueDate ? new Date(p.dueDate) : null,
              amount: Number(p.amount),
              paidAmount: Number(p.paidAmount),
              status: p.status,
            }));

          const res = allocateBalloon(Number(dto.amount), pendingInst);
          if (res.error) {
            throw new BadRequestException({
              error: 'BALLOON_ENGINE_ERROR',
              message: res.error,
            });
          }
          previewData = res;
        }
      }

      // 4. Check for existing pending receipt submission
      const pendingReceipt = await tx.receiptSubmission.findFirst({
        where: {
          customerId: customer.id,
          bookingId: booking.id,
          status: 'pending',
          ...(dto.replacesReceiptId
            ? { replacesReceiptId: dto.replacesReceiptId }
            : paymentKind === 'balloon'
            ? {}
            : dto.paymentType === 'one_time' && targetPaymentRecord
            ? { paymentRecordId: targetPaymentRecord.id }
            : {}),
        },
      });

      if (pendingReceipt) {
        throw new ConflictException({
          error: 'RECEIPT_ALREADY_PENDING',
          message:
            dto.paymentType === 'installment'
              ? 'A receipt for this plot is already pending verification.'
              : 'A receipt for this plot purchase is already pending verification by the society desk.',
        });
      }

      // 5. Create receipt submission
      const created = await tx.receiptSubmission.create({
        data: {
          id: receiptId,
          customerId: customer.id,
          bookingId: booking.id,
          paymentRecordId: targetPaymentRecord ? targetPaymentRecord.id : null,
          depositoryBank: bank,
          transactionRef: (dto.transactionRef || (dto as any).transactionReference || '').trim(),
          paymentDate: isNaN(paymentDateParsed.getTime()) ? now : paymentDateParsed,
          amount: dto.amount,
          paymentKind: paymentKind,
          previewData: previewData,
          receiptFileUrl: (dto.receiptFileUrl.includes('receipts:')
            ? dto.receiptFileUrl.split('receipts:')[1]
            : dto.receiptFileUrl.split('/receipts/')[1] || dto.receiptFileUrl).split('?')[0].trim(),
          status: 'pending',
          uploadedAt: now,
          ...(dto.replacesReceiptId ? { replacesReceiptId: dto.replacesReceiptId } : {}),
        },
      });

      let biannualNumber = dto.installmentNumber || 1;
      if (targetPaymentRecord?.feeType === 'plot_biannual') {
        const biannualList = booking.payments
          .filter((p: any) => p.feeType === 'plot_biannual')
          .sort((a: any, b: any) => new Date(a.dueDate || 0).getTime() - new Date(b.dueDate || 0).getTime());
        const bIdx = biannualList.findIndex((p: any) => p.id === targetPaymentRecord.id);
        biannualNumber = bIdx >= 0 ? bIdx + 1 : (targetPaymentRecord.installmentNumber || 1);
      }

      let itemLabel = dto.paymentType === 'installment'
        ? (targetPaymentRecord?.feeType === 'plot_downpayment'
            ? 'Down payment'
            : targetPaymentRecord?.feeType === 'plot_possession'
            ? 'Possession'
            : targetPaymentRecord?.feeType === 'plot_biannual'
            ? `Bi-Annual #${biannualNumber}`
            : `Monthly installment #${targetPaymentRecord?.installmentNumber || dto.installmentNumber || 1}`)
        : 'Full Payment';

      if (paymentKind === 'balloon' && previewData?.onAccountOf) {
        itemLabel = `Balloon Payment: ${previewData.onAccountOf}`;
      }

      // 6. Audit entry inside same transaction
      await tx.auditEntry.create({
        data: {
          actorId: customer.id,
          actorName: customer.fullName,
          actorRole: 'customer',
          action: 'RECEIPT_SUBMITTED',
          entityType: 'receipt',
          entityId: receiptId,
          details: `Customer submitted deposit receipt for Plot ${booking.plot.plotNumber} (${itemLabel}) - PKR ${Number(dto.amount).toLocaleString()} via Depository Bank: ${bank}`,
          newValue: {
            receiptId,
            plotNumber: booking.plot.plotNumber,
            amount: dto.amount,
            depositoryBank: bank,
          },
        },
      });

      return created;
    });

    await this.realtime.broadcast('receipts', 'RECEIPT_SUBMITTED', {
      receiptId: result.id,
      customerId: customer.id,
      plotId: dto.plotId,
      amount: dto.amount,
    });

    let resolvedInstNumber = dto.installmentNumber;
    if (dto.paymentType === 'installment' && targetPaymentRecord) {
      if (targetPaymentRecord.feeType === 'plot_biannual') {
        const biannualList = booking.payments
          .filter((p) => p.feeType === 'plot_biannual')
          .sort((a, b) => new Date(a.dueDate || 0).getTime() - new Date(b.dueDate || 0).getTime());
        const bIdx = biannualList.findIndex((p) => p.id === targetPaymentRecord.id);
        resolvedInstNumber = bIdx >= 0 ? bIdx + 1 : (targetPaymentRecord.installmentNumber || 1);
      } else {
        resolvedInstNumber = targetPaymentRecord.installmentNumber;
      }
    }

    return {
      ok: true,
      receipt: {
        ...result,
        customerName: customer.fullName,
        membershipNo: customer.membershipNo,
        plotNumber: booking.plot.plotNumber,
        blockName: booking.plot.block?.name || booking.plot.blockId,
        paymentType: dto.paymentType,
        feeType: targetPaymentRecord?.feeType || '',
        installmentNumber: resolvedInstNumber,
      },
    };
  }

  /**
   * 2. GET /receipts
   * Admin queue of receipts, block-scoped for sub-admins, enriched with strikes.
   */
  async getAdminReceipts(statusFilter: string | undefined, search: string | undefined, session: any, page: number = 1, pageSize: number = 10) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);

    if (!isSuper && !hasAuth) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have Receipt Verification Authority.',
      });
    }

    const parsedPageSize = Math.min(Number(pageSize) || 10, 10);
    const parsedPage = Math.max(1, Number(page) || 1);
    const skip = Math.max(0, (parsedPage - 1) * parsedPageSize);
    const take = parsedPageSize;

    const conditions: Prisma.Sql[] = [];

    if (!isSuper) {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      if (assigned.length === 0) {
        return { ok: true, receipts: [], total: 0, page: parsedPage, pageSize: parsedPageSize };
      }
      conditions.push(Prisma.sql`p."blockId" IN (${Prisma.join(assigned)})`);
    }

    if (statusFilter && statusFilter !== 'all') {
      const normalized = statusFilter === 'declined' ? 'rejected' : statusFilter;
      conditions.push(Prisma.sql`r."status" = ${normalized}::"ReceiptStatus"`);
    }

    const escapeChar = '\\';
    if (search && search.trim()) {
      const escapedSearch = search.trim().replace(/[\\%_]/g, '\\$&');
      const s = `%${escapedSearch}%`;
      conditions.push(Prisma.sql`(
        c."fullName" ILIKE ${s} ESCAPE ${escapeChar}
        OR c."membershipNo" ILIKE ${s} ESCAPE ${escapeChar}
        OR r."depositoryBank" ILIKE ${s} ESCAPE ${escapeChar}
        OR r."transactionRef" ILIKE ${s} ESCAPE ${escapeChar}
        OR r."slipNumber" ILIKE ${s} ESCAPE ${escapeChar}
      )`);
    }

    const whereClause = conditions.length > 0
      ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
      : Prisma.empty;

    let total = 0;
    const enriched = await this.prisma.withScopedSession(session, async (tx) => {
      const rows = await tx.$queryRaw<Array<{
        totalCount: number | bigint;
        id: string | null;
        customerId: string | null;
        bookingId: string | null;
        paymentRecordId: string | null;
        depositoryBank: string | null;
        transactionRef: string | null;
        paymentDate: Date | string | null;
        amount: any;
        paymentKind: any;
        previewData?: any;
        status: any;
        verifiedByAdminId: string | null;
        verifiedAt: Date | string | null;
        rejectionReason: string | null;
        slipNumber: string | null;
        slipNumberFormatVersion: number | null;
        verificationToken: string | null;
        qrTarget: string | null;
        securityHash: string | null;
        uploadedAt: Date | string | null;
        replacesReceiptId: string | null;
        issuedByNameSnapshot: string | null;
        hasPhoto: boolean | null;
        customerFullName: string | null;
        customerMembershipNo: string | null;
        customerPhone: string | null;
        customerCnic: string | null;
        customerFatherOrHusbandName: string | null;
        customerStrikeCount: number | null;
        bookingPaymentType: any;
        plotId: string | null;
        plotNumber: string | null;
        plotSize: string | null;
        plotCategory: string | null;
        blockName: string | null;
        paymentRecordFeeType: string | null;
        paymentRecordInstallmentNumber: number | null;
        adminFullName: string | null;
        adminUsername: string | null;
      }>>`
        WITH filtered AS (
          SELECT
            r.id,
            r."customerId",
            r."bookingId",
            r."paymentRecordId",
            r."depositoryBank",
            r."transactionRef",
            r."paymentDate",
            r.amount,
            r."paymentKind",
            r."previewData",
            r.status,
            r."verifiedByAdminId",
            r."verifiedAt",
            r."rejectionReason",
            r."slipNumber",
            r."slipNumberFormatVersion",
            r."verificationToken",
            r."qrTarget",
            r."securityHash",
            r."uploadedAt",
            r."replacesReceiptId",
            r."issuedByNameSnapshot",
            (pg_column_size(r."receiptFileUrl") > 1) AS "hasPhoto",
            c."fullName" AS "customerFullName",
            c."membershipNo" AS "customerMembershipNo",
            c.phone AS "customerPhone",
            c.cnic AS "customerCnic",
            c."fatherOrHusbandName" AS "customerFatherOrHusbandName",
            c."strikeCount" AS "customerStrikeCount",
            bk."paymentType" AS "bookingPaymentType",
            p.id AS "plotId",
            p."plotNumber",
            p.size AS "plotSize",
            p.category AS "plotCategory",
            COALESCE(
              NULLIF(TRIM(b.name), ''),
              NULLIF(TRIM(p."blockId"), ''),
              ''
            ) AS "blockName",
            pr."feeType" AS "paymentRecordFeeType",
            pr."installmentNumber" AS "paymentRecordInstallmentNumber",
            u."fullName" AS "adminFullName",
            u.username AS "adminUsername"
          FROM "ReceiptSubmission" r
          LEFT JOIN "Customer" c ON c.id = r."customerId"
          LEFT JOIN "Booking" bk ON bk.id = r."bookingId"
          LEFT JOIN "Plot" p ON p.id = bk."plotId"
          LEFT JOIN "Block" b ON b.id = p."blockId"
          LEFT JOIN "PaymentRecord" pr ON pr.id = r."paymentRecordId"
          LEFT JOIN "AdminUser" u ON u.id = r."verifiedByAdminId"
          ${whereClause}
        ),
        meta AS (
          SELECT count(*)::int AS "totalCount" FROM filtered
        ),
        page AS (
          SELECT * FROM filtered
          ORDER BY "uploadedAt" DESC, "id" ASC
          LIMIT ${take} OFFSET ${skip}
        )
        SELECT
          m."totalCount",
          p.*
        FROM meta m
        LEFT JOIN page p ON true;
      `;

      total = rows.length > 0 ? Number(rows[0].totalCount || 0) : 0;
      const hasRecords = rows.length > 0 && rows[0].id !== null && rows[0].id !== undefined;
      if (!hasRecords) {
        return [];
      }

      return rows.map((r) => {
        const plotNumber = r.plotNumber || '';
        const blockName = r.blockName || '';

        const verifiedOfficerName =
          r.issuedByNameSnapshot && r.issuedByNameSnapshot.trim()
            ? r.issuedByNameSnapshot.trim()
            : r.verifiedByAdminId
            ? (r.adminFullName || r.adminUsername || null)
            : null;

        return {
          id: r.id,
          customerId: r.customerId,
          bookingId: r.bookingId,
          paymentRecordId: r.paymentRecordId,
          depositoryBank: r.depositoryBank,
          transactionRef: r.transactionRef,
          paymentDate: r.paymentDate ? (r.paymentDate instanceof Date ? r.paymentDate.toISOString().split('T')[0] : String(r.paymentDate).split('T')[0]) : null,
          amount: r.amount,
          paymentKind: r.paymentKind,
          status: r.status,
          verifiedByAdminId: r.verifiedByAdminId,
          verifiedAt: r.verifiedAt,
          rejectionReason: r.rejectionReason,
          slipNumber: r.slipNumber,
          slipNumberFormatVersion: r.slipNumberFormatVersion,
          verificationToken: r.verificationToken ?? null,
          qrTarget: r.qrTarget ?? null,
          securityHash: r.securityHash,
          uploadedAt: r.uploadedAt,
          replacesReceiptId: r.replacesReceiptId,
          issuedByNameSnapshot: r.issuedByNameSnapshot,
          customer: r.customerId ? {
            id: r.customerId,
            fullName: r.customerFullName,
            membershipNo: r.customerMembershipNo,
            phone: r.customerPhone,
            cnic: r.customerCnic,
            strikeCount: r.customerStrikeCount,
            fatherOrHusbandName: r.customerFatherOrHusbandName,
          } : null,
          verifiedByAdminName: verifiedOfficerName,
          hasPhoto: Boolean(r.hasPhoto),
          customerName: r.customerFullName || '',
          membershipNo: r.customerMembershipNo || '',
          customerPhone: r.customerPhone,
          customerCnic: r.customerCnic,
          fatherOrHusbandName: r.customerFatherOrHusbandName || '',
          customerStrikeCount: r.customerStrikeCount || 0,
          customerStrikeHistory: [],
          plotId: r.plotId,
          plotNumber,
          blockName,
          plotSize: r.plotSize || '',
          plotCategory: r.plotCategory || '',
          feeType: r.paymentRecordFeeType || '',
          paymentType: r.bookingPaymentType,
          installmentNumber: r.paymentRecordInstallmentNumber,
          previewData: r.previewData ?? null,
          onAccountOf: (() => {
            const prev = typeof r.previewData === 'object' && r.previewData !== null ? (r.previewData as any) : null;
            if (prev?.onAccountOf) return prev.onAccountOf;
            if (prev?.coveredIdentifiers && Array.isArray(prev.coveredIdentifiers)) {
              return prev.coveredIdentifiers.join(', ');
            }
            return null;
          })(),
          slip: r.slipNumber ? {
            slipNumber: r.slipNumber,
            securityHash: r.securityHash,
            verificationToken: r.verificationToken || undefined,
            qrTarget: r.qrTarget || undefined,
            qrPayload: r.qrTarget || `/verify/${r.slipNumber}`,
            verifiedAt: r.verifiedAt ? (r.verifiedAt instanceof Date ? r.verifiedAt.toISOString().split('T')[0] : String(r.verifiedAt).split('T')[0]) : null,
            verifiedBy: verifiedOfficerName || r.verifiedByAdminId || 'Society Secretariat / Finance Officer',
          } : undefined,
        };
      });
    });

    return { ok: true, receipts: enriched, total, page: parsedPage, pageSize: parsedPageSize };
  }

  /**
   * 3. GET /receipts/me
   * Retrieve receipts submitted by the authenticated customer.
   */
  async getCustomerReceipts(sessionOrId: any) {
    const session = typeof sessionOrId === 'object' && sessionOrId !== null
      ? sessionOrId
      : { role: 'customer', customerId: String(sessionOrId) };
    const customerId = session.customerId || session.id;

    const enriched = await this.prisma.withScopedSession(session, async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          phone: true,
          cnic: true,
          fatherOrHusbandName: true,
        },
      });

      const receipts = await tx.receiptSubmission.findMany({
        where: { customerId },
        select: lightweightReceiptSelect,
        orderBy: { uploadedAt: 'desc' },
      });

      const receiptIds = receipts.map((r) => r.id);
      const adminIds = [...new Set(receipts.map((r) => r.verifiedByAdminId).filter(Boolean))] as string[];
      const bookingIds = [...new Set(receipts.map((r) => r.bookingId).filter(Boolean))];
      const paymentRecordIds = [...new Set(receipts.map((r) => r.paymentRecordId).filter(Boolean) as string[])];

      const [photos, admins, bookings, paymentRecords, allocations] = await Promise.all([
        receiptIds.length > 0
          ? tx.$queryRaw<Array<{ id: string; hasPhoto: boolean; receiptFileUrl: string | null }>>`
              SELECT id,
                     (pg_column_size("receiptFileUrl") > 1) AS "hasPhoto",
                     CASE
                       WHEN pg_column_size("receiptFileUrl") > 18 THEN "receiptFileUrl"
                       ELSE NULL
                     END AS "receiptFileUrl"
              FROM "ReceiptSubmission"
              WHERE id IN (${Prisma.join(receiptIds)})
            `
          : Promise.resolve([]),
        adminIds.length > 0
          ? tx.adminUser.findMany({
              where: { id: { in: adminIds } },
              select: { id: true, fullName: true, username: true },
            })
          : Promise.resolve([]),
        bookingIds.length > 0
          ? tx.booking.findMany({
              where: { id: { in: bookingIds } },
              include: { plot: { include: { block: true } } },
            })
          : Promise.resolve([]),
        paymentRecordIds.length > 0
          ? tx.paymentRecord.findMany({
              where: { id: { in: paymentRecordIds } },
            })
          : Promise.resolve([]),
        receiptIds.length > 0
          ? tx.paymentAllocation.findMany({
              where: { receiptId: { in: receiptIds } },
              select: {
                receiptId: true,
                paymentRecordId: true,
                amountApplied: true,
                allocationType: true,
                paymentRecord: {
                  select: {
                    feeType: true,
                    installmentNumber: true,
                  },
                },
              },
            })
          : Promise.resolve([]),
      ]);

      const photoMap = new Map(
        (photos as any[]).map((p) => {
          let key = p.receiptFileUrl;
          if (key && (key.startsWith('data:') || key.startsWith('blob:'))) {
            key = null;
          }
          return [p.id, { hasPhoto: Boolean(p.hasPhoto), receiptFileUrl: key }];
        })
      );
      const adminMap = new Map(admins.map((a) => [a.id, a]));
      const bookingMap = new Map(bookings.map((b) => [b.id, b]));
      const paymentRecordMap = new Map(paymentRecords.map((p) => [p.id, p]));
      const allocMap = new Map<string, any[]>();
      allocations.forEach((a: any) => {
        const list = allocMap.get(a.receiptId) || [];
        const feeType = a.paymentRecord?.feeType || '';
        const num = a.paymentRecord?.installmentNumber;
        const identifier =
          feeType === 'plot_biannual' || feeType.includes('biannual')
            ? `Bi-annual${num || 1}`
            : feeType === 'plot_downpayment'
            ? 'Downpayment'
            : feeType === 'plot_possession'
            ? 'Possession'
            : `Installment${num || 1}`;
        const label =
          feeType === 'plot_biannual' || feeType.includes('biannual')
            ? `Bi-Annual #${num || 1}`
            : feeType === 'plot_downpayment'
            ? 'Down Payment'
            : feeType === 'plot_possession'
            ? 'Possession'
            : `Installment #${num || 1}`;

        list.push({
          paymentRecordId: a.paymentRecordId,
          amountApplied: Number(a.amountApplied),
          allocationType: a.allocationType,
          feeType,
          installmentNumber: num ?? null,
          identifier,
          label,
        });
        allocMap.set(a.receiptId, list);
      });

      return receipts.map((r) => {
        const booking = bookingMap.get(r.bookingId);
        const paymentRecord = r.paymentRecordId ? paymentRecordMap.get(r.paymentRecordId) : null;
        const plotNumber = booking?.plot?.plotNumber || '';
        const blockName = booking?.plot?.block?.name || booking?.plot?.blockId || '';
        const photoInfo = photoMap.get(r.id);

        const verifiedOfficerName =
          r.issuedByNameSnapshot && r.issuedByNameSnapshot.trim()
            ? r.issuedByNameSnapshot.trim()
            : r.verifiedByAdminId
            ? (adminMap.get(r.verifiedByAdminId)?.fullName || adminMap.get(r.verifiedByAdminId)?.username || null)
            : null;

        const receiptAllocs = allocMap.get(r.id) || [];
        const prevObj = typeof r.previewData === 'object' && r.previewData !== null ? (r.previewData as any) : null;
        const onAccountOf =
          prevObj?.onAccountOf ||
          (prevObj?.coveredIdentifiers && Array.isArray(prevObj.coveredIdentifiers)
            ? prevObj.coveredIdentifiers.join(', ')
            : receiptAllocs.length > 0
            ? receiptAllocs.map((al: any) => al.identifier).join(', ')
            : null);

        return {
          ...r,
          verifiedByAdminName: verifiedOfficerName,
          hasPhoto: photoInfo?.hasPhoto ?? false,
          receiptFileUrl: photoInfo?.receiptFileUrl ?? null,
          customerName: customer?.fullName || (r as any).customerName || '',
          membershipNo: customer?.membershipNo || (r as any).membershipNo || '',
          customerPhone: customer?.phone,
          customerCnic: customer?.cnic,
          fatherOrHusbandName: customer?.fatherOrHusbandName || '',
          paymentDate: r.paymentDate ? (r.paymentDate instanceof Date ? r.paymentDate.toISOString().split('T')[0] : String(r.paymentDate).split('T')[0]) : null,
          plotId: booking?.plot?.id,
          plotNumber,
          blockName,
          plotSize: booking?.plot?.size || '',
          plotCategory: booking?.plot?.category || '',
          feeType: paymentRecord?.feeType || '',
          paymentType: booking?.paymentType,
          installmentNumber: paymentRecord?.installmentNumber,
          verificationToken: r.verificationToken ?? null,
          qrTarget: r.qrTarget ?? null,
          allocations: receiptAllocs,
          onAccountOf,
          slip: r.slipNumber ? {
            slipNumber: r.slipNumber,
            securityHash: r.securityHash,
            verificationToken: r.verificationToken || undefined,
            qrTarget: r.qrTarget || undefined,
            qrPayload: r.qrTarget || `/verify/${r.slipNumber}`,
            verifiedAt: r.verifiedAt ? (r.verifiedAt instanceof Date ? r.verifiedAt.toISOString().split('T')[0] : String(r.verifiedAt).split('T')[0]) : null,
            verifiedBy: verifiedOfficerName || r.verifiedByAdminId || 'Society Secretariat / Finance Officer',
          } : undefined,
        };
      });
    });

    return { ok: true, receipts: enriched };
  }

  async getUnreadCount(session: any, sinceStr?: string) {
    const customerId = session.customerId || session.sub || session.id;
    if (!customerId) return { ok: true, unreadCount: 0 };

    return this.prisma.withScopedSession(session, async (tx) => {
      let sinceDate: Date | null = null;
      if (sinceStr && !isNaN(new Date(sinceStr).getTime())) {
        sinceDate = new Date(sinceStr);
      }

      if (!sinceDate) {
        return { ok: true, unreadCount: 0 };
      }

      const count = await tx.receiptSubmission.count({
        where: {
          customerId,
          OR: [
            { uploadedAt: { gt: sinceDate } },
            { verifiedAt: { gt: sinceDate } },
            { cancelledAt: { gt: sinceDate } },
          ],
        },
      });

      return { ok: true, unreadCount: count };
    });
  }

  async getBalloonPreview(
    bookingId: string | undefined,
    plotId: string | undefined,
    amountStr: string,
    session: any,
    targetCustomerId?: string,
  ) {
    const amount = Number(amountStr);
    if (isNaN(amount) || amount <= 0) {
      throw new BadRequestException({ error: 'INVALID_AMOUNT', message: 'Amount must be a positive number.' });
    }

    const cleanBookingId = bookingId ? String(bookingId).trim() : '';
    const cleanPlotId = plotId ? String(plotId).trim() : '';

    if (!cleanBookingId && !cleanPlotId) {
      throw new BadRequestException({
        error: 'PLOT_OR_BOOKING_REQUIRED',
        message: 'plotId or bookingId is required.',
      });
    }

    const isSuper = session.role === 'super_admin';
    const isCustomer = session.role === 'customer' || (!session.role && session.customerId);

    if (!isSuper && !isCustomer) {
      if (!session.permissions?.can_verify_receipts) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'You do not have Receipt Verification Authority.',
        });
      }
    }

    const customerId = !isCustomer
      ? (targetCustomerId ? String(targetCustomerId).trim() : undefined)
      : (session.customerId || session.sub || session.id);

    const booking = await this.prisma.withScopedSession(session, async (tx) => {
      const whereClause: any = { status: { in: ['active', 'completed'] } };
      if (customerId) {
        whereClause.customerId = customerId;
      }
      if (cleanBookingId) {
        whereClause.id = cleanBookingId;
      } else {
        whereClause.plotId = cleanPlotId;
      }
      return tx.booking.findFirst({
        where: whereClause,
        include: {
          payments: {
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              installmentNumber: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
            },
          },
          plot: true,
        },
      });
    });

    if (!booking) throw new NotFoundException({ error: 'BOOKING_NOT_FOUND', message: 'Booking not found or not owned by you.' });

    if (!isSuper && !isCustomer) {
      const assigned = session.assignedBlocks || [];
      if (!booking.plot?.blockId || !assigned.includes(booking.plot.blockId)) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_BLOCK',
          message: 'You do not have administrative access to this plot block.',
        });
      }
    }
    if (booking.paymentType !== 'installment') {
      throw new BadRequestException({
        error: 'BALLOON_NOT_ALLOWED',
        message: 'Balloon payments are not permitted on full-payment plots.',
      });
    }

    const dueStatuses = ['pending', 'overdue', 'partially_paid'];
    const installmentFeeTypes = ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'];

    const pendingInst = booking.payments
      .filter((p) => installmentFeeTypes.includes(p.feeType) && (dueStatuses.includes(p.status) || Number(p.paidAmount || 0) < Number(p.amount)))
      .sort((a, b) => {
        if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
        if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
        if (a.feeType === 'plot_possession' && b.feeType !== 'plot_possession') return 1;
        if (b.feeType === 'plot_possession' && a.feeType !== 'plot_possession') return -1;
        const timeA = a.dueDate ? new Date(a.dueDate).getTime() : 0;
        const timeB = b.dueDate ? new Date(b.dueDate).getTime() : 0;
        if (timeA !== timeB) return timeA - timeB;
        return (a.installmentNumber || 0) - (b.installmentNumber || 0);
      })
      .map((p) => ({
        id: p.id,
        feeType: p.feeType,
        installmentNumber: p.installmentNumber,
        dueDate: p.dueDate ? new Date(p.dueDate) : null,
        amount: Number(p.amount),
        paidAmount: Number(p.paidAmount),
        status: p.status,
      }));

    const res = allocateBalloon(amount, pendingInst);
    if (res.error) {
      throw new BadRequestException({ error: 'BALLOON_ENGINE_ERROR', message: res.error });
    }

    return {
      ok: true,
      allocations: res.allocations,
      fullyCovered: res.fullyCovered,
      coveredObligations: res.coveredObligations,
      coveredIdentifiers: res.coveredIdentifiers,
      onAccountOf: res.onAccountOf,
      partial: res.partial,
      preview: {
        ...res,
        allocations: res.allocations,
        onAccountOf: res.onAccountOf,
        coveredIdentifiers: res.coveredIdentifiers,
        remainingUnallocated: 0,
      },
    };
  }

  /**
   * GET /receipts/:id/file
   * Fetches the receipt file URL / signed URL on demand when admin clicks "View Bank Slip Image".
   */
  async getReceiptFile(id: string, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);

    if (!isSuper && !hasAuth && session.role !== 'customer') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have Receipt Verification Authority to view slip files.',
      });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const row = await tx.receiptSubmission.findUnique({
        where: { id },
        select: {
          id: true,
          receiptFileUrl: true,
          customerId: true,
          bookingId: true,
        },
      });
      if (!row) return { receipt: null, blockId: null };
      const bk = row.bookingId
        ? await tx.booking.findUnique({
            where: { id: row.bookingId },
            select: { plot: { select: { blockId: true } } },
          })
        : null;
      return { receipt: row, blockId: bk?.plot?.blockId ?? null };
    });

    const receipt = result.receipt;
    if (!receipt) {
      throw new NotFoundException({
        error: 'RECEIPT_NOT_FOUND',
        message: 'Receipt submission not found.',
      });
    }

    if (session.role === 'sub_admin') {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      if (!result.blockId || !assigned.includes(result.blockId)) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_BLOCK',
          message: 'You do not have administrative access to this plot block.',
        });
      }
    }

    if (session.role === 'customer' && receipt.customerId !== session.customerId) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Access denied to this receipt file.',
      });
    }

    let viewUrl = receipt.receiptFileUrl;
    if (!viewUrl) {
      throw new NotFoundException({
        error: 'FILE_NOT_FOUND',
        message: 'No file attached to this receipt.',
      });
    }

    // If viewUrl is a storage key or bucket reference, generate a signed view URL for the private bucket
    if (!viewUrl.startsWith('data:') && !viewUrl.startsWith('http://') && !viewUrl.startsWith('https://')) {
      const rawKey = viewUrl.includes('receipts:')
        ? viewUrl.split('receipts:')[1]
        : viewUrl.split('/receipts/')[1] || viewUrl;
      const cleanKey = rawKey.split('?')[0].trim();
      try {
        const signed = await this.storageService.generateSignedViewUrl({
          bucket: 'receipts',
          key: cleanKey,
        }, session);
        if (signed?.viewUrl) {
          viewUrl = signed.viewUrl;
        }
      } catch {
        // Fallback to existing viewUrl
      }
    }

    return {
      ok: true,
      receiptFileUrl: viewUrl,
    };
  }

  /**
   * 4. POST /receipts/:id/verify
   * Verify and approve a submitted payment receipt.
   * Generates official two-part slip, reconciles PaymentRecord, and logs audit.
   */
  async verifyReceipt(receiptId: string, dto: VerifyReceiptDto, session: any, idempotencyKey?: string) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);

    if (!isSuper && !hasAuth) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have Receipt Verification Authority to approve payment slips.',
      });
    }

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for receipt verification.',
      });
    }
    const cleanIdempotencyKey = idempotencyKey.trim();

    const hmacSecret = process.env.RECEIPT_HMAC_SECRET_V1?.trim();
    if (!hmacSecret) {
      throw new ServiceUnavailableException({
        error: 'RECEIPT_SIGNING_SECRET_MISSING',
        message: 'RECEIPT_HMAC_SECRET_V1 is not configured.',
      });
    }

    const rawOrigin = process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN?.trim()?.replace(/\/$/, '');
    if (
      !rawOrigin ||
      rawOrigin.includes('localhost') ||
      rawOrigin.includes('127.0.0.1') ||
      rawOrigin.includes('192.168')
    ) {
      throw new ServiceUnavailableException({
        error: 'PUBLIC_VERIFY_ORIGIN_INVALID',
        message: 'PUBLIC_RECEIPT_VERIFY_ORIGIN is not configured or contains an invalid address.',
      });
    }
    const verifyOrigin = rawOrigin;

    // Deterministic payload hash for body mismatch detection (409)
    const requestPayload = {
      notes: dto.notes ?? null,
      confirmPreviewDrift: Boolean(dto.confirmPreviewDrift),
    };
    const requestHash = crypto.createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');

    const now = new Date();
    const year = now.getFullYear();
    const formatVersion = Number(process.env.RECEIPT_NUMBER_FORMAT_VERSION || '2');

    let activeSlipNumber: string | null = null;
    let activeReservationId: string | null = null;
    let broadcastPayload: any = null;
    let finalReturnResult: any = null;

    try {
      const result = await this.prisma.withScopedSession(session, async (tx) => {
        // ── 1. IDEMPOTENCY LOCK & DEDUPLICATION ─────────────────────────────
        // Ensure two approvals of one receipt cannot both succeed
        const priorApproval = await tx.receiptApprovalIdempotency.findFirst({
          where: {
            receiptId,
            status: 'SUCCEEDED',
            NOT: { key: cleanIdempotencyKey },
          },
        });
        if (priorApproval) {
          throw new ConflictException({
            error: 'ALREADY_PROCESSED',
            message: 'Receipt has already been approved by another officer action.',
          });
        }

        // Lock / Reserve the idempotency row before other locks
        let idempRow = await tx.receiptApprovalIdempotency.findUnique({
          where: { key: cleanIdempotencyKey },
        });

        if (idempRow) {
          await tx.$executeRawUnsafe(
            `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
            cleanIdempotencyKey
          );
          idempRow = await tx.receiptApprovalIdempotency.findUnique({
            where: { key: cleanIdempotencyKey },
          });
        } else {
          try {
            idempRow = await tx.receiptApprovalIdempotency.create({
              data: {
                key: cleanIdempotencyKey,
                receiptId,
                status: 'PROCESSING',
                requestHash,
              },
            });
            await tx.$executeRawUnsafe(
              `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
              cleanIdempotencyKey
            );
          } catch (createErr: any) {
            if (createErr.code === 'P2002' || createErr.message?.includes('unique') || createErr.message?.includes('duplicate key')) {
              await tx.$executeRawUnsafe(
                `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
                cleanIdempotencyKey
              );
              idempRow = await tx.receiptApprovalIdempotency.findUnique({
                where: { key: cleanIdempotencyKey },
              });
            } else {
              throw createErr;
            }
          }
        }

        if (!idempRow) {
          throw new BadRequestException({
            error: 'IDEMPOTENCY_INIT_FAILED',
            message: 'Could not initialize idempotency context.',
          });
        }

        // Verify key association and payload consistency
        if (idempRow.receiptId !== receiptId) {
          throw new ConflictException({
            error: 'IDEMPOTENCY_KEY_MISMATCH',
            message: 'This Idempotency-Key is already associated with another receipt.',
          });
        }

        if (idempRow.requestHash && idempRow.requestHash !== requestHash) {
          throw new ConflictException({
            error: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
            message: 'Same idempotency key cannot be used with different request payload.',
          });
        }

        // Same key + same body = stored result
        if (idempRow.status === 'SUCCEEDED' && idempRow.response) {
          return { isReplay: true, storedResponse: idempRow.response };
        }

        // Advance row to PROCESSING
        await tx.receiptApprovalIdempotency.update({
          where: { key: cleanIdempotencyKey },
          data: {
            status: 'PROCESSING',
            requestHash,
          },
        });

        // ── 2. PRE-FETCH TO PREPARE LOCKS ──────────────────────────────────
        const preReceipt = await tx.receiptSubmission.findUnique({
          where: { id: receiptId },
          select: {
            id: true,
            status: true,
            bookingId: true,
            paymentRecordId: true,
            paymentKind: true,
          },
        });

        if (!preReceipt) {
          throw new NotFoundException({
            error: 'RECEIPT_NOT_FOUND',
            message: 'Receipt submission not found.',
          });
        }

        if (!isSuper) {
          const preBooking = preReceipt.bookingId
            ? await tx.booking.findUnique({
                where: { id: preReceipt.bookingId },
                select: { plot: { select: { blockId: true } } },
              })
            : null;
          const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
          if (!preBooking?.plot?.blockId || !assigned.includes(preBooking.plot.blockId)) {
            throw new ForbiddenException({
              error: 'FORBIDDEN_BLOCK',
              message: 'You do not have administrative access to this plot block.',
            });
          }
        }

        if (preReceipt.status !== 'pending') {
          throw new ConflictException({
            error: 'ALREADY_PROCESSED',
            message: `Receipt has already been ${preReceipt.status}.`,
          });
        }

        // ── 3. STRICT LOCK ORDER: booking → payment(s) by id → receipt ──────
        // A. Booking lock
        if (preReceipt.bookingId) {
          await tx.$queryRaw`SELECT 1 FROM "Booking" WHERE id = ${preReceipt.bookingId} FOR UPDATE;`;
        }

        // B. Payment(s) lock sorted by id ASC
        const paymentIdsToLock: string[] = [];
        if (preReceipt.paymentRecordId) {
          paymentIdsToLock.push(preReceipt.paymentRecordId);
        }
        if (preReceipt.paymentKind === 'balloon') {
          const balloonPayments = await tx.paymentRecord.findMany({
            where: {
              bookingId: preReceipt.bookingId,
              feeType: { in: ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'] },
              status: { in: ['pending', 'overdue', 'partially_paid'] },
            },
            select: { id: true },
          });
          for (const bp of balloonPayments) {
            paymentIdsToLock.push(bp.id);
          }
        }
        const uniqueSortedPaymentIds = Array.from(new Set(paymentIdsToLock)).sort();
        for (const pid of uniqueSortedPaymentIds) {
          await tx.$queryRaw`SELECT 1 FROM "PaymentRecord" WHERE id = ${pid} FOR UPDATE;`;
        }

        // C. Receipt lock
        await tx.$queryRaw`SELECT 1 FROM "ReceiptSubmission" WHERE id = ${receiptId} FOR UPDATE;`;

        // Re-check after receipt lock that it is still pending
        const receipt = await tx.receiptSubmission.findUnique({
          where: { id: receiptId },
          select: {
            id: true,
            status: true,
            paymentKind: true,
            bookingId: true,
            paymentRecordId: true,
            amount: true,
            paymentDate: true,
            transactionRef: true,
            depositoryBank: true,
            customerId: true,
            previewData: true,
            replacesReceiptId: true,
            customer: {
              select: {
                id: true,
                fullName: true,
                membershipNo: true,
                phone: true,
                cnic: true,
                strikeCount: true,
                fatherOrHusbandName: true,
              },
            },
          },
        });

        if (!receipt || receipt.status !== 'pending') {
          throw new ConflictException({
            error: 'ALREADY_PROCESSED',
            message: `Receipt has already been ${receipt?.status || 'processed'}.`,
          });
        }

        // ── 4. RESERVE SLIP NUMBER (3 tries on unique collision, then 503) ──
        // Acquire transaction-scoped advisory lock to prevent concurrent slip allocation race
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))`;

        let slipNumber: string | null = null;
        let reservationId: string | null = null;

        for (let attempt = 1; attempt <= 3; attempt++) {
          const candidate = formatVersion === 2
            ? generateSlipNumber(year)
            : `PV-SLIP-${year}-${Math.floor(1000 + Math.random() * 9000)}`;

          // Check against pre-existing receipts in ReceiptSubmission and ManualReceipt
          const existingInReceipts = await tx.receiptSubmission.findUnique({
            where: { slipNumber: candidate },
            select: { id: true },
          });
          const existingInManual = await tx.manualReceipt.findUnique({
            where: { slipNumber: candidate },
            select: { id: true },
          });
          if (existingInReceipts || existingInManual) {
            if (attempt === 3) {
              throw new ServiceUnavailableException({
                error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
                message: 'Unable to reserve a unique slip number after 3 attempts. Please retry.',
              });
            }
            continue;
          }

          try {
            const resRow = await tx.receiptNumberReservation.create({
              data: {
                slipNumber: candidate,
                status: 'RESERVED',
                receiptId: receipt.id,
              },
            });
            slipNumber = candidate;
            reservationId = resRow.id;
            activeSlipNumber = candidate;
            activeReservationId = resRow.id;
            break;
          } catch (resErr: any) {
            if (resErr.code === 'P2002' || resErr.message?.includes('unique') || resErr.message?.includes('duplicate key')) {
              if (attempt === 3) {
                throw new ServiceUnavailableException({
                  error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
                  message: 'Unable to reserve a unique slip number after 3 attempts. Please retry.',
                });
              }
              continue; // retry only the reservation!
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

        const hexA = Math.random().toString(16).substring(2, 6).toUpperCase();
        const hexB = Math.random().toString(16).substring(2, 6).toUpperCase();
        const securityHash = `PV-SEC-${hexA}-${hexB}-${Date.now().toString().slice(-4)}`;

        const verificationToken = crypto.randomBytes(32).toString('base64url');
        const qrTarget = `${verifyOrigin}/verify/${verificationToken}`;

        const booking = await tx.booking.findUnique({
          where: { id: receipt.bookingId },
          include: { plot: { include: { block: true } } },
        });
        const plotId = booking?.plotId || booking?.plot?.id || null;
        const plotNumber = booking?.plot?.plotNumber || null;
        const blockName = booking?.plot?.block?.name || booking?.plot?.blockId || null;
        const plotSize = booking?.plot?.size || null;
        const plotCategory = booking?.plot?.category || null;

        const rawCnic = receipt.customer?.cnic || '';
        const cnicDigits = rawCnic.replace(/\D/g, '');
        const cnicLast4Snapshot = cnicDigits.length >= 4 ? cnicDigits.slice(-4) : (cnicDigits || null);
        const issuedByName = stripRoleFromOfficerName(session.fullName || session.username || null) || null;
        const issuedByAdminId = session.adminId || session.username || null;

        // ── 5. UPDATE RECEIPT, PAYMENT, ALLOCATION, AUDIT IN SAME TX ────────
        // Save initial snapshots and approval
        await tx.receiptSubmission.update({
          where: { id: receiptId },
          data: {
            status: 'verified',
            verifiedByAdminId: issuedByAdminId,
            verifiedAt: now,
            slipNumber,
            slipNumberFormatVersion: formatVersion,
            securityHash,
            verificationToken,
            qrTarget,
            memberNameSnapshot: receipt.customer?.fullName ?? null,
            membershipNumberSnapshot: receipt.customer?.membershipNo ?? null,
            cnicLast4Snapshot,
            plotNumberSnapshot: plotNumber,
            blockNameSnapshot: blockName,
            amountSnapshot: receipt.amount,
            paymentDateSnapshot: receipt.paymentDate,
            paymentRecordIdSnapshot: receipt.paymentRecordId ?? null,
            issuedByNameSnapshot: issuedByName,
            issuedAtSnapshot: now,
          },
        });

        // Read issuedAt from the database, not from new Date() in the fingerprint
        const dbRow = await tx.receiptSubmission.findUnique({
          where: { id: receiptId },
          select: { issuedAtSnapshot: true },
        });
        const dbIssuedAt = dbRow?.issuedAtSnapshot || now;

        // Build canonical string
        const canonicalString = buildReceiptCanonicalString({
          receiptId: receipt.id,
          slipNumber,
          memberId: receipt.customerId,
          memberName: receipt.customer?.fullName,
          membershipNumber: receipt.customer?.membershipNo,
          amount: receipt.amount,
          paymentDate: receipt.paymentDate,
          plotId,
          plotNumber,
          paymentRecordId: receipt.paymentRecordId,
          issuedByAdminId,
          issuedByName,
          issuedAt: dbIssuedAt,
        });

        // Compute HMAC
        const integrityHash = computeReceiptHmac(canonicalString, hmacSecret);
        const hashKeyVersion = 1;

        // Save integrityHash & hashKeyVersion
        const updatedReceipt = await tx.receiptSubmission.update({
          where: { id: receiptId },
          data: {
            integrityHash,
            hashKeyVersion,
          },
          select: lightweightReceiptSelect,
        });

        let finalAllocations: any = null;
        if (receipt.paymentKind === 'balloon') {
          const payments = await tx.paymentRecord.findMany({
            where: {
              bookingId: receipt.bookingId,
              feeType: { in: ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'] },
              status: { in: ['pending', 'overdue', 'partially_paid'] },
            },
          });
          const pendingInst = payments
            .sort((a, b) => {
              if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
              if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
              const timeA = a.dueDate ? new Date(a.dueDate).getTime() : 0;
              const timeB = b.dueDate ? new Date(b.dueDate).getTime() : 0;
              if (timeA !== timeB) return timeA - timeB;
              return (a.installmentNumber || 0) - (b.installmentNumber || 0);
            })
            .map((p) => ({
              id: p.id,
              feeType: p.feeType,
              installmentNumber: p.installmentNumber,
              dueDate: p.dueDate ? new Date(p.dueDate) : null,
              amount: Number(p.amount),
              paidAmount: Number(p.paidAmount),
              status: p.status,
            }));

          const balloonAmount = Number(receipt.amount);

          if (balloonAmount > 0 && pendingInst.length > 0) {
            const engineResult = allocateBalloon(balloonAmount, pendingInst);
            if (engineResult.error) {
              throw new UnprocessableEntityException({ error: 'BALLOON_ERROR', message: engineResult.error });
            }

            const oldPreview = receipt.previewData || { allocations: [] };
            const sortAllocations = (a: any[]) =>
              [...a].map((alloc) => ({
                paymentRecordId: alloc.paymentRecordId,
                amountApplied: alloc.amountApplied,
                allocationType: alloc.allocationType,
              })).sort((x, y) => x.paymentRecordId.localeCompare(y.paymentRecordId));

            const oldSorted = JSON.stringify(sortAllocations((oldPreview as any).allocations || []));
            const newSorted = JSON.stringify(sortAllocations(engineResult.allocations));

            if (oldSorted !== newSorted && !dto.confirmPreviewDrift) {
              throw new ConflictException({
                error: 'PREVIEW_DRIFT',
                message: 'The customer schedule has changed since they submitted this receipt. Review the updated allocations and confirm.',
                newPreview: engineResult,
              });
            }
            finalAllocations = engineResult.allocations;
          } else {
            finalAllocations = [];
          }

          if (finalAllocations && finalAllocations.length > 0) {
            // Write the allocations in one batch
            const allocationsToInsert = finalAllocations.map((alloc: any) => ({
              id: crypto.randomUUID ? crypto.randomUUID() : `alloc-${receiptId}-${alloc.paymentRecordId}-${Date.now()}`,
              receiptId,
              paymentRecordId: alloc.paymentRecordId,
              amountApplied: alloc.amountApplied,
              allocationType: alloc.allocationType,
            }));
            await tx.paymentAllocation.createMany({
              data: allocationsToInsert,
            });

            // Update the affected bills
            const paymentMap = new Map(payments.map((p) => [p.id, p]));
            await Promise.all(
              finalAllocations.map(async (alloc: any) => {
                const currentPr = paymentMap.get(alloc.paymentRecordId);
                if (currentPr) {
                  const newPaidAmount = Math.round((Number(currentPr.paidAmount || 0) + Number(alloc.amountApplied)) * 100) / 100;
                  const targetAmount = Math.round(Number(currentPr.amount) * 100) / 100;
                  const newStatus = newPaidAmount >= targetAmount ? 'paid' : 'partially_paid';
                  return tx.paymentRecord.update({
                    where: { id: currentPr.id },
                    data: {
                      paidAmount: newPaidAmount,
                      status: newStatus,
                      paidDate: currentPr.paidDate ?? receipt.paymentDate,
                      transactionRef: currentPr.transactionRef ?? receipt.transactionRef,
                    },
                  });
                }
              }),
            );
          }
        }

        let paymentFeeType: string | null = null;
        if (receipt.paymentRecordId && receipt.paymentKind !== 'balloon') {
          const currentPr = await tx.paymentRecord.findUnique({
            where: { id: receipt.paymentRecordId },
          });
          if (currentPr) {
            paymentFeeType = currentPr.feeType;
            const existingPaid = Math.round(Number(currentPr.paidAmount || 0) * 100) / 100;
            const targetAmount = Math.round(Number(currentPr.amount) * 100) / 100;

            // Guard: Record Only / already settled bills must not double-count
            let amountToApply = Math.round(Number(receipt.amount) * 100) / 100;
            if (currentPr.status === 'paid' && existingPaid >= targetAmount) {
              amountToApply = 0;
            } else if (receipt.replacesReceiptId || existingPaid + amountToApply > targetAmount) {
              const needed = Math.max(0, targetAmount - existingPaid);
              amountToApply = Math.min(amountToApply, needed);
            }

            const newPaidAmount = Math.round((existingPaid + amountToApply) * 100) / 100;
            const isFullyPaid = newPaidAmount >= targetAmount;
            const newStatus = isFullyPaid ? 'paid' : (newPaidAmount > 0 ? 'partially_paid' : currentPr.status);

            await tx.paymentRecord.update({
              where: { id: receipt.paymentRecordId },
              data: {
                status: newStatus,
                paidAmount: newPaidAmount,
                paidDate: currentPr.paidDate ?? receipt.paymentDate,
                transactionRef: currentPr.transactionRef ?? receipt.transactionRef,
              },
            });
          }
        }

        let plotPromoted = false;
        try {
          plotPromoted = await maybeAllotIfFullyPaid(
            tx,
            receipt.bookingId,
            session.adminId || session.username || 'system',
          );
        } catch (allotErr) {
          // auto-allot failure shouldn't abort receipt verification
        }

        let promotedPlotId: string | null = null;
        let promotedPlotNumber: string | null = null;
        let promotedBlockId: string | null = null;

        if (plotPromoted && booking?.plot) {
          promotedPlotId = booking.plot.id;
          promotedPlotNumber = booking.plot.plotNumber;
          promotedBlockId = booking.plot.blockId;

          const promoDetails =
            booking.paymentType === 'one_time'
              ? `Plot ${booking.plot.plotNumber} auto-promoted from booked to allotted — full payment cleared via receipt ${receiptId} (${slipNumber})`
              : `Plot ${booking.plot.plotNumber} auto-promoted from booked to allotted — all installment and possession payments cleared via receipt ${receiptId} (${slipNumber})`;

          await tx.auditEntry.create({
            data: {
              actorId: session.adminId || session.username,
              actorName: session.fullName || session.username,
              actorRole: session.role,
              action: 'PLOT_STATUS_CHANGED',
              entityType: 'plot',
              entityId: booking.plot.id,
              details: promoDetails,
              oldValue: { status: 'booked' },
              newValue: { status: 'allotted' },
            },
          });
        }

        const method = (receipt as any).depositoryBank?.toLowerCase().includes('cash') ? 'cash' : 'bank';
        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'RECEIPT_VERIFIED',
            entityType: 'receipt',
            entityId: receiptId,
            details: `Verified payment receipt ${receiptId} (${slipNumber}) for Member ${receipt.customer?.fullName || receipt.customerId} - Plot ${plotNumber || 'N/A'} - PKR ${Number(receipt.amount).toLocaleString()}`,
            newValue: {
              slipNumber,
              securityHash,
              verifiedBy: session.fullName || session.username,
              adminId: session.adminId || session.username,
              memberId: receipt.customerId,
              memberName: receipt.customer?.fullName || receipt.customerId,
              plotId,
              plotNumber,
              amount: Number(receipt.amount),
              method,
              referenceId: receipt.transactionRef || null,
            },
          },
        });

        if (receipt.replacesReceiptId) {
          await tx.auditEntry.create({
            data: {
              actorId: session.adminId || session.username,
              actorName: session.fullName || session.username,
              actorRole: session.role,
              action: 'RECEIPT_REPLACED',
              entityType: 'receipt',
              entityId: receipt.replacesReceiptId,
              details: `Declined receipt ${receipt.replacesReceiptId} successfully replaced by verified receipt ${receiptId} (${slipNumber})`,
              newValue: {
                replacementReceiptId: receiptId,
                slipNumber,
              },
            },
          });
        }

        // CONSUME RESERVATION
        await tx.receiptNumberReservation.update({
          where: { id: reservationId },
          data: { status: 'CONSUMED' },
        });

        const securityHashDisplay = integrityHash
          ? integrityHash.substring(0, 16)
          : securityHash;

        const responsePayload = {
          ok: true,
          plotPromoted: plotPromoted || false,
          promotedPlotId: promotedPlotId || null,
          promotedPlotNumber: promotedPlotNumber || null,
          receipt: {
            ...updatedReceipt,
            verifiedByAdminName: issuedByName || session.fullName || session.username,
            customerName: receipt.customer?.fullName,
            membershipNo: receipt.customer?.membershipNo,
            customerCnic: receipt.customer?.cnic,
            fatherOrHusbandName: receipt.customer?.fatherOrHusbandName,
            customer: receipt.customer,
            plotNumber,
            blockName,
            plotSize,
            plotCategory,
            feeType: paymentFeeType,
            verificationToken,
            qrTarget,
            hashKeyVersion,
            securityHashDisplay,
            slip: {
              slipNumber,
              securityHash,
              securityHashDisplay,
              hashKeyVersion,
              verificationToken,
              qrTarget,
              generatedAt: dbIssuedAt.toISOString(),
              qrPayload: qrTarget,
              verifiedBy: issuedByName || session.fullName || session.username,
              societyAuthorityStamp: `OFFICIAL SOCIETY VERIFICATION • REG NO 411 KPK • VERIFIED BY ${(session.fullName || session.username).toUpperCase()}`,
            },
          },
        };

        // MARK IDEMPOTENCY RECORD SUCCEEDED WITH STORED RESULT
        await tx.receiptApprovalIdempotency.update({
          where: { key: cleanIdempotencyKey },
          data: {
            status: 'SUCCEEDED',
            response: responsePayload,
          },
        });

        broadcastPayload = {
          receiptId: updatedReceipt.id,
          customerId: receipt.customerId,
          bookingId: receipt.bookingId,
          slipNumber,
          plotId,
          plotPromoted,
          promotedPlotId,
          promotedBlockId,
        };

        return { isReplay: false, response: responsePayload };
      });

      if (result.isReplay) {
        return result.storedResponse;
      }
      finalReturnResult = result.response;
    } catch (err: any) {
      // ON FAIL: receipt stays pending, payment unpaid, mark reservation ABANDONED
      if (activeSlipNumber) {
        try {
          await this.prisma.withScopedSession(session, async (failTx) => {
            await failTx.receiptNumberReservation.upsert({
              where: { slipNumber: activeSlipNumber! },
              update: { status: 'ABANDONED' },
              create: {
                slipNumber: activeSlipNumber!,
                receiptId,
                status: 'ABANDONED',
              },
            });
          });
        } catch {
          // ignore secondary update failure
        }
      }

      try {
        await this.prisma.withScopedSession(session, async (failTx) => {
          await failTx.receiptApprovalIdempotency.upsert({
            where: { key: cleanIdempotencyKey },
            update: { status: 'FAILED' },
            create: {
              key: cleanIdempotencyKey,
              receiptId,
              status: 'FAILED',
              requestHash,
            },
          });
        });
      } catch {
        // ignore secondary update failure
      }

      throw err;
    }

    // ── 6. BROADCAST ONLY AFTER COMMIT ────────────────────────────────────
    if (broadcastPayload) {
      await this.realtime.broadcast('receipts', 'RECEIPT_VERIFIED', {
        receiptId: broadcastPayload.receiptId,
        customerId: broadcastPayload.customerId,
        slipNumber: broadcastPayload.slipNumber,
      });

      await this.realtime.broadcast('plots', 'PAYMENT_RECORD_UPDATED', {
        customerId: broadcastPayload.customerId,
        bookingId: broadcastPayload.bookingId,
        plotId: broadcastPayload.plotId,
      });

      if (broadcastPayload.plotPromoted && broadcastPayload.promotedPlotId) {
        await this.realtime.broadcast(`block:${broadcastPayload.promotedBlockId}`, 'PLOT_STATUS_CHANGED', {
          plotId: broadcastPayload.promotedPlotId,
          status: 'allotted',
        });
        await this.realtime.broadcast('plots', 'PLOT_STATUS_CHANGED', {
          plotId: broadcastPayload.promotedPlotId,
          status: 'allotted',
        });
      }
    }

    return finalReturnResult;
  }

  /**
   * 4b. POST /receipts/:id/cancel
   * Cancel an already verified receipt and undo its payment.
   * Only super_admin may call.
   */
  async cancelReceipt(
    receiptId: string,
    dto: CancelReceiptDto,
    session: any,
    idempotencyKey?: string,
  ) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);
    if (!isSuper && !hasAuth) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only authorized administrators can cancel a receipt.',
      });
    }

    if (
      !dto.reasonCode ||
      !['administrative_error', 'duplicate_receipt'].includes(dto.reasonCode)
    ) {
      throw new BadRequestException({
        error: 'INVALID_REASON_CODE',
        message: 'reasonCode must be either administrative_error or duplicate_receipt.',
      });
    }

    if (!dto.reason || typeof dto.reason !== 'string' || !dto.reason.trim()) {
      throw new BadRequestException({
        error: 'INVALID_REASON',
        message: 'Reason must be non-empty.',
      });
    }

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for receipt cancellation.',
      });
    }
    const cleanIdempotencyKey = idempotencyKey.trim();

    const requestPayload = {
      action: 'cancel',
      reasonCode: dto.reasonCode,
      reason: dto.reason.trim(),
    };
    const requestHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(requestPayload))
      .digest('hex');

    return await this.prisma.withScopedSession(session, async (tx) => {
      // ── 1. IDEMPOTENCY LOCK & DEDUPLICATION ──────────────────────────────
      let idempRow = await tx.receiptApprovalIdempotency.findUnique({
        where: { key: cleanIdempotencyKey },
      });

      if (idempRow) {
        await tx.$executeRawUnsafe(
          `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
          cleanIdempotencyKey,
        );
        idempRow = await tx.receiptApprovalIdempotency.findUnique({
          where: { key: cleanIdempotencyKey },
        });
      } else {
        try {
          idempRow = await tx.receiptApprovalIdempotency.create({
            data: {
              key: cleanIdempotencyKey,
              receiptId,
              status: 'PROCESSING',
              requestHash,
            },
          });
          await tx.$executeRawUnsafe(
            `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
            cleanIdempotencyKey,
          );
        } catch (createErr: any) {
          if (
            createErr.code === 'P2002' ||
            createErr.message?.includes('unique') ||
            createErr.message?.includes('duplicate key')
          ) {
            await tx.$executeRawUnsafe(
              `SELECT 1 FROM "ReceiptApprovalIdempotency" WHERE "key" = $1 FOR UPDATE`,
              cleanIdempotencyKey,
            );
            idempRow = await tx.receiptApprovalIdempotency.findUnique({
              where: { key: cleanIdempotencyKey },
            });
          } else {
            throw createErr;
          }
        }
      }

      if (!idempRow) {
        throw new BadRequestException({
          error: 'IDEMPOTENCY_INIT_FAILED',
          message: 'Could not initialize idempotency context.',
        });
      }

      if (idempRow.receiptId !== receiptId) {
        throw new ConflictException({
          error: 'IDEMPOTENCY_KEY_MISMATCH',
          message: 'This Idempotency-Key is already associated with another receipt.',
        });
      }

      if (idempRow.requestHash && idempRow.requestHash !== requestHash) {
        throw new ConflictException({
          error: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
          message: 'Same idempotency key cannot be used with different request payload.',
        });
      }

      if (idempRow.status === 'SUCCEEDED' && idempRow.response) {
        return idempRow.response;
      }

      await tx.receiptApprovalIdempotency.update({
        where: { key: cleanIdempotencyKey },
        data: {
          status: 'PROCESSING',
          requestHash,
        },
      });

      // ── 2. PRE-FETCH TO PREPARE LOCK ORDER & SCOPE CHECK ───────────────────
      const preReceipt = await tx.receiptSubmission.findUnique({
        where: { id: receiptId },
        select: {
          id: true,
          bookingId: true,
          paymentRecordId: true,
          status: true,
          allocations: {
            select: { paymentRecordId: true },
          },
        },
      });

      if (!preReceipt) {
        throw new NotFoundException({
          error: 'RECEIPT_NOT_FOUND',
          message: 'Receipt submission not found.',
        });
      }

      if (!isSuper) {
        const preBooking = preReceipt.bookingId
          ? await tx.booking.findUnique({
              where: { id: preReceipt.bookingId },
              select: { plot: { select: { blockId: true } } },
            })
          : null;
        const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
        if (!preBooking?.plot?.blockId || !assigned.includes(preBooking.plot.blockId)) {
          throw new ForbiddenException({
            error: 'FORBIDDEN_BLOCK',
            message: 'You do not have administrative access to this plot block.',
          });
        }
      }

      // ── 3. STRICT LOCK ORDER: Booking → Payment(s) sorted by id ASC → Receipt ─
      if (preReceipt.bookingId) {
        await tx.$executeRawUnsafe(
          `SELECT 1 FROM "Booking" WHERE id = $1 FOR UPDATE`,
          preReceipt.bookingId,
        );
      }

      const paymentIdsToLock = Array.from(
        new Set([
          ...(preReceipt.paymentRecordId ? [preReceipt.paymentRecordId] : []),
          ...((preReceipt.allocations || []).map((a) => a.paymentRecordId)),
        ]),
      ).sort();

      for (const pid of paymentIdsToLock) {
        await tx.$executeRawUnsafe(
          `SELECT 1 FROM "PaymentRecord" WHERE id = $1 FOR UPDATE`,
          pid,
        );
      }

      await tx.$executeRawUnsafe(
        `SELECT 1 FROM "ReceiptSubmission" WHERE id = $1 FOR UPDATE`,
        receiptId,
      );

      // Re-fetch receipt with full details
      const receipt = await tx.receiptSubmission.findUnique({
        where: { id: receiptId },
        include: {
          customer: true,
          allocations: true,
        },
      });

      if (!receipt) {
        throw new NotFoundException({
          error: 'RECEIPT_NOT_FOUND',
          message: 'Receipt submission not found.',
        });
      }

      // ── 4. 409 GUARDS (ALL VALIDATION BEFORE ANY MUTATION) ──────────────
      // If status is pending, rejected, cancelled, replaced, or payment_reversed: return 409
      if (receipt.status !== 'verified') {
        throw new ConflictException({
          error: 'RECEIPT_NOT_VERIFIED',
          message: `Cannot cancel receipt with status '${receipt.status}'. Only verified receipts can be cancelled.`,
        });
      }

      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);

      const isBalloonReceipt =
        receipt.paymentKind === 'balloon' ||
        (receipt.allocations && receipt.allocations.length > 0);

      let regularPayment: any = null;
      const balloonPaymentMap = new Map<string, any>();

      if (isBalloonReceipt) {
        const allocations = receipt.allocations || [];
        for (const alloc of allocations) {
          const p = await tx.paymentRecord.findUnique({
            where: { id: alloc.paymentRecordId },
          });
          if (!p) {
            throw new ConflictException({
              error: 'PAYMENT_RECORD_NOT_FOUND',
              message: `Associated payment record ${alloc.paymentRecordId} not found.`,
            });
          }
          balloonPaymentMap.set(alloc.paymentRecordId, p);
        }
      } else {
        if (!receipt.paymentRecordId) {
          throw new ConflictException({
            error: 'NO_PAYMENT_RECORD',
            message: 'Receipt has no associated payment record.',
          });
        }

        const payment = await tx.paymentRecord.findUnique({
          where: { id: receipt.paymentRecordId },
        });

        if (!payment) {
          throw new ConflictException({
            error: 'PAYMENT_RECORD_NOT_FOUND',
            message: 'Associated payment record not found.',
          });
        }

        // If paidAmount is not equal to this receipt's amount: return 409
        if (Number(payment.paidAmount) !== Number(receipt.amount)) {
          throw new ConflictException({
            error: 'PAID_AMOUNT_MISMATCH',
            message: 'Payment record paidAmount does not match receipt amount.',
          });
        }

        // If another verified receipt points at the same paymentRecordId: return 409
        const conflictingReceipt = await tx.receiptSubmission.findFirst({
          where: {
            paymentRecordId: receipt.paymentRecordId,
            status: 'verified',
            NOT: { id: receipt.id },
          },
        });

        if (conflictingReceipt) {
          throw new ConflictException({
            error: 'CONFLICTING_RECEIPT',
            message: 'Another verified receipt points to the same payment record.',
          });
        }

        // If paidDate does not match this receipt's payment date, or transactionRef does not match: return 409
        const paymentDateStr = payment.paidDate
          ? (payment.paidDate instanceof Date
              ? payment.paidDate.toISOString().split('T')[0]
              : String(payment.paidDate).split('T')[0])
          : null;
        const receiptDateStr = receipt.paymentDate
          ? (receipt.paymentDate instanceof Date
              ? receipt.paymentDate.toISOString().split('T')[0]
              : String(receipt.paymentDate).split('T')[0])
          : null;

        if (!paymentDateStr || paymentDateStr !== receiptDateStr) {
          throw new ConflictException({
            error: 'PAID_DATE_MISMATCH',
            message: 'Payment record paidDate does not match receipt paymentDate.',
          });
        }

        if (
          !payment.transactionRef ||
          payment.transactionRef.trim() !== receipt.transactionRef.trim()
        ) {
          throw new ConflictException({
            error: 'TRANSACTION_REF_MISMATCH',
            message: 'Payment record transactionRef does not match receipt transactionRef.',
          });
        }

        regularPayment = payment;
      }

      // ── 5. EXECUTE CANCELLATION & PAYMENT ROLLBACK ───────────────────────
      // A. Receipt status becomes cancelled FIRST, synchronized to DB UTC clock so
      //    trg_payment_record_financial_guard() reliably detects it in both regular & balloon paths.
      const [{ dbUtcNow }] = await tx.$queryRaw<Array<{ dbUtcNow: Date }>>`
        SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS "dbUtcNow"
      `;
      const now = dbUtcNow || new Date();

      const updatedReceipt = await tx.receiptSubmission.update({
        where: { id: receiptId },
        data: {
          status: 'cancelled',
          cancelledAt: now,
          cancelledByAdminId: session.adminId || session.username,
          cancellationReasonCode: dto.reasonCode,
          cancellationReason: dto.reason.trim(),
        },
      });
      await tx.$executeRaw`
        UPDATE public."ReceiptSubmission"
        SET "cancelledAt" = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE id = ${receiptId}
      `;

      let updatedPayment: any = null;

      if (isBalloonReceipt) {
        // ── 5A. MULTI-INSTALLMENT BALLOON PAYMENT ROLLBACK ──────────────────
        const allocations = receipt.allocations || [];
        for (const alloc of allocations) {
          const payment = balloonPaymentMap.get(alloc.paymentRecordId);
          if (!payment) continue;

          const remainingPaid = Math.max(
            0,
            Number(payment.paidAmount || 0) - Number(alloc.amountApplied),
          );
          const isOverdue = payment.dueDate ? new Date(payment.dueDate) < startOfToday : false;
          const isFullyPaid = remainingPaid >= Number(payment.amount);
          const newPaymentStatus = isFullyPaid
            ? 'paid'
            : remainingPaid > 0
              ? 'partially_paid'
              : isOverdue
                ? 'overdue'
                : 'pending';

          const updated = await tx.paymentRecord.update({
            where: { id: payment.id },
            data: {
              status: newPaymentStatus,
              paidAmount: remainingPaid,
              paidDate: remainingPaid > 0 ? payment.paidDate : null,
              transactionRef: remainingPaid > 0 ? payment.transactionRef : null,
            },
          });

          if (!updatedPayment) {
            updatedPayment = updated;
          }
        }

        if (!updatedPayment) {
          updatedPayment = { id: receiptId, status: 'cancelled', paidAmount: 0 };
        }
      } else {
        // ── 5B. REGULAR SINGLE-BILL RECEIPT ROLLBACK ────────────────────────
        const payment = regularPayment;
        const isOverdue = payment.dueDate ? new Date(payment.dueDate) < startOfToday : false;
        const remainingPaid = Math.max(0, Number(payment.paidAmount || 0) - Number(receipt.amount));
        const isFullyPaid = remainingPaid >= Number(payment.amount);
        const newPaymentStatus = isFullyPaid
          ? 'paid'
          : remainingPaid > 0
            ? 'partially_paid'
            : isOverdue
              ? 'overdue'
              : 'pending';

        updatedPayment = await tx.paymentRecord.update({
          where: { id: payment.id },
          data: {
            status: newPaymentStatus,
            paidAmount: remainingPaid,
            paidDate: remainingPaid > 0 ? payment.paidDate : null,
            transactionRef: remainingPaid > 0 ? payment.transactionRef : null,
          },
        });
      }

      // C. Change the plot from allotted to booked only when the latest PlotStatusHistory entry
      // is the automatic booked-to-allotted entry for this booking and the booking is no longer fully paid.
      let plotReverted = false;
      const booking = receipt.bookingId
        ? await tx.booking.findUnique({
            where: { id: receipt.bookingId },
            include: { plot: true },
          })
        : null;

      if (booking?.plot && booking.plot.status === PlotStatus.allotted) {
        let shouldRevert = false;

        if (booking.paymentType === 'installment') {
          // Installment booking: revert when any plot_downpayment, plot_installment, plot_biannual, or plot_possession row is missing, not paid, or paidAmount < amount.
          // Cancelling one installment receipt reverts the plot to booked.
          // Cancelling the possession receipt reverts the plot to booked.
          // If every one of those bills is still fully paid, do not revert.
          const installmentRecords = await tx.paymentRecord.findMany({
            where: {
              bookingId: booking.id,
              feeType: {
                in: ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'],
              },
            },
          });

          const hasPossession = installmentRecords.some((r) => r.feeType === 'plot_possession');
          const allPaid =
            installmentRecords.length > 0 &&
            hasPossession &&
            installmentRecords.every(
              (r) => r.status === 'paid' && Number(r.paidAmount) >= Number(r.amount),
            );

          if (!allPaid) {
            shouldRevert = true;
          }
        }

        if (shouldRevert) {
          const slip = receipt.slipNumber || receipt.id;
          await updatePlotStatus(tx, {
            plotId: booking.plot.id,
            fromStatus: PlotStatus.allotted,
            toStatus: PlotStatus.booked,
            changedBy: session.adminId || session.username || 'system',
            source: 'receipt_cancellation_undo_allot',
            reason: `Receipt ${slip} cancelled; booking ${booking.id} is no longer fully paid.`,
          });

          await tx.auditEntry.create({
            data: {
              actorId: session.adminId || session.username,
              actorName: session.fullName || session.username,
              actorRole: session.role,
              action: 'PLOT_STATUS_CHANGED',
              entityType: 'plot',
              entityId: booking.plot.id,
              details: `Plot ${booking.plot.plotNumber} reverted from 'allotted' to 'booked' due to cancellation of receipt ${receipt.slipNumber || receiptId}`,
              oldValue: { status: 'allotted' },
              newValue: { status: 'booked' },
            },
          });

          plotReverted = true;
        }
      }

      // D. AuditEntry in the same transaction
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'RECEIPT_CANCELLED',
          entityType: 'receipt',
          entityId: receiptId,
          details: `Cancelled receipt ${receipt.slipNumber || receiptId} (${dto.reasonCode}): ${dto.reason.trim()}`,
          oldValue: { status: receipt.status },
          newValue: {
            status: 'cancelled',
            slipNumber: receipt.slipNumber,
            reasonCode: dto.reasonCode,
            reason: dto.reason.trim(),
            cancelledBy: session.adminId || session.username,
            cancelledAt: now.toISOString(),
          },
        },
      });

      // E. Persist response in Idempotency row
      const responsePayload = {
        ok: true,
        receipt: {
          id: updatedReceipt.id,
          slipNumber: updatedReceipt.slipNumber,
          status: updatedReceipt.status,
          cancelledAt: updatedReceipt.cancelledAt,
          cancellationReasonCode: updatedReceipt.cancellationReasonCode,
        },
        paymentRecord: {
          id: updatedPayment.id,
          status: updatedPayment.status,
          paidAmount: Number(updatedPayment.paidAmount),
          paidDate: updatedPayment.paidDate,
          transactionRef: updatedPayment.transactionRef,
        },
        plotReverted,
      };

      await tx.receiptApprovalIdempotency.update({
        where: { key: cleanIdempotencyKey },
        data: {
          status: 'SUCCEEDED',
          response: responsePayload,
        },
      });

      return responsePayload;
    });
  }

  /**
   * 5. POST /receipts/:id/reject
   * Reject a submitted payment receipt with reason.
   * Optionally assigns a strike to the member in the same transaction.
   */
  async rejectReceipt(receiptId: string, dto: RejectReceiptDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);

    if (!isSuper && !hasAuth) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have Receipt Verification Authority to reject receipts.',
      });
    }

    const receipt = await this.prisma.withScopedSession(session, async (tx) => {
      const row = await tx.receiptSubmission.findUnique({
        where: { id: receiptId },
        select: {
          id: true,
          status: true,
          bookingId: true,
          customerId: true,
          customer: {
            select: {
              id: true,
              fullName: true,
              membershipNo: true,
              strikeCount: true,
            },
          },
        },
      });
      if (!row) return null;
      const bk = row.bookingId
        ? await tx.booking.findUnique({
            where: { id: row.bookingId },
            select: { plot: { select: { blockId: true } } },
          })
        : null;
      return { ...row, blockId: bk?.plot?.blockId ?? null };
    });

    if (!receipt) {
      throw new NotFoundException({
        error: 'RECEIPT_NOT_FOUND',
        message: 'Receipt submission not found.',
      });
    }

    if (!isSuper) {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      if (!receipt.blockId || !assigned.includes(receipt.blockId)) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_BLOCK',
          message: 'You do not have administrative access to this plot block.',
        });
      }
    }

    if (receipt.status !== 'pending') {
      throw new ConflictException({
        error: 'ALREADY_PROCESSED',
        message: `Receipt has already been ${receipt.status}.`,
      });
    }

    const now = new Date();
    const reasonStr = (dto.reason || 'Payment details could not be reconciled with bank statements.').trim();
    const strikeReasonStr = (dto.strikeReason || reasonStr).trim();

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Atomic Pessimistic Lock & Conditional Update: transition must be strictly pending -> rejected
      await tx.$queryRaw`SELECT 1 FROM "ReceiptSubmission" WHERE id = ${receiptId} FOR UPDATE;`;

      const updateResult = await tx.receiptSubmission.updateMany({
        where: {
          id: receiptId,
          status: 'pending',
        },
        data: {
          status: 'rejected',
          rejectionReason: reasonStr,
          verifiedByAdminId: session.adminId || session.username,
          verifiedAt: now,
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException({
          error: 'ALREADY_PROCESSED',
          message: 'Receipt has already been processed or is not in pending status.',
        });
      }

      const updatedReceipt = await tx.receiptSubmission.findUnique({
        where: { id: receiptId },
        select: lightweightReceiptSelect,
      });

      let strikeAssigned = false;
      let newStrikeCount = receipt.customer?.strikeCount || 0;

      // 2. Conditionally Assign Strike
      if (dto.assignStrike) {
        // Pessimistic customer-row lock to prevent concurrent race conditions
        await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${receipt.customerId} FOR UPDATE;`;

        const strikeId = `strike-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

        await tx.customerStrike.create({
          data: {
            id: strikeId,
            customerId: receipt.customerId,
            reason: strikeReasonStr,
            assignedBy: session.fullName || session.username,
            assignedAt: now,
            receiptId: receipt.id,
            status: 'active',
          },
        });

        const activeCount = await tx.customerStrike.count({
          where: { customerId: receipt.customerId, status: 'active' },
        });
        newStrikeCount = activeCount;

        await tx.customer.update({
          where: { id: receipt.customerId },
          data: { strikeCount: activeCount },
        });

        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'STRIKE_ASSIGNED',
            entityType: 'strike',
            entityId: strikeId,
            details: `Assigned strike #${newStrikeCount} to Member ${receipt.customer?.fullName || receipt.customerId} upon receipt rejection. Reason: ${strikeReasonStr}`,
            newValue: { strikeId, reason: strikeReasonStr, strikeCount: newStrikeCount, customerId: receipt.customerId },
          },
        });

        strikeAssigned = true;
      }

      // 3. Create Audit Entry for Rejection
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'RECEIPT_REJECTED',
          entityType: 'receipt',
          entityId: receiptId,
          details: `Rejected receipt ${receiptId} for Member ${receipt.customer?.fullName || receipt.customerId}. Reason: ${reasonStr}${strikeAssigned ? ' (Strike assigned)' : ''}`,
        },
      });

      return { receipt: updatedReceipt, strikeAssigned, strikeCount: newStrikeCount };
    });

    if (result.strikeAssigned) {
      await this.realtime.broadcast('customers', 'STRIKE_ASSIGNED', {
        customerId: receipt.customerId,
        strikeCount: result.strikeCount,
        receiptId: receipt.id,
      });
    }

    await this.realtime.broadcast('receipts', 'RECEIPT_REJECTED', {
      receiptId: receipt.id,
      customerId: receipt.customerId,
    });

    return {
      ok: true,
      receipt: result.receipt,
      strikeAssigned: result.strikeAssigned,
    };
  }
  /**
   * 6. GET /receipts/verify/:slipNumber (PUBLIC)
   * Public endpoint to verify a receipt slip without authentication.
   * Uses privileged Prisma (DB owner / no RLS session) — same path as login.
   */
  async publicVerifySlip(slipNumber: string) {
    const cleanSlipNumber = (slipNumber || '').trim().replace(/[.,;:/\\]+$/, '');
    const verifiedData = await this.prisma.withScopedSession(
      { role: 'super_admin' },
      async (tx) => {
        const publicVerifyReceiptSelect = {
          id: true,
          customerId: true,
          bookingId: true,
          paymentRecordId: true,
          slipNumber: true,
          slipNumberFormatVersion: true,
          verificationToken: true,
          qrTarget: true,
          securityHash: true,
          integrityHash: true,
          hashKeyVersion: true,
          memberNameSnapshot: true,
          membershipNumberSnapshot: true,
          cnicLast4Snapshot: true,
          plotNumberSnapshot: true,
          blockNameSnapshot: true,
          amountSnapshot: true,
          paymentDateSnapshot: true,
          paymentRecordIdSnapshot: true,
          issuedByNameSnapshot: true,
          issuedAtSnapshot: true,
          verifiedByAdminId: true,
          amount: true,
          paymentDate: true,
          status: true,
          depositoryBank: true,
          transactionRef: true,
          verifiedAt: true,
          cancelledAt: true,
          customer: {
            select: { fullName: true, membershipNo: true, cnic: true, fatherOrHusbandName: true }
          },
        };

        let receipt = await tx.receiptSubmission.findUnique({
          where: { slipNumber: cleanSlipNumber },
          select: publicVerifyReceiptSelect,
        });

        if (!receipt && cleanSlipNumber.toUpperCase() !== cleanSlipNumber) {
          receipt = await tx.receiptSubmission.findUnique({
            where: { slipNumber: cleanSlipNumber.toUpperCase() },
            select: publicVerifyReceiptSelect,
          });
        }

        if (!receipt) {
          receipt = await tx.receiptSubmission.findFirst({
            where: { slipNumber: { equals: cleanSlipNumber, mode: 'insensitive' } },
            select: publicVerifyReceiptSelect,
          });
        }

        // Support lookup by verificationToken (for scanned QR targets)
        if (!receipt) {
          receipt = await tx.receiptSubmission.findUnique({
            where: { verificationToken: cleanSlipNumber },
            select: publicVerifyReceiptSelect,
          });
        }

        if (!receipt) {
          // Fallback lookup in standalone ManualReceipt
          let manual = await tx.manualReceipt.findUnique({
            where: { slipNumber: cleanSlipNumber },
          });

          if (!manual && cleanSlipNumber.toUpperCase() !== cleanSlipNumber) {
            manual = await tx.manualReceipt.findUnique({
              where: { slipNumber: cleanSlipNumber.toUpperCase() },
            });
          }

          if (!manual) {
            manual = await tx.manualReceipt.findFirst({
              where: { slipNumber: { equals: cleanSlipNumber, mode: 'insensitive' } },
            });
          }

          if (!manual) {
            manual = await tx.manualReceipt.findUnique({
              where: { verificationToken: cleanSlipNumber },
            });
          }

          if (!manual) {
            return null;
          }

          // Cryptographic HMAC integrity check for manual receipt
          const canonicalString = buildManualReceiptCanonicalString({
            slipNumber: manual.slipNumber,
            receiptDate: manual.receiptDate,
            paymentMode: manual.paymentMode,
            bankName: manual.bankName,
            transactionReference: manual.transactionReference,
            depositDate: manual.depositDate,
            memberName: manual.memberName,
            fatherOrHusbandName: manual.fatherOrHusbandName,
            cnic: manual.cnic,
            membershipNumber: manual.membershipNumber,
            bookingOrFileNumber: manual.bookingOrFileNumber,
            plotNumber: manual.plotNumber,
            blockName: manual.blockName,
            plotSize: manual.plotSize,
            plotType: manual.plotType,
            paymentCategory: manual.paymentCategory,
            otherCategoryLabel: manual.otherCategoryLabel,
            membershipPlan: manual.membershipPlan,
            onAccountOf: manual.onAccountOf,
            amount: manual.amount,
            amountInWords: manual.amountInWords,
            issuedByAdminId: manual.issuedByAdminId,
            issuedByName: manual.issuedByName,
            issuedAt: manual.issuedAt,
          });

          let secretForVersion = process.env.RECEIPT_HMAC_SECRET_V1?.trim() || 'primeview_default_secret_hmac_v1';
          const computedHash = computeReceiptHmac(canonicalString, secretForVersion);
          const isMatch = timingSafeCompare(manual.integrityHash, computedHash);

          if (!isMatch) {
            return {
              exists: true,
              status: 'integrity_mismatch',
              slipNumber: manual.slipNumber || cleanSlipNumber,
            };
          }

          if (manual.status === 'cancelled') {
            return {
              exists: true,
              status: 'cancelled',
              slipNumber: manual.slipNumber,
              cancelledAt: manual.cancelledAt,
            };
          }

          const rawCnic = manual.cnic || '';
          const cnicDigits = rawCnic.replace(/\D/g, '');
          const maskedCnic = cnicDigits.length >= 4
            ? `***********${cnicDigits.slice(-4)}`
            : (rawCnic ? `***********${rawCnic}` : null);

          const paymentDateVal = manual.receiptDate;
          const paymentDate = paymentDateVal
            ? (paymentDateVal instanceof Date ? paymentDateVal.toISOString().split('T')[0] : String(paymentDateVal).split('T')[0])
            : null;

          return {
            exists: true,
            status: 'verified',
            slipNumber: manual.slipNumber,
            memberDisplayName: manual.memberName,
            customerName: manual.memberName,
            cnic: maskedCnic,
            membershipNo: manual.membershipNumber ?? null,
            plotNumber: manual.plotNumber ?? null,
            blockName: manual.blockName ?? null,
            plotSize: manual.plotSize ?? null,
            plotCategory: manual.plotType ?? null,
            category: manual.paymentCategory === 'Other' && manual.otherCategoryLabel
              ? `Other: ${manual.otherCategoryLabel}`
              : manual.paymentCategory,
            amount: manual.amount,
            paymentDate,
            issuer: stripRoleFromOfficerName(manual.issuedByName) || null,
            securityHash: manual.securityHash || null,
            securityHashDisplay: manual.integrityHash ? manual.integrityHash.substring(0, 16) : manual.securityHash,
            hashKeyVersion: manual.hashKeyVersion,
            receiptType: 'manual',
          };
        }

        // Determine if one_time or installment
        const booking = receipt.bookingId
          ? await tx.booking.findUnique({
              where: { id: receipt.bookingId },
              select: {
                paymentType: true,
                plotId: true,
                plot: {
                  select: {
                    id: true,
                    plotNumber: true,
                    size: true,
                    category: true,
                    block: { select: { name: true } }
                  }
                }
              },
            })
          : null;
        const plotId = booking?.plotId || booking?.plot?.id || null;

        let installmentNumber: number | null = null;
        let isOneTime = booking?.paymentType === 'one_time';
        let feeType: string | null = null;

        if (receipt.paymentRecordId) {
          const pr = await tx.paymentRecord.findUnique({
            where: { id: receipt.paymentRecordId },
            select: { feeType: true, installmentNumber: true },
          });
          if (pr) {
            feeType = pr.feeType;
            if (pr.feeType === 'plot_one_time') isOneTime = true;
            if (pr.installmentNumber !== null && pr.installmentNumber !== undefined) {
              installmentNumber = pr.installmentNumber;
            }
          }
        }

        // Check cryptographic HMAC integrity if hashKeyVersion is set
        if (receipt.hashKeyVersion !== null && receipt.hashKeyVersion !== undefined) {
          const canonicalString = buildReceiptCanonicalString({
            receiptId: receipt.id,
            slipNumber: receipt.slipNumber,
            memberId: receipt.customerId,
            memberName: receipt.memberNameSnapshot,
            membershipNumber: receipt.membershipNumberSnapshot,
            amount: receipt.amountSnapshot,
            paymentDate: receipt.paymentDateSnapshot,
            plotId,
            plotNumber: receipt.plotNumberSnapshot,
            paymentRecordId: receipt.paymentRecordIdSnapshot,
            issuedByAdminId: receipt.verifiedByAdminId,
            issuedByName: receipt.issuedByNameSnapshot,
            issuedAt: receipt.issuedAtSnapshot,
          });

          let secretForVersion: string | undefined = undefined;
          if (receipt.hashKeyVersion === 1) {
            secretForVersion = process.env.RECEIPT_HMAC_SECRET_V1?.trim();
          }

          let isMatch = false;
          if (secretForVersion && receipt.integrityHash) {
            const computedHash = computeReceiptHmac(canonicalString, secretForVersion);
            isMatch = timingSafeCompare(receipt.integrityHash, computedHash);
          }

          if (!isMatch) {
            return {
              exists: true,
              status: 'integrity_mismatch',
              slipNumber: receipt.slipNumber || cleanSlipNumber,
            };
          }
        }

        // Post-HMAC status checks: cancelled, replaced, payment_reversed must not be treated as genuine
        if (receipt.status === 'cancelled') {
          return {
            exists: true,
            status: 'cancelled',
            slipNumber: receipt.slipNumber,
            cancelledAt: receipt.cancelledAt,
          };
        }

        if (receipt.status === 'replaced') {
          const replacement = await tx.receiptSubmission.findFirst({
            where: { replacesReceiptId: receipt.id },
            select: { slipNumber: true, verificationToken: true },
          });

          const rawOrigin = process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN?.trim()?.replace(/\/$/, '');
          const verifyOrigin = (rawOrigin && !rawOrigin.includes('192.168.1.4')) ? rawOrigin : '';
          const replacedBySlipNumber = replacement?.slipNumber || null;
          const currentVerificationUrl = (replacedBySlipNumber && verifyOrigin)
            ? `${verifyOrigin}/verify/${replacedBySlipNumber}`
            : null;

          return {
            exists: true,
            status: 'replaced',
            slipNumber: receipt.slipNumber,
            replacedBySlipNumber,
            currentVerificationUrl,
          };
        }

        if (receipt.status === 'payment_reversed') {
          return {
            exists: true,
            status: receipt.status,
            slipNumber: receipt.slipNumber,
          };
        }

        const isSigned = receipt.hashKeyVersion !== null && receipt.hashKeyVersion !== undefined;

        if (isSigned) {
          const rawCnic = receipt.cnicLast4Snapshot || '';
          const cnicDigits = rawCnic.replace(/\D/g, '');
          const maskedCnic = cnicDigits.length >= 4
            ? `***********${cnicDigits.slice(-4)}`
            : (rawCnic ? `***********${rawCnic}` : null);

          const paymentDateVal = receipt.paymentDateSnapshot;
          const paymentDate = paymentDateVal
            ? (paymentDateVal instanceof Date ? paymentDateVal.toISOString().split('T')[0] : String(paymentDateVal).split('T')[0])
            : null;

          return {
            exists: true,
            status: receipt.status,
            slipNumber: receipt.slipNumber,
            memberDisplayName: receipt.memberNameSnapshot || null,
            cnic: maskedCnic,
            membershipNo: receipt.membershipNumberSnapshot ?? null,
            plotNumber: receipt.plotNumberSnapshot ?? null,
            amount: receipt.amountSnapshot,
            paymentDate,
            issuer: stripRoleFromOfficerName(receipt.issuedByNameSnapshot) || null,
            securityHashDisplay: receipt.integrityHash ? receipt.integrityHash.substring(0, 16) : null,
            hashKeyVersion: receipt.hashKeyVersion,
          };
        }

        const rawCnic = receipt.customer?.cnic || '';
        const cnicDigits = rawCnic.replace(/\D/g, '');
        const maskedCnic = cnicDigits.length >= 4
          ? `***********${cnicDigits.slice(-4)}`
          : (rawCnic ? '***********' : null);

        const memberDisplayName = receipt.customer?.fullName || 'Valued Member';
        const paymentDateVal = receipt.paymentDate;
        const paymentDate = paymentDateVal
          ? (paymentDateVal instanceof Date ? paymentDateVal.toISOString().split('T')[0] : String(paymentDateVal).split('T')[0])
          : null;

        let paymentDetails = isOneTime
          ? 'Payment: full upfront / one-time'
          : (installmentNumber !== null ? `Monthly installment #${installmentNumber}` : 'Monthly installment');

        if (feeType === 'plot_biannual' || String(feeType || '').toLowerCase().includes('biannual')) {
          paymentDetails = `Bi-Annual #${installmentNumber ?? 1}`;
        }

        return {
          exists: true,
          status: receipt.status,
          slipNumber: receipt.slipNumber,
          memberDisplayName,
          customerName: memberDisplayName,
          cnic: maskedCnic,
          membershipNo: receipt.customer?.membershipNo || null,
          plotNumber: booking?.plot?.plotNumber || null,
          blockName: booking?.plot?.block?.name || null,
          plotSize: booking?.plot?.size || null,
          plotCategory: booking?.plot?.category || null,
          paymentType: booking?.paymentType || null,
          installmentLabel: paymentDetails,
          amount: receipt.amount,
          paymentDate,
          securityHash: receipt.securityHash || null,
          securityHashDisplay: receipt.securityHash || null,
          hashKeyVersion: null,
          verifiedAt: receipt.verifiedAt ? (receipt.verifiedAt instanceof Date ? receipt.verifiedAt.toISOString().split('T')[0] : String(receipt.verifiedAt).split('T')[0]) : null,
        };
      }
    );

    if (!verifiedData) {
      return { exists: false, status: 'not_found' };
    }

    return verifiedData;
  }

  async recordManualPayment(dto: RecordManualPaymentDto, session: any, idempotencyKey: string) {
    const isSuper = session.role === 'super_admin';
    const hasAuth = Boolean(session.permissions?.can_verify_receipts);

    if (!isSuper && !hasAuth) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have Receipt Verification Authority to record manual payments.',
      });
    }

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for manual payment.',
      });
    }
    const cleanIdempotencyKey = idempotencyKey.trim();

    // Deduplication check: if this Idempotency-Key already completed, replay the stored response
    const existingIdemp = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.receiptApprovalIdempotency.findUnique({
        where: { key: cleanIdempotencyKey },
      });
    });
    if (existingIdemp && existingIdemp.status === 'SUCCEEDED' && existingIdemp.response) {
      return existingIdemp.response;
    }

    // 1. Image validation (identical real mime, magic bytes, 5MB limit, and executable rejection)
    if (dto.receiptFileUrl) {
      await this.validateReceiptImageUpload(dto.receiptFileUrl, dto.receiptFileName);
    }

    // 2. Validate Customer
    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id: dto.customerId },
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          cnic: true,
          accountStatus: true,
        },
      });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Member record not found.',
      });
    }

    // 3. Validate Booking with server-enforced block scoping
    const booking = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.booking.findFirst({
        where: {
          customerId: dto.customerId,
          plotId: dto.plotId,
          status: { in: ['active', 'completed'] },
        },
        include: {
          plot: { include: { block: true } },
          payments: {
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              installmentNumber: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
            },
          },
        },
      });
    });

    if (!booking) {
      throw new NotFoundException({
        error: 'BOOKING_NOT_FOUND',
        message: 'Active plot booking not found for this member.',
      });
    }

    if (!isSuper) {
      const assigned = session.assignedBlocks || [];
      if (!booking.plot?.blockId || !assigned.includes(booking.plot.blockId)) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_BLOCK',
          message: 'You do not have administrative access to this plot block.',
        });
      }
    }

    if (booking.paymentType !== 'installment') {
      throw new BadRequestException({
        error: 'INSTALLMENT_NOT_ALLOWED',
        message: 'This plot was purchased on full payment and is not eligible for installment payments.',
      });
    }

    // 4. Collect unpaid installments and calculate amount bounds
    const installmentFeeTypes = ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession'];
    const dueStatuses = ['pending', 'overdue', 'partially_paid'];

    const pendingPayments = booking.payments
      .filter((p) => installmentFeeTypes.includes(p.feeType) && (dueStatuses.includes(p.status) || Number(p.paidAmount || 0) < Number(p.amount)))
      .sort((a, b) => {
        if (a.feeType === 'plot_downpayment' && b.feeType !== 'plot_downpayment') return -1;
        if (b.feeType === 'plot_downpayment' && a.feeType !== 'plot_downpayment') return 1;
        if (a.feeType === 'plot_possession' && b.feeType !== 'plot_possession') return 1;
        if (b.feeType === 'plot_possession' && a.feeType !== 'plot_possession') return -1;
        const timeA = a.dueDate ? new Date(a.dueDate).getTime() : 0;
        const timeB = b.dueDate ? new Date(b.dueDate).getTime() : 0;
        if (timeA !== timeB) return timeA - timeB;
        return (a.installmentNumber || 0) - (b.installmentNumber || 0);
      });

    if (pendingPayments.length === 0) {
      throw new BadRequestException({
        error: 'NO_OUTSTANDING_PAYMENTS',
        message: 'This plot has no remaining unpaid installments or balance due.',
      });
    }

    const paymentRows: PaymentRecordRow[] = pendingPayments.map((p) => ({
      id: p.id,
      feeType: p.feeType,
      installmentNumber: p.installmentNumber,
      dueDate: p.dueDate ? new Date(p.dueDate) : null,
      amount: Number(p.amount),
      paidAmount: Number(p.paidAmount || 0),
      status: p.status,
    }));

    const roundPkr = (val: number) => Math.round((Number(val) || 0) * 100) / 100;
    const enteredAmount = roundPkr(dto.amount);
    const totalOutstanding = roundPkr(
      paymentRows.reduce((sum, r) => sum + Math.max(0, Math.round(r.amount * 100) - Math.round(r.paidAmount * 100)), 0) / 100,
    );
    const firstUnpaidBill = paymentRows[0];
    const minAmount = roundPkr(Math.max(0, Math.round(firstUnpaidBill.amount * 100) - Math.round(firstUnpaidBill.paidAmount * 100)) / 100);

    if (enteredAmount < minAmount) {
      throw new BadRequestException({
        error: 'AMOUNT_BELOW_MINIMUM',
        message: `The minimum amount is the current unpaid installment of PKR ${minAmount.toLocaleString()}.`,
      });
    }

    if (enteredAmount > totalOutstanding) {
      throw new BadRequestException({
        error: 'AMOUNT_EXCEEDS_BALANCE',
        message: `Amount exceeds the total remaining balance on the plot (PKR ${totalOutstanding.toLocaleString()}).`,
      });
    }

    // Shared balloon allocation engine
    const engineResult = allocateBalloon(enteredAmount, paymentRows);
    if (engineResult.error) {
      throw new BadRequestException({
        error: 'ALLOCATION_ENGINE_ERROR',
        message: engineResult.error,
      });
    }

    const isBalloon = enteredAmount > minAmount;
    const paymentKind = isBalloon ? 'balloon' : 'regular';
    const depositoryBank = dto.paymentMethod === 'cash' ? 'Cash Counter / Society Desk' : (dto.bankName?.trim() || 'Bank');
    const txnRef = dto.transactionRef?.trim() || (dto.paymentMethod === 'cash' ? `CASH-${Date.now().toString().slice(-6)}` : `MANUAL-${Date.now().toString().slice(-6)}`);

    // Deterministic receipt ID derived from cleanIdempotencyKey
    const receiptHash = crypto.createHash('sha256').update(cleanIdempotencyKey).digest('hex').substring(0, 16);
    const receiptId = `rcpt-man-${receiptHash}`;

    // Create or find pending ReceiptSubmission record
    await this.prisma.withScopedSession(session, async (tx) => {
      const existing = await tx.receiptSubmission.findUnique({
        where: { id: receiptId },
      });
      if (!existing) {
        await tx.receiptSubmission.create({
          data: {
            id: receiptId,
            customerId: customer.id,
            bookingId: booking.id,
            paymentRecordId: firstUnpaidBill.id,
            amount: dto.amount,
            depositoryBank,
            transactionRef: txnRef,
            paymentDate: new Date(dto.paymentDate),
            status: 'pending',
            paymentKind,
            receiptFileUrl: dto.receiptFileUrl || '',
            previewData: {
              allocations: engineResult.allocations as any,
              onAccountOf: engineResult.onAccountOf,
              coveredIdentifiers: engineResult.coveredIdentifiers,
            },
          },
        });
      }
    });

    // Reuse the canonical verification path: verifyReceipt
    // Reuses slip number reservation, HMAC signing, allocation writing, Rule D2 allotment, and audit logging
    const notes = dto.notes ? `[Manual Payment Desk - ${dto.paymentMethod.toUpperCase()}] ${dto.notes}` : `[Manual Payment Desk - ${dto.paymentMethod.toUpperCase()}]`;
    return await this.verifyReceipt(
      receiptId,
      {
        notes,
        confirmPreviewDrift: true,
      },
      session,
      cleanIdempotencyKey,
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STANDALONE MANUAL PAYMENT RECEIPTS (MEMBER-INDEPENDENT)
  // ──────────────────────────────────────────────────────────────────────────

  private async getAssignedBlockNamesForSubAdmin(tx: any, session: any): Promise<string[] | null> {
    if (
      session.role !== 'sub_admin' ||
      !Array.isArray(session.assignedBlocks) ||
      !tx.block?.findMany
    ) {
      return null;
    }
    if (session.assignedBlocks.length === 0) {
      return [];
    }
    const blocks = await tx.block.findMany({
      where: { id: { in: session.assignedBlocks } },
      select: { name: true },
    });
    return blocks.map((b: any) => String(b.name || '').trim()).filter(Boolean);
  }

  private async assertManualReceiptInSubAdminScope(
    tx: any,
    session: any,
    blockName: string | null | undefined,
    issuedByAdminId?: string,
    errorMessage = 'You do not have administrative access to this manual receipt.',
  ): Promise<void> {
    const assignedBlockNames = await this.getAssignedBlockNamesForSubAdmin(tx, session);
    if (assignedBlockNames === null) return;

    const subAdminId = session.adminId || session.username;
    const isIssuer = Boolean(issuedByAdminId && issuedByAdminId === subAdminId);
    const cleanBlock = String(blockName || '').trim().toLowerCase();
    const inAssignedBlock = Boolean(
      cleanBlock && assignedBlockNames.some((n) => n.toLowerCase() === cleanBlock),
    );

    if (!isIssuer && !inAssignedBlock) {
      throw new ForbiddenException({
        error: 'FORBIDDEN_BLOCK',
        message: errorMessage,
      });
    }
  }

  /**
   * Issue a standalone Manual Payment Receipt.
   * Completely independent of customer, plot, booking, or installment schedules.
   */
  async createManualReceipt(
    dto: CreateManualReceiptDto,
    session: any,
    idempotencyKey: string,
  ) {
    if (session.role === 'sub_admin') {
      const hasAuth = Boolean(session.permissions?.can_issue_manual_receipts || session.permissions?.can_verify_receipts);
      if (!hasAuth) {
        throw new ForbiddenException({
          error: 'ACCESS_DENIED',
          message: 'Insufficient administrative privileges to issue manual receipts.',
        });
      }
    } else if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'ACCESS_DENIED',
        message: 'Insufficient administrative privileges.',
      });
    }

    // Validation
    const memberName = dto.memberName?.trim();
    if (!memberName) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Member name is required' });
    }

    const amount = Math.round(Number(dto.amount) || 0);
    if (amount <= 0) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Amount must be greater than 0' });
    }
    if (amount > 500000000) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Amount exceeds sensible maximum of PKR 500,000,000' });
    }

    if (!['Cash', 'Bank', 'Cheque'].includes(dto.paymentMode)) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'paymentMode must be Cash, Bank, or Cheque' });
    }

    if (dto.paymentMode === 'Bank' || dto.paymentMode === 'Cheque') {
      if (!dto.bankName || !dto.bankName.trim()) {
        throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Bank name is required for Bank and Cheque payments' });
      }
    }

    const receiptDateStr = String(dto.receiptDate).trim();
    if (!receiptDateStr || !/^\d{4}-\d{2}-\d{2}/.test(receiptDateStr)) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'receiptDate must be in YYYY-MM-DD format' });
    }
    const todayPkt = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().split('T')[0];
    if (receiptDateStr.split('T')[0] > todayPkt) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Receipt date cannot be in the future (PKT)' });
    }

    if (dto.paymentCategory === 'Other') {
      if (!dto.otherCategoryLabel || !dto.otherCategoryLabel.trim()) {
        throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Other category label is required when Other is selected' });
      }
      if (dto.otherCategoryLabel.trim().length > 40) {
        throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Other category label cannot exceed 40 characters' });
      }
    }

    if (!dto.onAccountOf || !dto.onAccountOf.trim()) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'On Account Of line is required' });
    }
    if (dto.onAccountOf.trim().length > 300) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'On Account Of line cannot exceed 300 characters' });
    }

    const cleanIdempotencyKey = (idempotencyKey || '').trim();
    if (!cleanIdempotencyKey) {
      throw new BadRequestException({ error: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' });
    }

    const requestHash = crypto.createHash('sha256').update(JSON.stringify(dto)).digest('hex');

    return await this.prisma.withScopedSession(session, async (tx) => {
      if (dto.blockName?.trim()) {
        await this.assertManualReceiptInSubAdminScope(
          tx,
          session,
          dto.blockName,
          undefined,
          'You cannot issue manual receipts for an unassigned block.',
        );
      }

      // 1. Check idempotency
      let idempRow = await tx.receiptApprovalIdempotency.findUnique({
        where: { key: cleanIdempotencyKey },
      });

      if (idempRow) {
        if (idempRow.status === 'SUCCEEDED' && idempRow.response) {
          return idempRow.response;
        }
        if (idempRow.requestHash && idempRow.requestHash !== requestHash) {
          throw new ConflictException({
            error: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
            message: 'Same idempotency key cannot be used with different request payload.',
          });
        }
      } else {
        try {
          idempRow = await tx.receiptApprovalIdempotency.create({
            data: {
              key: cleanIdempotencyKey,
              receiptId: 'manual-pending',
              status: 'PROCESSING',
              requestHash,
            },
          });
        } catch (createErr: any) {
          if (createErr.code === 'P2002' || createErr.message?.includes('unique') || createErr.message?.includes('duplicate key')) {
            idempRow = await tx.receiptApprovalIdempotency.findUnique({
              where: { key: cleanIdempotencyKey },
            });
            if (idempRow?.status === 'SUCCEEDED' && idempRow?.response) {
              return idempRow.response;
            }
          } else {
            throw createErr;
          }
        }
      }

      // 2. Reserve slip number (custom or generated with 3 collision attempts)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('receipt_reservation_lock'))`;
      const formatVersion = Number(process.env.RECEIPT_NUMBER_FORMAT_VERSION || '2');
      const year = new Date().getFullYear();
      let slipNumber: string | null = null;
      let reservationId: string | null = null;

      const customCandidate = dto.slipNumber?.trim();
      if (customCandidate) {
        const inSubmissions = await tx.receiptSubmission.findFirst({
          where: { slipNumber: { equals: customCandidate, mode: 'insensitive' } },
          select: { id: true, slipNumber: true },
        });
        const inManual = await tx.manualReceipt.findFirst({
          where: { slipNumber: { equals: customCandidate, mode: 'insensitive' } },
          select: { id: true, slipNumber: true },
        });
        const inReservations =
          typeof (tx.receiptNumberReservation as any).findFirst === 'function'
            ? await tx.receiptNumberReservation.findFirst({
                where: { slipNumber: { equals: customCandidate, mode: 'insensitive' } },
                select: { id: true, slipNumber: true },
              })
            : null;

        if (inSubmissions || inManual || inReservations) {
          throw new ConflictException({
            error: 'SLIP_NUMBER_ALREADY_EXISTS',
            message: `Slip number ${customCandidate} is already in use. Please provide a unique number or leave empty to auto-generate.`,
          });
        }

        try {
          const resRow = await tx.receiptNumberReservation.create({
            data: {
              slipNumber: customCandidate,
              status: 'RESERVED',
            },
          });
          slipNumber = customCandidate;
          reservationId = resRow.id;
        } catch (resErr: any) {
          if (resErr.code === 'P2002' || resErr.message?.includes('unique') || resErr.message?.includes('duplicate key')) {
            throw new ConflictException({
              error: 'SLIP_NUMBER_ALREADY_EXISTS',
              message: `Slip number ${customCandidate} is already in use. Please provide a unique number.`,
            });
          }
          throw resErr;
        }
      } else {
        for (let attempt = 1; attempt <= 3; attempt++) {
          const candidate = formatVersion === 2
            ? generateSlipNumber(year)
            : `PV-SLIP-${year}-${Math.floor(1000 + Math.random() * 9000)}`;

          const inSubmissions = await tx.receiptSubmission.findUnique({
            where: { slipNumber: candidate },
            select: { id: true },
          });
          const inManual = await tx.manualReceipt.findUnique({
            where: { slipNumber: candidate },
            select: { id: true },
          });

          if (inSubmissions || inManual) {
            if (attempt === 3) {
              throw new ServiceUnavailableException({
                error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
                message: 'Unable to reserve a unique slip number after 3 attempts. Please retry.',
              });
            }
            continue;
          }

          try {
            const resRow = await tx.receiptNumberReservation.create({
              data: {
                slipNumber: candidate,
                status: 'RESERVED',
              },
            });
            slipNumber = candidate;
            reservationId = resRow.id;
            break;
          } catch (resErr: any) {
            if (resErr.code === 'P2002' || resErr.message?.includes('unique') || resErr.message?.includes('duplicate key')) {
              if (attempt === 3) {
                throw new ServiceUnavailableException({
                  error: 'SLIP_NUMBER_COLLISION_EXHAUSTED',
                  message: 'Unable to reserve a unique slip number after 3 attempts. Please retry.',
                });
              }
              continue;
            }
            throw resErr;
          }
        }
      }

      if (!slipNumber || !reservationId) {
        throw new ServiceUnavailableException({
          error: 'SLIP_NUMBER_RESERVATION_FAILED',
          message: 'Failed to reserve an official slip number.',
        });
      }

      // 3. Security Hash & Verification Token
      const securityHash = generateSecurityHash();
      const verificationToken = crypto.randomBytes(32).toString('base64url');
      const rawOrigin = process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN?.trim()?.replace(/\/$/, '') || 'http://localhost:3000';
      const verifyOrigin = (rawOrigin && !rawOrigin.includes('192.168.1.4')) ? rawOrigin : 'http://localhost:3000';
      const qrTarget = `${verifyOrigin}/verify/${verificationToken}`;

      const issuedByName = stripRoleFromOfficerName(session.fullName || session.username || 'Admin') || 'Admin';
      const issuedByAdminId = session.adminId || session.username || 'admin';
      const amountInWords = formatAmountInWords(amount);
      const now = new Date();
      const receiptDate = new Date(dto.receiptDate);
      const depositDate = dto.depositDate ? new Date(dto.depositDate) : null;

      // 4. Create ManualReceipt
      const manualReceipt = await tx.manualReceipt.create({
        data: {
          slipNumber,
          slipNumberFormatVersion: formatVersion,
          securityHash,
          integrityHash: 'TEMP',
          hashKeyVersion: 1,
          verificationToken,
          qrTarget,
          status: 'issued',
          receiptDate,
          paymentMode: dto.paymentMode,
          bankName: dto.bankName?.trim() || null,
          transactionReference: dto.transactionReference?.trim() || null,
          depositDate,
          memberName,
          fatherOrHusbandName: dto.fatherOrHusbandName?.trim() || null,
          cnic: dto.cnic?.trim() || null,
          membershipNumber: dto.membershipNumber?.trim() || null,
          bookingOrFileNumber: dto.bookingOrFileNumber?.trim() || null,
          plotNumber: dto.plotNumber?.trim() || null,
          blockName: dto.blockName?.trim() || null,
          plotSize: dto.plotSize?.trim() || null,
          plotType: dto.plotType?.trim() || null,
          paymentCategory: dto.paymentCategory.trim(),
          otherCategoryLabel: dto.otherCategoryLabel?.trim() || null,
          membershipPlan: dto.membershipPlan?.trim() || null,
          onAccountOf: dto.onAccountOf.trim(),
          amount,
          amountInWords,
          issuedByAdminId,
          issuedByName,
          issuedAt: now,
        },
      });

      // 5. Build canonical string and compute HMAC
      const canonicalString = buildManualReceiptCanonicalString({
        slipNumber: manualReceipt.slipNumber,
        receiptDate: manualReceipt.receiptDate,
        paymentMode: manualReceipt.paymentMode,
        bankName: manualReceipt.bankName,
        transactionReference: manualReceipt.transactionReference,
        depositDate: manualReceipt.depositDate,
        memberName: manualReceipt.memberName,
        fatherOrHusbandName: manualReceipt.fatherOrHusbandName,
        cnic: manualReceipt.cnic,
        membershipNumber: manualReceipt.membershipNumber,
        bookingOrFileNumber: manualReceipt.bookingOrFileNumber,
        plotNumber: manualReceipt.plotNumber,
        blockName: manualReceipt.blockName,
        plotSize: manualReceipt.plotSize,
        plotType: manualReceipt.plotType,
        paymentCategory: manualReceipt.paymentCategory,
        otherCategoryLabel: manualReceipt.otherCategoryLabel,
        membershipPlan: manualReceipt.membershipPlan,
        onAccountOf: manualReceipt.onAccountOf,
        amount: manualReceipt.amount,
        amountInWords: manualReceipt.amountInWords,
        issuedByAdminId: manualReceipt.issuedByAdminId,
        issuedByName: manualReceipt.issuedByName,
        issuedAt: manualReceipt.issuedAt,
      });

      const hmacSecret = process.env.RECEIPT_HMAC_SECRET_V1?.trim() || 'primeview_default_secret_hmac_v1';
      const integrityHash = computeReceiptHmac(canonicalString, hmacSecret);

      const finalRecord = await tx.manualReceipt.update({
        where: { id: manualReceipt.id },
        data: { integrityHash },
      });

      // 6. Consume reservation
      await tx.receiptNumberReservation.update({
        where: { id: reservationId },
        data: { status: 'CONSUMED', receiptId: finalRecord.id },
      });

      // 7. Audit Entry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'MANUAL_RECEIPT_ISSUED',
          entityType: 'manual_receipt',
          entityId: finalRecord.id,
          details: `Issued manual payment receipt ${finalRecord.slipNumber} for Member ${finalRecord.memberName} - PKR ${Number(finalRecord.amount).toLocaleString()}`,
          newValue: {
            slipNumber: finalRecord.slipNumber,
            securityHash: finalRecord.securityHash,
            memberName: finalRecord.memberName,
            amount: finalRecord.amount,
            paymentMode: finalRecord.paymentMode,
            issuedByName: finalRecord.issuedByName,
          },
        },
      });

      // 8. Update Idempotency record
      await tx.receiptApprovalIdempotency.update({
        where: { key: cleanIdempotencyKey },
        data: {
          status: 'SUCCEEDED',
          receiptId: finalRecord.id,
          response: finalRecord as any,
        },
      });

      return finalRecord;
    });
  }

  /**
   * List Manual Receipts with pagination, status filter, and multi-field search.
   */
  async getManualReceipts(query: QueryManualReceiptsDto, session: any) {
    if (session.role === 'sub_admin') {
      const hasAuth = Boolean(session.permissions?.can_issue_manual_receipts || session.permissions?.can_verify_receipts);
      if (!hasAuth) {
        throw new ForbiddenException({
          error: 'ACCESS_DENIED',
          message: 'Insufficient administrative privileges to view manual receipts.',
        });
      }
    } else if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'ACCESS_DENIED',
        message: 'Insufficient administrative privileges.',
      });
    }

    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));
    const skip = (page - 1) * pageSize;

    const where: any = {};
    if (query.status && query.status !== 'all') {
      where.status = query.status;
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      where.OR = [
        { slipNumber: { contains: q, mode: 'insensitive' } },
        { memberName: { contains: q, mode: 'insensitive' } },
        { cnic: { contains: q, mode: 'insensitive' } },
        { transactionReference: { contains: q, mode: 'insensitive' } },
        { membershipNumber: { contains: q, mode: 'insensitive' } },
        { plotNumber: { contains: q, mode: 'insensitive' } },
      ];
    }

    return await this.prisma.withScopedSession(session, async (tx) => {
      const assignedBlockNames = await this.getAssignedBlockNamesForSubAdmin(tx, session);
      if (assignedBlockNames !== null) {
        const scopeOr: any[] = [{ issuedByAdminId: session.adminId || session.username }];
        if (assignedBlockNames.length > 0) {
          scopeOr.push({ blockName: { in: assignedBlockNames, mode: 'insensitive' } });
        }
        if (where.OR) {
          where.AND = [{ OR: scopeOr }, { OR: where.OR }];
          delete where.OR;
        } else {
          where.OR = scopeOr;
        }
      }

      const [total, data] = await Promise.all([
        tx.manualReceipt.count({ where }),
        tx.manualReceipt.findMany({
          where,
          select: {
            id: true,
            slipNumber: true,
            slipNumberFormatVersion: true,
            securityHash: true,
            verificationToken: true,
            qrTarget: true,
            status: true,
            receiptDate: true,
            paymentMode: true,
            bankName: true,
            transactionReference: true,
            depositDate: true,
            memberName: true,
            fatherOrHusbandName: true,
            cnic: true,
            membershipNumber: true,
            bookingOrFileNumber: true,
            plotNumber: true,
            blockName: true,
            plotSize: true,
            plotType: true,
            paymentCategory: true,
            otherCategoryLabel: true,
            membershipPlan: true,
            onAccountOf: true,
            amount: true,
            amountInWords: true,
            issuedByAdminId: true,
            issuedByName: true,
            issuedAt: true,
            cancelledAt: true,
            cancelReason: true,
            cancelledByAdminId: true,
            createdAt: true,
            updatedAt: true,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take: pageSize,
        }),
      ]);

      return {
        data,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      };
    });
  }

  /**
   * Get single Manual Receipt by ID or slip number for full A4 view.
   */
  async getManualReceiptById(id: string, session: any) {
    if (session.role === 'sub_admin') {
      const hasAuth = Boolean(session.permissions?.can_issue_manual_receipts || session.permissions?.can_verify_receipts);
      if (!hasAuth) {
        throw new ForbiddenException({
          error: 'ACCESS_DENIED',
          message: 'Insufficient administrative privileges.',
        });
      }
    } else if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'ACCESS_DENIED',
        message: 'Insufficient administrative privileges.',
      });
    }

    return await this.prisma.withScopedSession(session, async (tx) => {
      const receipt = await tx.manualReceipt.findFirst({
        where: {
          OR: [{ id }, { slipNumber: id }],
        },
      });

      if (!receipt) {
        throw new NotFoundException({
          error: 'NOT_FOUND',
          message: `Manual receipt ${id} not found.`,
        });
      }

      await this.assertManualReceiptInSubAdminScope(
        tx,
        session,
        receipt.blockName,
        receipt.issuedByAdminId,
      );

      return receipt;
    });
  }

  /**
   * Cancel an issued Manual Receipt.
   * Reason and Idempotency-Key are required. Status becomes cancelled.
   */
  async cancelManualReceipt(
    id: string,
    dto: CancelManualReceiptDto,
    session: any,
    idempotencyKey: string,
  ) {
    if (session.role === 'sub_admin') {
      const hasAuth = Boolean(session.permissions?.can_issue_manual_receipts || session.permissions?.can_verify_receipts);
      if (!hasAuth) {
        throw new ForbiddenException({
          error: 'ACCESS_DENIED',
          message: 'Insufficient administrative privileges to cancel manual receipts.',
        });
      }
    } else if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'ACCESS_DENIED',
        message: 'Insufficient administrative privileges.',
      });
    }

    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException({ error: 'INVALID_INPUT', message: 'Cancellation reason is required' });
    }

    const cleanIdempotencyKey = (idempotencyKey || '').trim();
    if (!cleanIdempotencyKey) {
      throw new BadRequestException({ error: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' });
    }

    const requestHash = crypto.createHash('sha256').update(JSON.stringify({ id, reason: dto.reason.trim() })).digest('hex');

    return await this.prisma.withScopedSession(session, async (tx) => {
      // Check idempotency first
      let idempRow = await tx.receiptApprovalIdempotency.findUnique({
        where: { key: cleanIdempotencyKey },
      });

      if (idempRow && idempRow.status === 'SUCCEEDED' && idempRow.response) {
        return idempRow.response;
      }

      const receipt = await tx.manualReceipt.findUnique({ where: { id } });
      if (!receipt) {
        throw new NotFoundException({ error: 'NOT_FOUND', message: `Manual receipt with ID ${id} not found.` });
      }

      await this.assertManualReceiptInSubAdminScope(
        tx,
        session,
        receipt.blockName,
        receipt.issuedByAdminId,
        'You do not have administrative access to cancel this manual receipt.',
      );

      if (receipt.status === 'cancelled') {
        throw new ConflictException({ error: 'ALREADY_CANCELLED', message: 'This manual receipt has already been cancelled.' });
      }

      const now = new Date();
      const updated = await tx.manualReceipt.update({
        where: { id },
        data: {
          status: 'cancelled',
          cancelledAt: now,
          cancelReason: dto.reason.trim(),
          cancelledByAdminId: session.adminId || session.username,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'MANUAL_RECEIPT_CANCELLED',
          entityType: 'manual_receipt',
          entityId: id,
          details: `Manual receipt ${receipt.slipNumber} cancelled by ${session.fullName || session.username}: ${dto.reason.trim()}`,
          newValue: {
            status: 'cancelled',
            cancelledAt: now,
            cancelReason: dto.reason.trim(),
          },
        },
      });

      await tx.receiptApprovalIdempotency.upsert({
        where: { key: cleanIdempotencyKey },
        create: {
          key: cleanIdempotencyKey,
          receiptId: id,
          status: 'SUCCEEDED',
          requestHash,
          response: updated as any,
        },
        update: {
          status: 'SUCCEEDED',
          response: updated as any,
        },
      });

      return updated;
    });
  }
}


