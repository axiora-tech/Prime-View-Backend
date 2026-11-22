import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { StorageService } from '../storage/storage.service';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import {
  Prisma,
  PaymentType,
  FeeType,
  PaymentStatus,
  PlotStatus,
  ReservationStatus,
  GeneratedDocType,
  DocumentType,
  ReceiptStatus,
  PaymentKind,
} from '@prisma/client';
import { CreateMinimalBookingDto } from './dto/create-minimal-booking.dto';
import { CompleteRegistrationDto } from './dto/complete-registration.dto';
import { SetPaymentPlanDto } from './dto/set-payment-plan.dto';
import { CreateCustomerWithBookingDto } from './dto/create-customer-with-booking.dto';
import { AddBookingDto } from './dto/add-booking.dto';
import { AssignStrikeDto, ToggleSuspensionDto, RevokeStrikeDto } from './dto/customer-actions.dto';
import { UploadCustomerDocumentDto } from './dto/customer-document.dto';
import { UpdateCustomerProfileDto } from './dto/update-customer-profile.dto';
import { ChangeCustomerPasswordDto } from './dto/change-customer-password.dto';
import { updatePlotStatus, maybeAllotIfFullyPaid } from '../plots/update-plot-status';
import { generateSchedule } from '../common/schedule-calculator';
import { assertAuthorizedForCustomPercentages, STANDARD_INSTALLMENT_PLAN } from '../common/installment-validation';
import { buildReceiptCanonicalString, computeReceiptHmac } from '../receipts/receipts.service';
import { generateSlipNumber } from '../receipts/receipt-number.generator';

@Injectable()
export class CustomersService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    @Optional() private storageService?: StorageService,
  ) { }

  private normalizeApplicantPhotoUrl(rawUrl?: string): string | undefined {
    if (!rawUrl || typeof rawUrl !== 'string') return undefined;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.includes('placeholder')) return undefined;
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
      throw new BadRequestException({
        error: 'INVALID_PHOTO_URL',
        message: 'Applicant photos must be uploaded to private storage. Data or blob URLs are not permitted.',
      });
    }
    return trimmed;
  }

  private async upsertCanonicalApplicantPhoto(
    tx: any,
    customerId: string,
    bookingId: string | null,
    photoUrl: string | undefined,
    session: any,
  ): Promise<void> {
    const normalized = this.normalizeApplicantPhotoUrl(photoUrl);
    if (!normalized) return;

    const uploadedById = session.customerId || session.adminId || session.username || 'system';

    if (
      typeof tx.customerDocument?.findFirst === 'function' &&
      typeof tx.customerDocument?.update === 'function' &&
      typeof tx.customerDocument?.create === 'function'
    ) {
      const existingPhoto = await tx.customerDocument.findFirst({
        where: { customerId, type: DocumentType.applicant_photo },
        orderBy: { uploadedAt: 'desc' },
      });

      if (existingPhoto) {
        await tx.customerDocument.update({
          where: { id: existingPhoto.id },
          data: {
            fileUrl: normalized,
            ...(bookingId ? { bookingId } : {}),
            uploadedAt: new Date(),
            uploadedById,
          },
        });
        return;
      }

      await tx.customerDocument.create({
        data: {
          customerId,
          bookingId,
          type: DocumentType.applicant_photo,
          fileName: 'applicant_photo.jpg',
          fileUrl: normalized,
          fileSizeKb: 1,
          uploadedById,
        },
      });
      return;
    }

    const docId = bookingId ? `cdoc-${bookingId}-photo` : `cdoc-${customerId}-photo`;
    await tx.customerDocument.upsert({
      where: { id: docId },
      create: {
        id: docId,
        customerId,
        bookingId,
        type: DocumentType.applicant_photo,
        fileName: 'applicant_photo.jpg',
        fileUrl: normalized,
        fileSizeKb: 1,
        uploadedById,
      },
      update: {
        customerId,
        fileUrl: normalized,
        uploadedById,
      },
    });
  }

  private async resolveCustomerPhotoUrl(fileUrl: string | null | undefined, session: any): Promise<string | null> {
    if (!fileUrl) return null;
    const trimmed = String(fileUrl).trim();
    if (!trimmed) return null;

    if (
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('data:')
    ) {
      return trimmed;
    }

    if (!this.storageService) {
      return trimmed;
    }

    let bucket = 'customer-documents';
    let key = trimmed;
    if (trimmed.startsWith('member-documents:')) {
      bucket = 'member-documents';
      key = trimmed.slice('member-documents:'.length);
    } else if (trimmed.startsWith('customer-documents:')) {
      bucket = 'customer-documents';
      key = trimmed.slice('customer-documents:'.length);
    }

    key = key.split('?')[0].trim();
    if (!key) return trimmed;

    try {
      const signed = await this.storageService.generateSignedViewUrl(
        { bucket, key },
        { ...session, isInternalService: true },
      );
      return signed?.viewUrl || trimmed;
    } catch {
      return trimmed;
    }
  }

  /**
   * Helper: System lookup to verify plot registration and validate administrative block scope.
   */
  private async getPlotWithScopeCheck(plotId: string, session: any, reservationId?: string) {
    const plot = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.plot.findUnique({
        where: { id: plotId },
        include: { block: true },
      });
    });

    if (!plot) {
      throw new NotFoundException({
        error: 'PLOT_NOT_REGISTERED',
        message: 'This plot is not registered on the master plan map. Kindly register the plot before proceeding.',
      });
    }

    if (session.role !== 'super_admin') {
      const assigned = session.assignedBlocks || [];
      if (!assigned.includes(plot.blockId)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'Plot is outside your assigned administrative block scope.',
        });
      }
    }

    if (plot.category === 'amenity') {
      throw new BadRequestException({
        error: 'AMENITY_NOT_SELLABLE',
        message: 'Amenity utility plots cannot be booked or sold.',
      });
    }

    if (plot.isAdjustment) {
      throw new BadRequestException({
        error: 'PLOT_UNDER_ADJUSTMENT',
        message: 'This plot is under administrative adjustment/re-survey and cannot be booked.',
      });
    }

    if (plot.lockReason === 'booking_request_pending') {
      throw new ConflictException({
        error: 'BOOKING_REQUEST_PENDING',
        message: 'A booking request is currently pending for this plot.',
      });
    }

    const pendingBookingReq = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.bookingRequest.findFirst({
        where: { plotId: plot.id, status: 'pending' },
      });
    });
    if (pendingBookingReq) {
      throw new ConflictException({
        error: 'BOOKING_REQUEST_PENDING',
        message: 'A booking request is currently pending for this plot.',
      });
    }

    if (plot.status === PlotStatus.booked || plot.status === PlotStatus.allotted) {
      throw new ConflictException({
        error: 'PLOT_ALREADY_BOOKED',
        message: 'This plot has already been committed to another owner.',
      });
    }

    if (plot.status === PlotStatus.reserved) {
      if (!reservationId) {
        throw new ConflictException({
          error: 'PLOT_RESERVED',
          message: 'Plot is currently reserved and cannot be moved to full registration directly. Resolve the reservation in Sort Reservations.',
        });
      }
      const res = await this.prisma.withScopedSession(session, async (tx) => {
        return tx.reservation.findFirst({
          where: {
            id: reservationId,
            plotId: plot.id,
            status: ReservationStatus.active,
          },
        });
      });
      if (!res || (res.validUntil && new Date(res.validUntil) <= new Date()) || res.status === ReservationStatus.expired) {
        throw new BadRequestException({
          error: 'RESERVATION_EXPIRED',
          message: 'This reservation has expired and cannot be moved to booked.',
        });
      }
    } else {
      const activeRes = await this.prisma.withScopedSession(session, async (tx) => {
        return tx.reservation.findFirst({
          where: {
            plotId: plot.id,
            status: ReservationStatus.active,
            validUntil: { gt: new Date() },
          },
        });
      });
      if (activeRes) {
        if (!reservationId || activeRes.id !== reservationId) {
          throw new ConflictException({
            error: 'PLOT_RESERVED',
            message: 'Plot is currently reserved and cannot be moved to full registration directly. Resolve the reservation in Sort Reservations.',
          });
        }
      }
    }

    // Lock check
    if (plot.lockReason === 'booking_request_pending') {
      throw new ConflictException({
        error: 'BOOKING_REQUEST_PENDING',
        message: 'Booking request pending for this plot',
      });
    }

    if (plot.lockedBy && plot.lockedBy !== session.adminId) {
      if (plot.lockedAt && Date.now() - plot.lockedAt.getTime() <= 10 * 60 * 1000) {
        throw new ConflictException({
          error: 'LOCKED_BY_ANOTHER',
          message: 'Plot is currently locked by another admin',
        });
      }
    }

    return plot;
  }

  /**
   * Helper: Compute installment schedule with v2 configurable generator and basis points.
   */
  private computeInstallmentPlan(
    totalPrice: number,
    plan: any,
    pType: PaymentType,
    bookingDate: Date = new Date(),
    session?: any,
  ) {
    if (pType === PaymentType.one_time) {
      return {
        installmentPlanData: null,
        schedule: [],
        planYears: 0,
      };
    }

    if (session) {
      assertAuthorizedForCustomPercentages(session, plan?.downPaymentPercent, plan?.biannualPercent);
    }

    const rawYears = plan?.planYears ?? plan?.years ?? plan?.totalYears ?? 1;
    const planYears = Number(rawYears);

    const downPaymentPercent = plan?.downPaymentPercent ?? STANDARD_INSTALLMENT_PLAN.DOWN_PAYMENT_PERCENT;
    const biannualPercent = plan?.biannualPercent ?? STANDARD_INSTALLMENT_PLAN.BIANNUAL_PERCENT;

    const res = generateSchedule({
      plotPriceRupees: totalPrice,
      planYears,
      downPaymentPercent,
      biannualPercent,
      bookingDate,
      scheduleVersion: 2,
    });

    const downBp = Math.round(downPaymentPercent * 100);
    const biBp = Math.round(biannualPercent * 100);
    const possBp = 800;
    const monthlyBp = 10000 - downBp - biBp - possBp;

    const installmentPlanData = {
      scheduleVersion: 2,
      planYears,
      totalPayment: totalPrice,
      downPaymentBp: downBp,
      biannualBp: biBp,
      possessionBp: possBp,
      monthlyBp,
      downpayment: res.rows[0].amount,
      rowCount: res.rowCount,
      monthlyInstallmentCount: res.monthlyInstallmentCount,
      biannualInstallmentCount: res.biannualInstallmentCount,
      numberOfInstallments: res.numberOfInstallments,
    };

    return {
      installmentPlanData,
      schedule: res.rows,
      planYears,
    };
  }

  /**
   * Helper: Generate an official Down Payment Receipt atomically bound to the downpayment PaymentRecord.
   * Reuses the existing secure receipt numbering, canonical hashing, HMAC, QR verification, and allocation schema.
   */
  private async createDownPaymentReceipt(
    tx: Prisma.TransactionClient,
    params: {
      bookingId: string;
      customerId: string;
      customer: { id: string; fullName: string; membershipNo?: string | null; cnic?: string | null };
      plot: { id: string; plotNumber: string; blockId: string; size?: string; category?: string };
      downPaymentRecord: { id: string; amount: any; paidAmount: any };
      paymentReference?: string | null;
      paperInstallmentRef?: string | null;
      session: any;
      now: Date;
    },
  ) {
    const downPaymentAmount = Number(params.downPaymentRecord.paidAmount || params.downPaymentRecord.amount || 0);
    // Do not fabricate a receipt for a zero or unpaid down payment
    if (downPaymentAmount <= 0) {
      return null;
    }

    // Prevent duplicate receipt creation on retries or repeated submissions
    const existingReceipt = await tx.receiptSubmission.findFirst({
      where: {
        paymentRecordId: params.downPaymentRecord.id,
        status: { notIn: [ReceiptStatus.cancelled, ReceiptStatus.rejected] },
      },
    });
    if (existingReceipt) {
      return existingReceipt;
    }

    // Generate collision-resistant official slip number
    let slipNumber = generateSlipNumber(params.now.getFullYear());
    let collision = await tx.receiptSubmission.findUnique({ where: { slipNumber } });
    let attempts = 0;
    while (collision && attempts < 5) {
      slipNumber = generateSlipNumber(params.now.getFullYear());
      collision = await tx.receiptSubmission.findUnique({ where: { slipNumber } });
      attempts++;
    }

    const verificationToken = crypto.randomBytes(16).toString('hex');
    const securityHash = crypto
      .createHash('sha256')
      .update(`${slipNumber}:${params.customer.id}:${downPaymentAmount}`)
      .digest('hex')
      .substring(0, 16);

    const appUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://primeview.pk').replace(/\/$/, '');
    const qrTarget = `${appUrl}/verify/${slipNumber}`;

    const issuedByAdminId = params.session.adminId || params.session.username || 'admin';
    const issuedByName = params.session.fullName || params.session.username || 'Operations Officer';

    const cleanCnic = (params.customer.cnic || '').replace(/\D/g, '');
    const cnicLast4 = cleanCnic.length >= 4 ? cleanCnic.slice(-4) : cleanCnic;

    const receiptId = `rcpt-dp-${params.bookingId}`;

    const canonicalString = buildReceiptCanonicalString({
      receiptId,
      slipNumber,
      memberId: params.customer.id,
      memberName: params.customer.fullName.trim(),
      membershipNumber: params.customer.membershipNo?.trim() || '<NULL>',
      amount: downPaymentAmount,
      paymentDate: params.now,
      plotId: params.plot.id,
      plotNumber: params.plot.plotNumber,
      paymentRecordId: params.downPaymentRecord.id,
      issuedByAdminId,
      issuedByName,
      issuedAt: params.now,
    });

    const hmacSecret = process.env.RECEIPT_HMAC_SECRET_V1?.trim() || 'primeview_default_secret_hmac_v1';
    const integrityHash = computeReceiptHmac(canonicalString, hmacSecret);

    const createdReceipt = await tx.receiptSubmission.create({
      data: {
        id: receiptId,
        customerId: params.customer.id,
        bookingId: params.bookingId,
        paymentRecordId: params.downPaymentRecord.id,
        depositoryBank: params.paymentReference ? params.paymentReference.trim() : 'Prime View Official Accounts',
        transactionRef: params.paperInstallmentRef?.trim() || '',
        paymentDate: params.now,
        amount: downPaymentAmount,
        paymentKind: PaymentKind.regular,
        previewData: {
          paymentType: 'installment',
          feeType: 'plot_downpayment',
          onAccountOf: 'Down Payment',
          paymentCategory: 'Down Payment',
          paymentMode: params.paymentReference || 'Not provided',
          transactionReference: params.paperInstallmentRef || null,
          depositDate: params.now.toISOString().split('T')[0],
          receiptDate: params.now.toISOString().split('T')[0],
          plotNumber: params.plot.plotNumber,
          blockName: params.plot.blockId,
          plotSize: params.plot.size,
          plotCategory: params.plot.category || 'Residential',
        },
        receiptFileUrl: `/documents/payment-receipt-${params.bookingId}.pdf`,
        status: ReceiptStatus.verified,
        verifiedByAdminId: issuedByAdminId,
        verifiedAt: params.now,
        slipNumber,
        slipNumberFormatVersion: 1,
        securityHash,
        verificationToken,
        qrTarget,
        integrityHash,
        hashKeyVersion: 1,
        memberNameSnapshot: params.customer.fullName.trim(),
        membershipNumberSnapshot: params.customer.membershipNo?.trim() || null,
        cnicLast4Snapshot: cnicLast4,
        plotNumberSnapshot: params.plot.plotNumber,
        blockNameSnapshot: params.plot.blockId,
        amountSnapshot: downPaymentAmount,
        paymentDateSnapshot: params.now,
        paymentRecordIdSnapshot: params.downPaymentRecord.id,
        issuedByNameSnapshot: issuedByName,
        issuedAtSnapshot: params.now,
      },
    });

    await tx.paymentAllocation.create({
      data: {
        id: `alloc-dp-${params.bookingId}`,
        receiptId: createdReceipt.id,
        paymentRecordId: params.downPaymentRecord.id,
        amountApplied: downPaymentAmount,
        allocationType: 'full',
      },
    });

    return createdReceipt;
  }

  /**
   * Helper: Generate an official Full Settlement Receipt atomically bound to the one-time PaymentRecord.
   * Reuses the existing secure receipt numbering, canonical hashing, HMAC, QR verification, and allocation schema.
   * Concurrency-safe: acquires explicit row lock on PaymentRecord, protects revision numbering, and respects replacesReceiptId.
   */
  private async createFullSettlementReceipt(
    tx: Prisma.TransactionClient,
    params: {
      bookingId: string;
      customerId: string;
      customer: { id: string; fullName: string; membershipNo?: string | null; cnic?: string | null };
      plot: { id: string; plotNumber: string; blockId: string; size?: string; category?: string };
      oneTimeRecord: { id: string; amount: any; paidAmount: any };
      paymentReference?: string | null;
      session: any;
      now: Date;
    },
  ) {
    const fullSettlementAmount = Number(params.oneTimeRecord.paidAmount || params.oneTimeRecord.amount || 0);
    // Do not fabricate a receipt for a zero or unpaid settlement
    if (fullSettlementAmount <= 0) {
      return null;
    }

    // 1. Concurrency Hardening: Acquire explicit PostgreSQL row lock on the target PaymentRecord
    await tx.$queryRaw`SELECT 1 FROM "PaymentRecord" WHERE id = ${params.oneTimeRecord.id} FOR UPDATE;`;

    // 2. Prevent duplicate receipt creation: return existing active receipt if one already exists
    const activeReceipt = await tx.receiptSubmission.findFirst({
      where: {
        paymentRecordId: params.oneTimeRecord.id,
        status: { in: [ReceiptStatus.verified, ReceiptStatus.pending] },
      },
    });
    if (activeReceipt) {
      return activeReceipt;
    }

    // 3. Check for prior cancelled/rejected receipts to safely determine revision ID and replacement linkage
    const priorReceipts = await tx.receiptSubmission.findMany({
      where: {
        paymentRecordId: params.oneTimeRecord.id,
      },
      orderBy: { uploadedAt: 'desc' },
      select: { id: true, status: true, replacedBy: { select: { id: true } } },
    });

    const baseId = `rcpt-fs-${params.bookingId}`;
    const receiptId = priorReceipts.length === 0 ? baseId : `${baseId}-r${priorReceipts.length + 1}`;

    const eligiblePredecessor = priorReceipts.find(
      (p) => (p.status === ReceiptStatus.cancelled || p.status === ReceiptStatus.rejected) && !p.replacedBy,
    );
    const replacesReceiptId = eligiblePredecessor ? eligiblePredecessor.id : undefined;

    // 4. Generate collision-resistant official slip number
    let slipNumber = generateSlipNumber(params.now.getFullYear());
    let collision = await tx.receiptSubmission.findUnique({ where: { slipNumber } });
    let attempts = 0;
    while (collision && attempts < 5) {
      slipNumber = generateSlipNumber(params.now.getFullYear());
      collision = await tx.receiptSubmission.findUnique({ where: { slipNumber } });
      attempts++;
    }

    const verificationToken = crypto.randomBytes(16).toString('hex');
    const securityHash = crypto
      .createHash('sha256')
      .update(`${slipNumber}:${params.customer.id}:${fullSettlementAmount}`)
      .digest('hex')
      .substring(0, 16);

    const appUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://primeview.pk').replace(/\/$/, '');
    const qrTarget = `${appUrl}/verify/${slipNumber}`;

    const issuedByAdminId = params.session.adminId || params.session.username || 'admin';
    const issuedByName = params.session.fullName || params.session.username || 'Operations Officer';

    const cleanCnic = (params.customer.cnic || '').replace(/\D/g, '');
    const cnicLast4 = cleanCnic.length >= 4 ? cleanCnic.slice(-4) : cleanCnic;

    const canonicalString = buildReceiptCanonicalString({
      receiptId,
      slipNumber,
      memberId: params.customer.id,
      memberName: params.customer.fullName.trim(),
      membershipNumber: params.customer.membershipNo?.trim() || '<NULL>',
      amount: fullSettlementAmount,
      paymentDate: params.now,
      plotId: params.plot.id,
      plotNumber: params.plot.plotNumber,
      paymentRecordId: params.oneTimeRecord.id,
      issuedByAdminId,
      issuedByName,
      issuedAt: params.now,
    });

    const hmacSecret = process.env.RECEIPT_HMAC_SECRET_V1?.trim() || 'primeview_default_secret_hmac_v1';
    const integrityHash = computeReceiptHmac(canonicalString, hmacSecret);

    const createdReceipt = await tx.receiptSubmission.create({
      data: {
        id: receiptId,
        customerId: params.customer.id,
        bookingId: params.bookingId,
        paymentRecordId: params.oneTimeRecord.id,
        depositoryBank: params.paymentReference ? params.paymentReference.trim() : 'Prime View Official Accounts',
        transactionRef: params.paymentReference ? params.paymentReference.trim() : `TXN-FS-${params.bookingId.slice(-6).toUpperCase()}`,
        paymentDate: params.now,
        amount: fullSettlementAmount,
        paymentKind: PaymentKind.regular,
        previewData: {
          paymentType: 'one_time',
          feeType: 'plot_one_time',
          onAccountOf: 'Full Settlement',
          paymentCategory: 'Full settlement',
          paymentMode: params.paymentReference || 'Not provided',
          transactionReference: params.paymentReference || null,
          depositDate: params.now.toISOString().split('T')[0],
          receiptDate: params.now.toISOString().split('T')[0],
          plotNumber: params.plot.plotNumber,
          blockName: params.plot.blockId,
          plotSize: params.plot.size,
          plotCategory: params.plot.category || 'Residential',
        },
        receiptFileUrl: `/documents/payment-receipt-${params.bookingId}.pdf`,
        status: ReceiptStatus.verified,
        verifiedByAdminId: issuedByAdminId,
        verifiedAt: params.now,
        slipNumber,
        slipNumberFormatVersion: 1,
        securityHash,
        verificationToken,
        qrTarget,
        integrityHash,
        hashKeyVersion: 1,
        memberNameSnapshot: params.customer.fullName.trim(),
        membershipNumberSnapshot: params.customer.membershipNo?.trim() || null,
        cnicLast4Snapshot: cnicLast4,
        plotNumberSnapshot: params.plot.plotNumber,
        blockNameSnapshot: params.plot.blockId,
        amountSnapshot: fullSettlementAmount,
        paymentDateSnapshot: params.now,
        paymentRecordIdSnapshot: params.oneTimeRecord.id,
        issuedByNameSnapshot: issuedByName,
        issuedAtSnapshot: params.now,
        ...(replacesReceiptId ? { replacesReceiptId } : {}),
      },
    });

    await tx.paymentAllocation.create({
      data: {
        id: `alloc-fs-${params.bookingId}`,
        receiptId: createdReceipt.id,
        paymentRecordId: params.oneTimeRecord.id,
        amountApplied: fullSettlementAmount,
        allocationType: 'full',
      },
    });

    return createdReceipt;
  }

  async findAll(session: any, query: { page: number, pageSize: number, search?: string, status?: string }) {
    const andConditions: any[] = [];
    if (session.role !== 'super_admin') {
      andConditions.push({
        bookings: {
          some: {
            plot: {
              blockId: { in: session.assignedBlocks },
            },
          },
        },
      });
    }

    if (query.status && query.status !== 'all') {
      switch (query.status.toLowerCase()) {
        case 'needs_registration':
          andConditions.push({ registrationStatus: 'minimal' });
          break;
        case 'set_plan':
        case 'set_payment_plan':
          andConditions.push({
            registrationStatus: 'complete',
            bookings: {
              some: {
                status: { in: ['active', 'completed'] },
                plot: {
                  status: { in: ['booked', 'reserved'] },
                  ...(session.role !== 'super_admin' ? {
                    blockId: { in: session.assignedBlocks || [] },
                  } : {}),
                },
                payments: { none: {} },
              },
            },
          });
          break;
        case 'active':
          andConditions.push({
            accountStatus: 'active',
            registrationStatus: 'complete',
          });
          break;
        case 'suspended':
          andConditions.push({ accountStatus: 'suspended' });
          break;
        case 'strikes':
          andConditions.push({
            OR: [
              { strikeCount: { gt: 0 } },
              { strikes: { some: {} } },
            ],
          });
          break;
      }
    }

    if (query.search) {
      const s = query.search;
      andConditions.push({
        OR: [
          { id: s },
          { fullName: { contains: s, mode: 'insensitive' } },
          { membershipNo: { contains: s, mode: 'insensitive' } },
          { cnic: { contains: s, mode: 'insensitive' } },
          { phone: { contains: s, mode: 'insensitive' } },
          { email: { contains: s, mode: 'insensitive' } },
          { bookings: { some: { plot: { plotNumber: { contains: s, mode: 'insensitive' } } } } },
          { bookings: { some: { plot: { blockId: { contains: s, mode: 'insensitive' } } } } },
        ],
      });
    }

    const whereClause: any = andConditions.length > 0 ? { AND: andConditions } : {};

    const { page, pageSize } = query;
    const skip = (page - 1) * pageSize;

    return this.prisma.withScopedSession(session, async (tx) => {
      const blockFilter = session.role !== 'super_admin' ? {
        plot: { blockId: { in: session.assignedBlocks || [] } },
      } : {};

      const [total, customers, needsRegistrationCount, setPlanCount] = await Promise.all([
        tx.customer.count({ where: whereClause }),
        tx.customer.findMany({
          where: whereClause,
          skip,
          take: pageSize,
          select: {
            id: true,
            membershipNo: true,
            fullName: true,
            phone: true,
            cnic: true,
            email: true,
            fatherOrHusbandName: true,
            nokName: true,
            nokCnic: true,
            mailingAddress: true,
            city: true,
            createdDate: true,
            accountStatus: true,
            registrationStatus: true,
            credentialsPending: true,
            strikeCount: true,
            documents: {
              where: { type: 'applicant_photo' },
              select: { fileUrl: true },
              orderBy: { uploadedAt: 'desc' },
              take: 1,
            },
            strikes: {
              select: {
                id: true,
                reason: true,
                assignedAt: true,
                assignedBy: true,
                receiptId: true,
                status: true,
                revokedAt: true,
                revokedBy: true,
                revokedById: true,
                revokedByName: true,
                revokedReason: true,
              },
              orderBy: { assignedAt: 'asc' },
            },
            _count: {
              select: { strikes: true, bookings: true }
            },
            bookings: {
              select: {
                id: true,
                paymentType: true,
                bookingDate: true,
                installmentPlan: true,
                paperInstallmentRef: true,
                plot: {
                  select: {
                    id: true,
                    blockId: true,
                    plotNumber: true,
                    size: true,
                    price: true,
                    category: true,
                    block: {
                      select: {
                        name: true,
                      },
                    },
                  },
                },
              }
            }
          },
          orderBy: { createdDate: 'desc' },
        }),
        tx.customer.count({
          where: {
            registrationStatus: 'minimal',
            ...(session.role !== 'super_admin' ? {
              bookings: { some: blockFilter },
            } : {}),
          },
        }),
        tx.booking.count({
          where: {
            customer: { registrationStatus: 'complete' },
            status: { in: ['active', 'completed'] },
            plot: {
              status: { in: ['booked', 'reserved'] },
              ...blockFilter,
            },
            payments: { none: {} },
          },
        }),
      ]);

      if (total === 0 || customers.length === 0) {
        return {
          customers: [],
          total,
          page,
          pageSize,
          counts: {
            needsRegistration: needsRegistrationCount,
            setPlan: setPlanCount,
          },
        };
      }

      const accessibleBookingIds: string[] = [];
      for (const c of customers) {
        for (const b of c.bookings) {
          if (b.plot && (session.role === 'super_admin' || (session.assignedBlocks && session.assignedBlocks.includes(b.plot.blockId)))) {
            accessibleBookingIds.push(b.id);
          }
        }
      }

      const paymentAggMap = new Map<string, {
        billsCount: number;
        totalPaid: number;
        installmentsPaidCount: number;
        installmentsDueCount: number;
      }>();

      if (accessibleBookingIds.length > 0) {
        const aggs = await tx.$queryRaw<Array<{
          bookingId: string;
          billsCount: number;
          totalPaid: number;
          installmentsPaidCount: number;
          installmentsDueCount: number;
        }>>`
          SELECT
            "bookingId",
            COUNT(*)::int AS "billsCount",
            COALESCE(SUM(COALESCE("paidAmount", 0)), 0)::float AS "totalPaid",
            COUNT(*) FILTER (WHERE "feeType" IN ('plot_installment', 'plot_biannual', 'plot_possession') AND "status" = 'paid')::int AS "installmentsPaidCount",
            COUNT(*) FILTER (WHERE "feeType" IN ('plot_installment', 'plot_biannual', 'plot_possession') AND "status" != 'paid')::int AS "installmentsDueCount"
          FROM "PaymentRecord"
          WHERE "bookingId" IN (${Prisma.join(accessibleBookingIds)})
            AND "feeType" IN ('plot_installment', 'plot_one_time', 'plot_downpayment', 'plot_biannual', 'plot_possession')
          GROUP BY "bookingId"
        `;
        for (const row of aggs) {
          paymentAggMap.set(row.bookingId, {
            billsCount: Number(row.billsCount || 0),
            totalPaid: Number(row.totalPaid || 0),
            installmentsPaidCount: Number(row.installmentsPaidCount || 0),
            installmentsDueCount: Number(row.installmentsDueCount || 0),
          });
        }
      }

      // Batch fetch suspension audit history for all customers on this page
      const customerIds = customers.map((c) => c.id);
      const suspensionAudits = await this.prisma.withScopedSession(
        { role: 'system_sweep', source: 'sweep' },
        async (sweepTx) =>
          sweepTx.auditEntry.findMany({
            where: {
              entityType: 'customer',
              entityId: { in: customerIds },
              action: { in: ['CUSTOMER_SUSPENDED', 'CUSTOMER_REINSTATED'] },
            },
            orderBy: { timestamp: 'desc' },
            select: {
              id: true,
              entityId: true,
              action: true,
              newValue: true,
              details: true,
              actorName: true,
              actorId: true,
              timestamp: true,
            },
          }),
      );

      const suspensionMap = new Map<string, Array<{
        id: string;
        action: 'CUSTOMER_SUSPENDED' | 'CUSTOMER_REINSTATED';
        status: 'suspended' | 'active';
        reason: string;
        assignedBy: string;
        assignedAt: string;
      }>>();

      for (const audit of suspensionAudits) {
        let rawReason = (audit?.newValue as any)?.reason;
        if (!rawReason && audit?.details && audit.details.includes('Reason: ')) {
          rawReason = audit.details.split('Reason: ')[1]?.trim();
        }
        const hasValidReason =
          typeof rawReason === 'string' &&
          rawReason.trim() &&
          rawReason.trim().toLowerCase() !== 'none specified' &&
          rawReason.trim().toLowerCase() !== 'none' &&
          rawReason.trim().toLowerCase() !== 'null' &&
          rawReason.trim().toLowerCase() !== 'undefined';

        const record = {
          id: audit.id,
          action: audit.action as 'CUSTOMER_SUSPENDED' | 'CUSTOMER_REINSTATED',
          status: (audit.action === 'CUSTOMER_SUSPENDED' ? 'suspended' : 'active') as 'suspended' | 'active',
          reason: hasValidReason ? rawReason.trim() : 'No reason provided',
          assignedBy: audit.actorName || audit.actorId || 'Super Administrator',
          assignedAt: audit.timestamp.toISOString(),
        };

        const list = suspensionMap.get(audit.entityId) || [];
        list.push(record);
        suspensionMap.set(audit.entityId, list);
      }

      const formattedCustomers = await Promise.all(
        customers.map(async (c) => {
          let plotCount = 0;
          let totalPaid = 0;
          let outstandingTotal = 0;
          let installmentsPaidCount = 0;
          let installmentsDueCount = 0;
          const plots: any[] = [];

          c.bookings.forEach((b) => {
            if (b.plot && (session.role === 'super_admin' || (session.assignedBlocks && session.assignedBlocks.includes(b.plot.blockId)))) {
              plotCount++;
              const agg = paymentAggMap.get(b.id) || {
                billsCount: 0,
                totalPaid: 0,
                installmentsPaidCount: 0,
                installmentsDueCount: 0,
              };
              const billsCount = agg.billsCount;
              const hasPaymentPlan = billsCount > 0;
              const savedPlan = b.installmentPlan as any;
              const savedPrice = Number(savedPlan?.totalPayment || b.plot.price || 0);
              plots.push({
                id: b.plot.id,
                plotId: b.plot.id,
                bookingId: b.id,
                blockId: b.plot.blockId,
                block: b.plot.blockId,
                blockName: b.plot.block?.name || b.plot.blockId,
                plotNumber: b.plot.plotNumber,
                size: b.plot.size || '',
                category: b.plot.category || 'residential',
                price: savedPrice,
                paymentType: (b.paymentType as any) || 'installment',
                bookingDate: b.bookingDate ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date(b.bookingDate)) : '',
                hasPaymentPlan,
                billsCount,
                installmentPlan: savedPlan,
                paperInstallmentRef: b.paperInstallmentRef,
              });
              const price = savedPrice;
              const paid = agg.totalPaid;
              totalPaid += paid;
              outstandingTotal += Math.max(0, price - paid);
              installmentsPaidCount += agg.installmentsPaidCount;
              installmentsDueCount += agg.installmentsDueCount;
            }
          });

          const strikeHistory = (c.strikes || []).map((s: any) => ({
            id: s.id,
            reason: s.reason,
            status: s.status || 'active',
            revokedAt: s.revokedAt ? s.revokedAt.toISOString() : null,
            revokedBy: s.revokedByName || s.revokedBy || null,
            revokedById: s.revokedById || null,
            revokedByName: s.revokedByName || s.revokedBy || null,
            revokedReason: s.revokedReason || null,
            date: s.assignedAt ? s.assignedAt.toISOString() : '',
            assignedAt: s.assignedAt ? s.assignedAt.toISOString() : '',
            assignedBy: s.assignedBy || 'Super Admin',
            receiptId: s.receiptId || undefined,
          }));

          const resolvedApplicantPhotoUrl = await this.resolveCustomerPhotoUrl(
            c.documents?.[0]?.fileUrl,
            session,
          );

          const customerSuspensionHistory = suspensionMap.get(c.id) || [];
          const latestSuspension = customerSuspensionHistory.find((s) => s.action === 'CUSTOMER_SUSPENDED');
          const suspensionReason = latestSuspension?.reason || (c.accountStatus === 'suspended' ? 'No reason provided' : null);

          return {
            id: c.id,
            membershipNo: c.membershipNo,
            fullName: c.fullName,
            phone: c.phone,
            cnic: c.cnic,
            email: c.email,
            fatherOrHusbandName: c.fatherOrHusbandName || undefined,
            nokName: c.nokName || undefined,
            nokCnic: c.nokCnic || undefined,
            mailingAddress: c.mailingAddress || undefined,
            city: c.city || undefined,
            createdDate: c.createdDate ? c.createdDate.toISOString().split('T')[0] : undefined,
            accountStatus: c.accountStatus,
            registrationStatus: c.registrationStatus,
            credentialsPending: c.credentialsPending,
            strikeCount: c.strikeCount ?? c._count?.strikes ?? (c.strikes?.length || 0),
            strikeHistory,
            suspensionReason,
            suspensionHistory: customerSuspensionHistory,
            applicantPhotoUrl: resolvedApplicantPhotoUrl || undefined,
            plotCount,
            plots,
            installmentsPaidCount,
            installmentsDueCount,
            totalPaid,
            outstandingTotal,
          };
        }),
      );

      return {
        customers: formattedCustomers,
        total,
        page,
        pageSize,
        counts: {
          needsRegistration: needsRegistrationCount,
          setPlan: setPlanCount,
        },
      };
    });
  }

  async findOne(id: string, session: any) {
    if (session.role === 'customer' && session.customerId !== id) {
      throw new ForbiddenException({
        reason: 'IDENTITY_REJECTED',
        message: 'You can only view your own profile',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
        include: {
          bookings: {
            include: {
              plot: true,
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
                  allocations: {
                    include: {
                      receipt: true,
                    },
                  },
                },
              },
              societyDocuments: true,
            },
          },
          documents: {
            orderBy: { uploadedAt: 'desc' },
          },
          strikes: {
            orderBy: { assignedAt: 'asc' },
          },
        },
      });
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    if (session.role !== 'super_admin' && session.role !== 'customer') {
      const hasAccess = customer.bookings.some((b) =>
        session.assignedBlocks.includes(b.plot.blockId),
      );
      if (!hasAccess) {
        throw new ForbiddenException({
          reason: 'OUT_OF_SCOPE',
          message: 'You do not have access to this customer',
        });
      }
      customer.bookings = customer.bookings.filter((b) =>
        session.assignedBlocks.includes(b.plot.blockId),
      );
    }

    if (customer.documents && customer.documents.length > 0) {
      await Promise.all(
        customer.documents.map(async (doc: any) => {
          const resolved = await this.resolveCustomerPhotoUrl(doc.fileUrl, session);
          if (resolved) {
            doc.fileUrl = resolved;
          }
        }),
      );
    }

    const applicantPhoto = customer.documents?.find((d: any) => d.type === 'applicant_photo');
    (customer as any).applicantPhotoUrl = applicantPhoto?.fileUrl || null;

    let strikes = customer.strikes || [];
    if (session.role === 'customer' && strikes.length === 0) {
      // Under PostgreSQL RLS, customer_strike_select_policy restricts direct SELECT to super_admin and sub_admin.
      // Safely query the authenticated customer's own strike records scoped strictly to their validated customerId.
      strikes = await this.prisma.withScopedSession(
        { role: 'super_admin' },
        async (tx) =>
          tx.customerStrike.findMany({
            where: { customerId: customer.id },
            orderBy: { assignedAt: 'asc' },
          }),
      );
    }

    (customer as any).strikes = strikes;
    const activeStrikes = strikes.filter((s: any) => s.status !== 'revoked');
    (customer as any).strikeCount = customer.strikeCount ?? activeStrikes.length ?? 0;
    (customer as any).strikeHistory = strikes.map((s: any) => ({
      id: s.id,
      reason: s.reason,
      status: s.status || 'active',
      revokedAt: s.revokedAt ? s.revokedAt.toISOString() : null,
      revokedBy: s.revokedByName || s.revokedBy || null,
      revokedById: s.revokedById || null,
      revokedByName: s.revokedByName || s.revokedBy || null,
      revokedReason: s.revokedReason || null,
      date: s.assignedAt ? s.assignedAt.toISOString() : '',
      assignedAt: s.assignedAt ? s.assignedAt.toISOString() : '',
      assignedBy: s.assignedBy || 'Super Administrator',
      receiptId: s.receiptId || undefined,
    }));

    const isAdmin = session.role === 'super_admin' || Boolean(session.permissions?.can_view_customers);
    if (isAdmin) {
      const suspensionAudits = await this.prisma.withScopedSession(
        { role: 'system_sweep', source: 'sweep' },
        async (tx) =>
          tx.auditEntry.findMany({
            where: {
              entityType: 'customer',
              entityId: customer.id,
              action: { in: ['CUSTOMER_SUSPENDED', 'CUSTOMER_REINSTATED'] },
            },
            orderBy: { timestamp: 'desc' },
            select: {
              id: true,
              action: true,
              newValue: true,
              details: true,
              actorName: true,
              actorId: true,
              timestamp: true,
            },
          }),
      );

      const suspensionHistory = suspensionAudits.map((audit) => {
        let rawReason = (audit?.newValue as any)?.reason;
        if (!rawReason && audit?.details && audit.details.includes('Reason: ')) {
          rawReason = audit.details.split('Reason: ')[1]?.trim();
        }
        const hasValidReason =
          typeof rawReason === 'string' &&
          rawReason.trim() &&
          rawReason.trim().toLowerCase() !== 'none specified' &&
          rawReason.trim().toLowerCase() !== 'none' &&
          rawReason.trim().toLowerCase() !== 'null' &&
          rawReason.trim().toLowerCase() !== 'undefined';

        return {
          id: audit.id,
          action: audit.action as 'CUSTOMER_SUSPENDED' | 'CUSTOMER_REINSTATED',
          status: (audit.action === 'CUSTOMER_SUSPENDED' ? 'suspended' : 'active') as 'suspended' | 'active',
          reason: hasValidReason ? rawReason.trim() : 'No reason provided',
          assignedBy: audit.actorName || audit.actorId || 'Super Administrator',
          assignedAt: audit.timestamp.toISOString(),
        };
      });

      (customer as any).suspensionHistory = suspensionHistory;
      const latestSuspension = suspensionHistory.find((s) => s.action === 'CUSTOMER_SUSPENDED');
      (customer as any).suspensionReason = latestSuspension?.reason || (customer.accountStatus === 'suspended' ? 'No reason provided' : null);
    } else {
      // For member portal, if the account is suspended, expose the administrator suspension reason
      delete (customer as any).suspensionHistory;
      if (customer.accountStatus === 'suspended') {
        const latestSuspension = await this.prisma.withScopedSession(
          { role: 'system_sweep', source: 'sweep' },
          async (tx) =>
            tx.auditEntry.findFirst({
              where: {
                entityType: 'customer',
                entityId: customer.id,
                action: 'CUSTOMER_SUSPENDED',
              },
              orderBy: { timestamp: 'desc' },
            }),
        );
        let rawReason = (latestSuspension?.newValue as any)?.reason;
        if (!rawReason && latestSuspension?.details && latestSuspension.details.includes('Reason: ')) {
          rawReason = latestSuspension.details.split('Reason: ')[1]?.trim();
        }
        const hasValidReason =
          typeof rawReason === 'string' &&
          rawReason.trim() &&
          rawReason.trim().toLowerCase() !== 'none specified' &&
          rawReason.trim().toLowerCase() !== 'none' &&
          rawReason.trim().toLowerCase() !== 'null' &&
          rawReason.trim().toLowerCase() !== 'undefined';
        (customer as any).suspensionReason = hasValidReason ? rawReason.trim() : 'No reason provided by administration.';
      } else {
        delete (customer as any).suspensionReason;
      }
    }

    if (customer.bookings) {
      customer.bookings.forEach((b: any) => {
        if (b.plot && b.plot.price !== undefined && b.plot.price !== null) {
          b.plot.price = Number(b.plot.price);
        }
      });
    }

    return customer;
  }

  /**
   * GET /customers/:customerId/bookings/:bookingId/plan
   * Minimal selected fields for printable installment plan with strict block scoping (404 on out-of-scope).
   */
  async getBookingInstallmentPlan(customerId: string, bookingId: string, session: any) {
    if (session.role === 'customer' && session.customerId !== customerId) {
      throw new ForbiddenException({
        reason: 'IDENTITY_REJECTED',
        message: 'You can only view your own installment plan',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          fullName: true,
          fatherOrHusbandName: true,
          cnic: true,
          membershipNo: true,
          mailingAddress: true,
          city: true,
          phone: true,
        },
      });
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const booking = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.booking.findFirst({
        where: {
          id: bookingId,
          customerId: customerId,
        },
        select: {
          id: true,
          customerId: true,
          plotId: true,
          paymentType: true,
          status: true,
          bookingDate: true,
          paperInstallmentRef: true,
          paymentReference: true,
          installmentPlan: true,
          plot: {
            select: {
              id: true,
              plotNumber: true,
              blockId: true,
              size: true,
              category: true,
              price: true,
              block: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          payments: {
            orderBy: [
              { dueDate: 'asc' },
              { installmentNumber: 'asc' },
            ],
            select: {
              id: true,
              feeType: true,
              installmentNumber: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
              allocations: {
                select: {
                  id: true,
                  amountApplied: true,
                  allocationType: true,
                  receipt: {
                    select: {
                      id: true,
                      slipNumber: true,
                      status: true,
                      verifiedAt: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    // Sub-admin block scope enforcement: must return 404 if booking is outside assigned blocks
    if (session.role !== 'super_admin' && session.role !== 'customer') {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      if (!booking.plot?.blockId || !assigned.includes(booking.plot.blockId)) {
        throw new NotFoundException('Booking not found or out of scope');
      }
    }

    return {
      customer,
      booking: {
        id: booking.id,
        customerId: booking.customerId,
        plotId: booking.plotId,
        paymentType: booking.paymentType,
        status: booking.status,
        bookingDate: booking.bookingDate,
        paperInstallmentRef: booking.paperInstallmentRef,
        paymentReference: booking.paymentReference,
        installmentPlan: booking.installmentPlan,
        plot: {
          ...booking.plot,
          price: booking.plot?.price !== undefined && booking.plot?.price !== null ? Number(booking.plot.price) : 0,
        },
        payments: booking.payments.map((p) => ({
          ...p,
          amount: Number(p.amount),
          paidAmount: Number(p.paidAmount),
          allocations: (p.allocations || []).map((a) => ({
            ...a,
            amountApplied: Number(a.amountApplied),
          })),
        })),
      },
    };
  }

  /**
   * 1. POST /customers/minimal-booking
   * Minimal Sub Admin Quick Booking Flow (Change Request 07 §5).
   * Creates Customer (minimal, credentialsPending: true) + Booking + flips Plot to booked in 1 atomic transaction.
   */
  async searchForPicker(session: any, query: string) {
    if (!session || (session.role !== 'super_admin' && session.role !== 'sub_admin')) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Members cannot access administrative customer search.',
      });
    }

    const s = (query || '').trim();
    if (s.length < 2) {
      return { members: [] };
    }

    const digitsOnly = s.replace(/\D/g, '');
    const orConditions: any[] = [
      { fullName: { contains: s, mode: 'insensitive' } },
      { membershipNo: { contains: s, mode: 'insensitive' } },
      { cnic: { contains: s, mode: 'insensitive' } },
      { phone: { contains: s, mode: 'insensitive' } },
    ];

    if (digitsOnly.length > 0) {
      orConditions.push({ cnic: { contains: digitsOnly, mode: 'insensitive' } });
      orConditions.push({ phone: { contains: digitsOnly, mode: 'insensitive' } });

      let formatted = '';
      if (digitsOnly.length <= 5) {
        formatted = digitsOnly;
      } else if (digitsOnly.length <= 12) {
        formatted = `${digitsOnly.slice(0, 5)}-${digitsOnly.slice(5)}`;
      } else {
        formatted = `${digitsOnly.slice(0, 5)}-${digitsOnly.slice(5, 12)}-${digitsOnly.slice(12, 13)}`;
      }
      if (formatted && formatted !== s && formatted !== digitsOnly) {
        orConditions.push({ cnic: { contains: formatted, mode: 'insensitive' } });
      }
    }

    const whereClause: any = {
      OR: orConditions,
    };

    return await this.prisma.withScopedSession(session, async (tx) => {
      const customers = await tx.customer.findMany({
        where: whereClause,
        take: 8,
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          cnic: true,
          phone: true,
          email: true,
          city: true,
          mailingAddress: true,
          nokCnic: true,
          nokName: true,
          registrationStatus: true,
          accountStatus: true,
          _count: {
            select: {
              bookings: {
                where: {
                  status: { notIn: ['cancelled', 'released', 'void'] },
                },
              },
            },
          },
        },
        orderBy: { fullName: 'asc' },
      });

      return {
        members: customers.map((c) => ({
          id: c.id,
          fullName: c.fullName,
          membershipNo: c.membershipNo || '',
          cnic: c.cnic,
          phone: c.phone || '',
          email: c.email || '',
          city: c.city || c.mailingAddress || '',
          nokCnic: c.nokCnic || '',
          nokName: c.nokName || '',
          plotCount: c._count?.bookings || 0,
          registrationStatus: c.registrationStatus,
          accountStatus: c.accountStatus,
        })),
      };
    });
  }

  async matchCustomer(
    session: any,
    query: { cnic?: string; phone?: string; name?: string },
  ) {
    if (!session || (session.role !== 'super_admin' && session.role !== 'sub_admin')) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Members cannot access administrative customer matching.',
      });
    }

    const rawCnic = query.cnic ? query.cnic.trim() : '';
    const rawPhone = query.phone ? query.phone.trim() : '';
    const rawName = query.name ? query.name.trim() : '';

    const cleanCnic = rawCnic.replace(/\D/g, '');
    const cleanPhone = rawPhone.replace(/\D/g, '');

    return this.prisma.withScopedSession(session, async (tx) => {
      let cnicMatch: any = null;
      let phoneMatch: any = null;
      let nameMatches: any[] = [];

      // 1. CNIC exact identity match
      if (cleanCnic.length === 13) {
        const formatted = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
        const found = await tx.customer.findFirst({
          where: {
            OR: [{ cnic: cleanCnic }, { cnic: formatted }],
          },
          select: {
            id: true,
            fullName: true,
            membershipNo: true,
            cnic: true,
            phone: true,
            email: true,
            city: true,
            registrationStatus: true,
          },
        });
        if (found) {
          cnicMatch = found;
        }
      }

      // 2. Phone match (suggestion only)
      if (cleanPhone.length >= 10) {
        const formattedLocal = cleanPhone.length === 11 ? cleanPhone : `0${cleanPhone.slice(-10)}`;
        const formattedWithDash = `${formattedLocal.slice(0, 4)}-${formattedLocal.slice(4)}`;
        const found = await tx.customer.findFirst({
          where: {
            id: cnicMatch ? { not: cnicMatch.id } : undefined,
            OR: [
              { phone: cleanPhone },
              { phone: formattedLocal },
              { phone: formattedWithDash },
              { phone: `+92${cleanPhone.slice(-10)}` },
            ],
          },
          select: {
            id: true,
            fullName: true,
            membershipNo: true,
            cnic: true,
            phone: true,
            email: true,
            city: true,
            registrationStatus: true,
          },
        });
        if (found) {
          phoneMatch = found;
        }
      }

      // 3. Name matches (suggestion only - two different people can share a name)
      if (rawName.length >= 2) {
        const excludedIds = [cnicMatch?.id, phoneMatch?.id].filter(Boolean);
        nameMatches = await tx.customer.findMany({
          where: {
            id: excludedIds.length > 0 ? { notIn: excludedIds } : undefined,
            fullName: { equals: rawName, mode: 'insensitive' },
          },
          select: {
            id: true,
            fullName: true,
            membershipNo: true,
            cnic: true,
            phone: true,
            email: true,
            city: true,
            registrationStatus: true,
          },
          take: 3,
        });
      }

      return {
        cnicMatch,
        phoneMatch,
        nameMatches,
      };
    });
  }

  async createMinimalBooking(dto: CreateMinimalBookingDto, session: any) {
    if (session.role === 'sub_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Send a booking request instead',
      });
    }

    const isSuper = session.role === 'super_admin';
    const hasBox1 = Boolean(
      session.permissions?.can_book &&
      session.permissions?.can_reserve &&
      session.permissions?.can_view_master_plan
    );
    const hasBox2 = Boolean(
      session.permissions?.can_create_customer &&
      session.permissions?.can_view_customers
    );
    const canBook = isSuper || hasBox1 || hasBox2;
    if (!canBook) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to book plots.',
      });
    }

    const plot = await this.getPlotWithScopeCheck(dto.plotId, session, dto.reservationId);

    if (plot.lockReason === 'booking_request_pending') {
      throw new ConflictException({
        error: 'BOOKING_REQUEST_PENDING',
        message: 'Booking request pending for this plot',
      });
    }

    let effectivePrice = Number(plot.price);
    const canSetPrice =
      isSuper ||
      ((hasBox1 || hasBox2) &&
        Array.isArray(session.assignedBlocks) &&
        session.assignedBlocks.includes(plot.blockId));

    if (dto.plotPrice !== undefined && dto.plotPrice !== null) {
      const parsedPrice = Number(dto.plotPrice);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Total Payment (Plot Price) must be a valid positive amount greater than zero.',
        });
      }
      if (!canSetPrice) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'You do not have permission to set plot price in this block.',
        });
      }
      effectivePrice = parsedPrice;
    }

    if (effectivePrice <= 0 || effectivePrice % 10 !== 0 || !Number.isInteger(effectivePrice)) {
      throw new BadRequestException({
        error: 'INVALID_PLOT_PRICE',
        message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
      });
    }

    const cleanCnic = dto.cnic ? dto.cnic.replace(/\D/g, '') : null;
    if (cleanCnic && cleanCnic.length !== 13) {
      throw new BadRequestException({
        error: 'INVALID_CNIC',
        message: 'CNIC must be exactly 13 digits.',
      });
    }

    const now = new Date();
    const customerId = `cust-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const bookingId = `book-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 0. Concurrency Hardening: Acquire explicit pessimistic PostgreSQL row lock on target Plot
      await tx.$queryRaw`SELECT 1 FROM "Plot" WHERE id = ${dto.plotId} FOR UPDATE;`;

      // 1. Resolve Customer (Explicit customerId / matchedCustomerId -> CNIC match -> Create minimal if new. Name match is NEVER auto-attached!)
      const targetCustomerId = dto.customerId || dto.matchedCustomerId;
      const trimmedName = dto.customerName.trim();
      let customer: any = null;

      if (targetCustomerId) {
        customer = await tx.customer.findUnique({
          where: { id: targetCustomerId },
        });
        if (!customer) {
          throw new NotFoundException({
            error: 'CUSTOMER_NOT_FOUND',
            message: 'Customer not found.',
          });
        }
        if (cleanCnic) {
          const formattedCnic = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
          const cnicOwner = await tx.customer.findFirst({
            where: {
              id: { not: targetCustomerId },
              OR: [{ cnic: cleanCnic }, { cnic: formattedCnic }],
            },
          });
          if (cnicOwner) {
            throw new ConflictException({
              error: 'DUPLICATE_CNIC',
              message: `This CNIC belongs to ${cnicOwner.fullName} (${cnicOwner.membershipNo || 'No membership #'}).`,
            });
          }
        }
      } else if (cleanCnic) {
        const formattedCnic = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
        customer = await tx.customer.findFirst({
          where: {
            OR: [{ cnic: cleanCnic }, { cnic: formattedCnic }],
          },
        });
      }

      // REMOVED: Auto-matching by name. Two different people can share a name.
      // Name matches only attach when the admin explicitly provides matchedCustomerId / customerId.

      if (customer) {
        const updateData: any = {
          city: dto.city.trim() || customer.city,
          mailingAddress: customer.mailingAddress || dto.city.trim() || undefined,
        };
        if (!customer.phone && dto.phone) {
          updateData.phone = dto.phone.trim();
        }
        if (!customer.email && dto.email) {
          updateData.email = dto.email.trim();
        }
        if (!customer.cnic && cleanCnic) {
          updateData.cnic = cleanCnic;
        }
        customer = await tx.customer.update({
          where: { id: customer.id },
          data: updateData,
        });
      } else {
        customer = await tx.customer.create({
          data: {
            id: customerId,
            fullName: trimmedName,
            cnic: cleanCnic,
            phone: dto.phone.trim(),
            email: dto.email?.trim() || null,
            city: dto.city.trim(),
            mailingAddress: dto.city.trim(),
            registrationStatus: 'minimal',
            credentialsPending: true,
            accountStatus: 'active',
            termsAccepted: false,
          },
        });
      }

      // 2. Create Booking (Only holds the plot as booked)
      if (effectivePrice !== Number(plot.price)) {
        const existingPlotBills = await tx.paymentRecord.findMany({
          where: {
            booking: { plotId: plot.id },
          },
          select: {
            id: true,
            paidAmount: true,
            status: true,
          },
        });
        const hasPaidBill = existingPlotBills.some((b) => Number(b.paidAmount) > 0 || b.status === PaymentStatus.paid);
        if (hasPaidBill) {
          throw new BadRequestException({
            error: 'PRICE_CHANGE_FORBIDDEN',
            message: 'Cannot change plot price because payments have already been recorded against this plot.',
          });
        }

        await tx.plot.update({
          where: { id: plot.id },
          data: { price: effectivePrice },
        });
        plot.price = effectivePrice as any;
      }

      const pendingBookingReq = await tx.bookingRequest.findFirst({
        where: { plotId: plot.id, status: 'pending' },
      });
      if (pendingBookingReq || plot.lockReason === 'booking_request_pending') {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'A booking request is currently pending for this plot.',
        });
      }

      const newBooking = await tx.booking.create({
        data: {
          id: bookingId,
          customerId: customer.id,
          plotId: plot.id,
          paymentType: PaymentType.installment,
          status: 'active',
          registrationStatus: customer.registrationStatus || 'minimal',
          bookingDate: now,
          paymentReference: dto.paymentReference ? dto.paymentReference.trim() : null,
          paymentMethod: dto.paymentMethod ? dto.paymentMethod.trim() : null,
          initialPaymentType: dto.initialPaymentType ? dto.initialPaymentType.trim() : null,
          receiptFileUrl: dto.receiptFileUrl ? dto.receiptFileUrl.trim() : dto.receiptStorageKey ? dto.receiptStorageKey.trim() : null,
          createdByAdminId: session.adminId || session.username,
        },
      });

      if (dto.receiptStorageKey || dto.receiptFileUrl) {
        const fileKey = (dto.receiptStorageKey || dto.receiptFileUrl)!.trim();
        await tx.customerDocument.create({
          data: {
            customerId: customer.id,
            bookingId: newBooking.id,
            type: DocumentType.other,
            label: 'Quick Booking Payment Receipt',
            fileName: `Quick_Booking_Receipt_${plot.plotNumber}.jpg`,
            fileUrl: fileKey,
            fileSizeKb: 512,
            uploadedById: session.adminId || session.username,
          },
        });
      }

      // 3. Flip Plot to booked & clear locks (Do not allot, do not mark plot price paid, do not call maybeAllotIfFullyPaid)
      const targetPlotStatus = PlotStatus.booked;

      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: plot.status,
        toStatus: targetPlotStatus,
        changedBy: session.adminId || session.username,
        source: 'book',
        plotData: {
          currentOwnerId: customer.id,
          lockedBy: null,
          lockedAt: null,
        },
      });

      const updatedPlot = {
        ...plot,
        status: targetPlotStatus,
        currentOwnerId: customer.id,
        lockedBy: null,
        lockedAt: null,
      };

      // 4. Supersede active and confirmed reservations on that plot
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: ['active', 'confirmed'] },
        },
        data: {
          status: 'superseded',
          supersededAt: now,
          supersededByBookingId: bookingId,
          resolutionNote: `Superseded by booking ${bookingId}`,
        },
      });

      // 5. System Document
      const doc = await tx.societyDocument.create({
        data: {
          id: `doc-${bookingId}-1`,
          customerId: customer.id,
          bookingId: newBooking.id,
          type: GeneratedDocType.booking_confirmation,
          fileName: `Quick_Booking_Confirmation_Plot_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-confirmation-${bookingId}.pdf`,
          fileSizeKb: 1024,
        },
      });

      // 6. Audit Entry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_BOOKED',
          entityType: 'booking',
          entityId: bookingId,
          details: `Quick Booking for Plot ${plot.plotNumber} created by ${session.fullName || session.username} for ${customer.fullName} (Minimal Registration)`,
          newValue: {
            plotId: plot.id,
            customerId: customer.id,
            bookingId: bookingId,
            paymentType: PaymentType.installment,
            salePrice: Number(plot.price),
            plotNumber: plot.plotNumber,
            customerName: customer.fullName,
            cnic: customer.cnic,
            city: customer.city,
          },
        },
      });

      // Supersede active and confirmed reservations on that plot
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: [ReservationStatus.active, ReservationStatus.confirmed] },
        },
        data: {
          status: ReservationStatus.superseded,
          supersededAt: now,
          supersededByBookingId: bookingId,
          resolutionNote: `Superseded by minimal booking ${bookingId}`,
        },
      });

      return { customer, booking: newBooking, plot: updatedPlot, doc };
    });

    // Supabase Realtime Broadcasts
    await this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId: result.customer.id,
      bookedBy: session.adminId,
    });
    await this.realtime.broadcast('plots', 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId: result.customer.id,
      bookedBy: session.adminId,
    });
    await this.realtime.broadcast('customers', 'CUSTOMER_CREATED', { customerId: result.customer.id });

    return {
      ok: true,
      customer: result.customer,
      booking: result.booking,
    };
  }

  /**
   * 2. POST /customers/:id/complete-registration
   * Super Admin Action: Complete Member Registration (Change Request 07 §5).
   * Upgrades minimal customer to 'complete', generates password, establishes official installment schedule & fees.
   */
  async completeMemberRegistration(id: string, dto: CompleteRegistrationDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasCustomerBox = isSuper || Boolean(
      session.permissions?.can_create_customer ||
      (session.permissions?.can_book && session.permissions?.can_view_customers)
    );
    if (!hasCustomerBox) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to complete member registrations.',
      });
    }

    if (dto.phone) {
      const phoneDigits = dto.phone.replace(/\D/g, '');
      if (phoneDigits.length > 11) {
        throw new BadRequestException({
          error: 'INVALID_PHONE',
          message: 'Phone number cannot be greater than 11 digits.',
        });
      }
    }

    // Pre-hash password OUTSIDE database transaction (bcrypt is CPU intensive)
    let preHashedPassword = '';
    let initialPassword = '';
    if (dto.portalPassword && dto.portalPassword.trim().length > 0) {
      initialPassword = dto.portalPassword.trim();
      preHashedPassword = await bcrypt.hash(initialPassword, 10);
    }

    const now = new Date();
    let effectivePrice = 0;
    let targetMembershipNo = '';
    let plot: any = null;
    let booking: any = null;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Read & verify customer and booking
      const customer = await tx.customer.findUnique({
        where: { id },
        include: { bookings: { include: { plot: true } } },
      });

      if (!customer) {
        throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Customer record not found.' });
      }

      if (customer.registrationStatus === 'complete' && !customer.credentialsPending && customer.membershipNo) {
        throw new BadRequestException({
          error: 'ALREADY_COMPLETE',
          message: 'Customer registration is already complete.',
        });
      }

      const cleanCnic = dto.cnic
        ? dto.cnic.replace(/\D/g, '')
        : (customer.cnic ? customer.cnic.replace(/\D/g, '') : null);

      if (cleanCnic && cleanCnic.length !== 13) {
        throw new BadRequestException({
          error: 'INVALID_CNIC',
          message: 'Customer CNIC must be exactly 13 digits.',
        });
      }

      if (dto.nokCnic) {
        const isUnchanged = Boolean(customer.nokCnic && dto.nokCnic.trim() === customer.nokCnic.trim());
        if (!isUnchanged) {
          const cleanNokCnic = dto.nokCnic.replace(/\D/g, '');
          if (cleanNokCnic.length !== 13) {
            throw new BadRequestException({
              error: 'INVALID_CNIC',
              message: 'Nominee CNIC must be exactly 13 digits.',
            });
          }
        }
      }

      let existingMemberWithCnic: any = null;
      if (cleanCnic) {
        const formattedCnic = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
        existingMemberWithCnic = await tx.customer.findFirst({
          where: {
            id: { not: customer.id },
            OR: [{ cnic: cleanCnic }, { cnic: formattedCnic }],
          },
        });
      }

      const isMergeConfirmed = Boolean(
        dto.confirmMerge ||
        (dto.linkToCustomerId && existingMemberWithCnic && dto.linkToCustomerId === existingMemberWithCnic.id)
      );

      if (existingMemberWithCnic && !isMergeConfirmed) {
        throw new ConflictException({
          error: 'CNIC_EXISTS_DIFFERENT_MEMBER',
          message: `This CNIC belongs to ${existingMemberWithCnic.fullName} (${existingMemberWithCnic.membershipNo || 'No membership #'}).`,
          existingMember: {
            id: existingMemberWithCnic.id,
            fullName: existingMemberWithCnic.fullName,
            membershipNo: existingMemberWithCnic.membershipNo,
            phone: existingMemberWithCnic.phone,
            email: existingMemberWithCnic.email,
            city: existingMemberWithCnic.city,
          },
        });
      }

      targetMembershipNo = isMergeConfirmed
        ? (existingMemberWithCnic.membershipNo || dto.membershipNo.trim())
        : dto.membershipNo.trim();

      if (!isMergeConfirmed) {
        const dupMem = await tx.customer.findFirst({
          where: {
            membershipNo: { equals: targetMembershipNo, mode: 'insensitive' },
            id: { not: customer.id },
          },
        });

        if (dupMem) {
          throw new BadRequestException({
            error: 'MEMBERSHIP_EXISTS',
            message: `Membership Number "${targetMembershipNo}" is already assigned to ${dupMem.fullName}.`,
          });
        }
      }

      booking = dto.plotId
        ? customer.bookings.find((b: any) => b.plotId === dto.plotId)
        : dto.bookingId
          ? customer.bookings.find((b: any) => b.id === dto.bookingId)
          : customer.bookings[0];

      if (!booking) {
        throw new BadRequestException({
          error: 'BOOKING_NOT_FOUND',
          message: 'No associated booking found for this customer.',
        });
      }

      plot = booking.plot;
      if (session.role === 'sub_admin') {
        const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
        if (!plot?.blockId || !assigned.includes(plot.blockId)) {
          throw new ForbiddenException({
            error: 'FORBIDDEN_BLOCK',
            message: 'You do not have administrative access to this plot block.',
          });
        }
      }
      let passwordHash = '';
      if (isMergeConfirmed && existingMemberWithCnic.passwordHash) {
        passwordHash = existingMemberWithCnic.passwordHash;
        initialPassword = '[Existing Member Password Retained]';
      } else {
        if (!preHashedPassword) {
          throw new BadRequestException({
            error: 'PASSWORD_REQUIRED',
            message: 'Portal password is required to complete member registration.',
          });
        }
        passwordHash = preHashedPassword;
      }

      effectivePrice = Number(plot.price);
      const canSetPrice =
        session.role === 'super_admin' ||
        (((Boolean(session.permissions?.can_book) && Boolean(session.permissions?.can_reserve) && Boolean(session.permissions?.can_view_master_plan)) ||
          (Boolean(session.permissions?.can_create_customer) && Boolean(session.permissions?.can_view_customers))) &&
          Array.isArray(session.assignedBlocks) &&
          session.assignedBlocks.includes(plot.blockId));

      const candidatePrice = (dto.plotPrice !== undefined && dto.plotPrice !== null)
        ? Number(dto.plotPrice)
        : (dto.installmentPlan?.totalPayment !== undefined && dto.installmentPlan?.totalPayment !== null)
          ? Number(dto.installmentPlan.totalPayment)
          : undefined;

      if (candidatePrice !== undefined) {
        const parsedPrice = Number(candidatePrice);
        if (isNaN(parsedPrice) || parsedPrice <= 0) {
          throw new BadRequestException({
            error: 'INVALID_PLOT_PRICE',
            message: 'Total Payment (Plot Price) must be a valid positive amount greater than zero.',
          });
        }
        if (!canSetPrice) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'You do not have permission to set plot price in this block.',
          });
        }
        effectivePrice = parsedPrice;
      }

      if (effectivePrice <= 0 || effectivePrice % 10 !== 0 || !Number.isInteger(effectivePrice)) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
        });
      }

      // If plot money is already paid, do not change the price
      const hasPaidPlotMoney = await tx.paymentRecord.findFirst({
        where: {
          bookingId: booking.id,
          paidAmount: { gt: 0 },
          feeType: { in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession] },
        },
        select: { id: true },
      });
      if (hasPaidPlotMoney && effectivePrice !== Number(plot.price)) {
        throw new BadRequestException({
          error: 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS',
          message: 'Cannot change price because plot money has already been paid.',
        });
      }

      const pType = dto.paymentType === 'one_time' ? PaymentType.one_time : PaymentType.installment;
      const bookingDate = booking.bookingDate || now;

      // 0. Save that number onto the plot in the same save, before the schedule is built
      const priceTypedOnThisSave = dto.plotPrice !== undefined && dto.plotPrice !== null && Number(dto.plotPrice) > 0;
      const isPriceChanged = effectivePrice !== Number(plot.price);

      if (priceTypedOnThisSave || isPriceChanged) {
        await tx.plot.update({
          where: { id: plot.id },
          data: { price: effectivePrice },
        });
        plot.price = effectivePrice as any;
      }

      // Build the installment plan, the downpayment, and schedule from that saved price
      const {
        installmentPlanData,
        schedule,
      } = this.computeInstallmentPlan(effectivePrice, dto.installmentPlan, pType, bookingDate, session);

      // 1. Resolve & Update Customer (Merge into existing member if confirmed, or update current minimal customer)
      let effectiveCustomer: any = null;

      if (isMergeConfirmed) {
        // Point 4: Merge Plan
        // a. Check minimal customer has no other bookings
        const otherBookingsCount = await tx.booking.count({
          where: {
            customerId: customer.id,
            id: { not: booking.id },
          },
        });
        if (otherBookingsCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_OTHER_BOOKINGS',
            message: `Cannot merge minimal customer: member has ${otherBookingsCount} other booking(s).`,
          });
        }

        // b. Check minimal customer has no other payment records
        const otherPaymentsCount = await tx.paymentRecord.count({
          where: {
            booking: { customerId: customer.id, id: { not: booking.id } },
          },
        });
        if (otherPaymentsCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_OTHER_PAYMENTS',
            message: 'Cannot merge minimal customer: member has payment records associated with other files.',
          });
        }

        // c. Check minimal customer has no other documents (including bookingId IS NULL such as applicant_photo or cnic_copy)
        const otherDocsCount = await tx.customerDocument.count({
          where: {
            customerId: customer.id,
            OR: [
              { bookingId: null },
              { bookingId: { not: booking.id } },
            ],
          },
        });
        if (otherDocsCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_OTHER_DOCUMENTS',
            message: 'Cannot merge minimal customer: member has independent documents on file (e.g. profile photo or documents not tied to this booking).',
          });
        }

        // d. Check other SocietyDocuments
        const otherSocietyDocsCount = await tx.societyDocument.count({
          where: {
            customerId: customer.id,
            bookingId: { not: booking.id },
          },
        });
        if (otherSocietyDocsCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_OTHER_DOCUMENTS',
            message: 'Cannot merge minimal customer: member has society documents for other bookings.',
          });
        }

        // e. Check CustomerStrike
        const strikesCount = await tx.customerStrike.count({
          where: { customerId: customer.id },
        });
        if (strikesCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_STRIKES',
            message: 'Cannot merge minimal customer: member has strike records on file.',
          });
        }

        // f. Check Reservation
        const resCount = await tx.reservation.count({
          where: { customerId: customer.id },
        });
        if (resCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_RESERVATIONS',
            message: 'Cannot merge minimal customer: member has reservations associated with their account.',
          });
        }

        // g. Check ReceiptSubmission for other bookings
        const otherReceiptsCount = await tx.receiptSubmission.count({
          where: {
            customerId: customer.id,
            bookingId: { not: booking.id },
          },
        });
        if (otherReceiptsCount > 0) {
          throw new ConflictException({
            error: 'CANNOT_MERGE_HAS_RECEIPTS',
            message: 'Cannot merge minimal customer: member has receipts associated with other bookings.',
          });
        }

        // h. Move existing documents and receipts for this booking to existing member
        await tx.customerDocument.updateMany({
          where: { customerId: customer.id, bookingId: booking.id },
          data: { customerId: existingMemberWithCnic.id },
        });

        await tx.societyDocument.updateMany({
          where: { customerId: customer.id, bookingId: booking.id },
          data: { customerId: existingMemberWithCnic.id },
        });

        await tx.receiptSubmission.updateMany({
          where: { customerId: customer.id, bookingId: booking.id },
          data: { customerId: existingMemberWithCnic.id },
        });

        await tx.bookingRequest.updateMany({
          where: { matchedCustomerId: customer.id },
          data: { matchedCustomerId: existingMemberWithCnic.id },
        });

        // e. Move the Booking and plot currentOwnerId to existing member
        await tx.booking.update({
          where: { id: booking.id },
          data: { customerId: existingMemberWithCnic.id },
        });

        await tx.plot.update({
          where: { id: plot.id },
          data: { currentOwnerId: existingMemberWithCnic.id },
        });
        plot.currentOwnerId = existingMemberWithCnic.id;

        // f. Copy over missing details
        const copyData: any = {};
        if (!existingMemberWithCnic.fatherOrHusbandName && dto.fatherOrHusbandName) {
          copyData.fatherOrHusbandName = dto.fatherOrHusbandName.trim();
        }
        if (!existingMemberWithCnic.phone && dto.phone) {
          copyData.phone = dto.phone.trim();
        }
        if (!existingMemberWithCnic.email && dto.email) {
          copyData.email = dto.email.trim();
        }
        if (!existingMemberWithCnic.city && (dto.city || customer.city)) {
          copyData.city = (dto.city || customer.city).trim();
        }
        if (!existingMemberWithCnic.mailingAddress && (dto.mailingAddress || customer.mailingAddress)) {
          copyData.mailingAddress = (dto.mailingAddress || customer.mailingAddress).trim();
        }
        if (!existingMemberWithCnic.nokName && dto.nokName) {
          copyData.nokName = dto.nokName.trim();
        }
        if (!existingMemberWithCnic.nokCnic && dto.nokCnic) {
          copyData.nokCnic = dto.nokCnic.replace(/\D/g, '');
        }
        if (!existingMemberWithCnic.cnic || existingMemberWithCnic.cnic.includes('-')) {
          copyData.cnic = cleanCnic;
        }

        if (Object.keys(copyData).length > 0) {
          effectiveCustomer = await tx.customer.update({
            where: { id: existingMemberWithCnic.id },
            data: copyData,
          });
        } else {
          effectiveCustomer = existingMemberWithCnic;
        }

        // g. Delete the now-empty minimal customer
        await tx.customer.delete({
          where: { id: customer.id },
        });

        // h. Write AuditEntry with both customer IDs
        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'CUSTOMER_MERGED',
            entityType: 'customer',
            entityId: existingMemberWithCnic.id,
            details: `Merged minimal customer ${customer.id} (${customer.fullName}) into existing member ${existingMemberWithCnic.id} (${existingMemberWithCnic.membershipNo || existingMemberWithCnic.fullName}) during full registration for Plot ${plot.plotNumber}`,
            newValue: {
              sourceCustomerId: customer.id,
              sourceCustomerName: customer.fullName,
              targetCustomerId: existingMemberWithCnic.id,
              targetCustomerName: existingMemberWithCnic.fullName,
              targetMembershipNo: existingMemberWithCnic.membershipNo,
              plotId: plot.id,
              plotNumber: plot.plotNumber,
              bookingId: booking.id,
            },
          },
        });
      } else {
        const customerUpdateData: any = {
          membershipNo: targetMembershipNo,
          fatherOrHusbandName: dto.fatherOrHusbandName.trim(),
          phone: dto.phone.trim(),
          email: dto.email?.trim() || customer.email || null,
          mailingAddress: dto.mailingAddress.trim(),
          nokName: dto.nokName.trim(),
          nokCnic: dto.nokCnic.replace(/\D/g, ''),
          registrationStatus: 'complete',
          credentialsPending: false,
          passwordHash,
          cnic: cleanCnic || undefined,
        };
        if (dto.city) {
          customerUpdateData.city = dto.city.trim();
        }

        effectiveCustomer = await tx.customer.update({
          where: { id: customer.id },
          data: customerUpdateData,
        });
      }

      // Check if booking already has any monthly, bi-annual, or possession rows:
      const existingInstallmentRows = await tx.paymentRecord.findMany({
        where: {
          bookingId: booking.id,
          feeType: { in: [FeeType.plot_installment, FeeType.plot_biannual, FeeType.plot_possession] },
        },
        select: { id: true, feeType: true },
      });

      // 2. Update Booking
      const updatedBooking = await tx.booking.update({
        where: { id: booking.id },
        data: {
          registrationStatus: 'complete',
          status: 'completed',
          confirmationDate: now,
          paymentType: pType,
          installmentPlan: (existingInstallmentRows.length > 0 && !priceTypedOnThisSave && !isPriceChanged) ? (booking.installmentPlan || installmentPlanData) : installmentPlanData,
          paperInstallmentRef: dto.paperInstallmentRef?.trim() || null,
        },
      });

      // ZERO statutory fees (admission fee and share fee removed)
      const paymentRecords: any[] = [];

      // 4. Plot Price Payment Records & Status
      if (pType === PaymentType.one_time) {
        // Full payment: remove any existing unpaid plot rows to avoid duplicates
        await tx.paymentRecord.deleteMany({
          where: {
            bookingId: booking.id,
            feeType: { in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession] },
            paidAmount: 0,
            status: { not: PaymentStatus.paid },
          },
        });

        const existingPaidOneTime = await tx.paymentRecord.findFirst({
          where: {
            bookingId: booking.id,
            feeType: FeeType.plot_one_time,
            status: PaymentStatus.paid,
          },
          select: {
            id: true,
            bookingId: true,
            feeType: true,
            dueDate: true,
            amount: true,
            paidAmount: true,
            status: true,
          },
        });

        let fullPay = existingPaidOneTime;
        if (!fullPay) {
          fullPay = await tx.paymentRecord.create({
            data: {
              id: `pay-one-${booking.id}-${Date.now()}`,
              bookingId: booking.id,
              feeType: FeeType.plot_one_time,
              dueDate: now,
              amount: effectivePrice,
              paidAmount: effectivePrice,
              status: PaymentStatus.paid,
            },
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
            },
          });
        }
        paymentRecords.push(fullPay);

        // Allot the plot
        if (plot.status !== PlotStatus.allotted) {
          await updatePlotStatus(tx, {
            plotId: plot.id,
            fromStatus: plot.status,
            toStatus: PlotStatus.allotted,
            changedBy: session.adminId || session.username || 'system',
            source: 'allot',
            plotData: {
              currentOwnerId: effectiveCustomer.id,
              lockedBy: null,
              lockedByName: null,
              lockedAt: null,
              lockReason: null,
            },
          });
          plot.status = PlotStatus.allotted;
          plot.currentOwnerId = effectiveCustomer.id;
          plot.lockedBy = null;
          plot.lockedByName = null;
          plot.lockedAt = null;
          plot.lockReason = null;
        }
      } else {
        // Installment:
        if (priceTypedOnThisSave || isPriceChanged) {
          // If price typed on save, delete only unpaid plot bills (paid bills stay as they are)
          await tx.paymentRecord.deleteMany({
            where: {
              bookingId: booking.id,
              feeType: { in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession] },
              paidAmount: 0,
              status: { not: PaymentStatus.paid },
            },
          });

          const existingPaidDown = await tx.paymentRecord.findFirst({
            where: { bookingId: booking.id, feeType: FeeType.plot_downpayment, status: PaymentStatus.paid },
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
              installmentNumber: true,
            },
          });

          const billsToCreate: any[] = [];
          for (let i = 0; i < schedule.length; i++) {
            const item = schedule[i];
            if (item.feeType === FeeType.plot_downpayment && existingPaidDown) {
              paymentRecords.push(existingPaidDown);
              continue;
            }
            billsToCreate.push({
              id: `pay-${item.feeType}-${booking.id}-${item.installmentNumber ?? i}-${Date.now()}-${i}`,
              bookingId: booking.id,
              feeType: item.feeType,
              installmentNumber: item.installmentNumber,
              dueDate: item.dueDate,
              amount: item.amount,
              paidAmount: item.paidAmount,
              status: item.status,
            });
          }
          if (billsToCreate.length > 0) {
            await tx.paymentRecord.createMany({ data: billsToCreate });
            paymentRecords.push(...billsToCreate);
          }
        } else if (existingInstallmentRows.length === 0) {
          await tx.paymentRecord.deleteMany({
            where: {
              bookingId: booking.id,
              feeType: { in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession] },
              status: { not: PaymentStatus.paid },
            },
          });

          // Check if downpayment already exists and is paid
          const existingDown = await tx.paymentRecord.findFirst({
            where: { bookingId: booking.id, feeType: FeeType.plot_downpayment, status: PaymentStatus.paid },
            select: {
              id: true,
              bookingId: true,
              feeType: true,
              dueDate: true,
              amount: true,
              paidAmount: true,
              status: true,
              installmentNumber: true,
            },
          });

          const billsToCreate: any[] = [];
          for (let i = 0; i < schedule.length; i++) {
            const item = schedule[i];
            if (item.feeType === FeeType.plot_downpayment && existingDown) {
              paymentRecords.push(existingDown);
              continue;
            }
            billsToCreate.push({
              id: `pay-${item.feeType}-${booking.id}-${item.installmentNumber ?? i}-${Date.now()}-${i}`,
              bookingId: booking.id,
              feeType: item.feeType,
              installmentNumber: item.installmentNumber,
              dueDate: item.dueDate,
              amount: item.amount,
              paidAmount: item.paidAmount,
              status: item.status,
            });
          }
          if (billsToCreate.length > 0) {
            await tx.paymentRecord.createMany({ data: billsToCreate });
            paymentRecords.push(...billsToCreate);
          }
        } else {
          paymentRecords.push(...existingInstallmentRows);
        }

        // Leave plot booked. Only allots later if fully paid via existing rule.
        await maybeAllotIfFullyPaid(tx, booking.id, session.adminId || session.username || 'system');
      }

      // 5. Supersede active and confirmed reservations on this plot
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: ['active', 'confirmed'] },
        },
        data: {
          status: 'superseded',
          supersededAt: now,
          supersededByBookingId: booking.id,
          resolutionNote: `Superseded by booking ${booking.id}`,
        },
      });

      // 6. Society Documents
      const agreementDoc = await tx.societyDocument.upsert({
        where: { id: `doc-${booking.id}-agr` },
        create: {
          id: `doc-${booking.id}-agr`,
          customerId: effectiveCustomer.id,
          bookingId: booking.id,
          type: GeneratedDocType.booking_agreement,
          fileName: `Allotment_Agreement_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${booking.id}.pdf`,
          fileSizeKb: 1420,
        },
        update: {
          customerId: effectiveCustomer.id,
          fileName: `Allotment_Agreement_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${booking.id}.pdf`,
        },
      });

      const scheduleDoc = await tx.societyDocument.upsert({
        where: { id: `doc-${booking.id}-sch` },
        create: {
          id: `doc-${booking.id}-sch`,
          customerId: effectiveCustomer.id,
          bookingId: booking.id,
          type: GeneratedDocType.installment_schedule,
          fileName: `Installment_Schedule_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${booking.id}.pdf`,
          fileSizeKb: 1420,
        },
        update: {
          customerId: effectiveCustomer.id,
          fileName: `Installment_Schedule_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${booking.id}.pdf`,
        },
      });

      // 7. Optional Physical Documents (Only when non-empty and not placeholder; preserves existing photo when omitted)
      await this.upsertCanonicalApplicantPhoto(
        tx,
        effectiveCustomer.id,
        booking.id,
        dto.applicantPhotoUrl,
        session,
      );
      // Note: cnicCopyUrl CustomerDocument creation deprecated to enforce Applicant-Photo only compliance

      // 8. Record unified PLOT_BOOKED audit event
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_BOOKED',
          entityType: 'booking',
          entityId: booking.id,
          details: `Booking for Plot ${plot.plotNumber} registered with sale price PKR ${effectivePrice.toLocaleString()} for Member ${effectiveCustomer.fullName} (${effectiveCustomer.membershipNo})`,
          newValue: {
            plotId: plot.id,
            customerId: effectiveCustomer.id,
            bookingId: booking.id,
            paymentType: updatedBooking.paymentType,
            salePrice: effectivePrice,
            plotNumber: plot.plotNumber,
            customerName: effectiveCustomer.fullName,
            membershipNo: effectiveCustomer.membershipNo,
          },
        },
      });

      // Generate official down payment receipt if downpayment was scheduled & paid
      let downPaymentReceipt: any = null;
      const downPaymentRecord = paymentRecords.find((b: any) => b.feeType === FeeType.plot_downpayment);
      if (downPaymentRecord && Number(downPaymentRecord.paidAmount) > 0) {
        downPaymentReceipt = await this.createDownPaymentReceipt(tx, {
          bookingId: booking.id,
          customerId: effectiveCustomer.id,
          customer: effectiveCustomer,
          plot,
          downPaymentRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          paperInstallmentRef: dto.paperInstallmentRef,
          session,
          now,
        });
      }

      // Generate official Full Settlement receipt if plot was paid in full
      let fullSettlementReceipt: any = null;
      const oneTimeRecord = paymentRecords.find((b: any) => b.feeType === FeeType.plot_one_time);
      if (oneTimeRecord && Number(oneTimeRecord.paidAmount) > 0) {
        fullSettlementReceipt = await this.createFullSettlementReceipt(tx, {
          bookingId: booking.id,
          customerId: effectiveCustomer.id,
          customer: effectiveCustomer,
          plot,
          oneTimeRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          session,
          now,
        });
      }

      return { customer: effectiveCustomer, booking: updatedBooking, paymentRecords, documents: [agreementDoc, scheduleDoc], downPaymentReceipt, fullSettlementReceipt };
    });

    await this.realtime.broadcast('customers', 'CUSTOMER_UPDATED', {
      customerId: result.customer.id,
      membershipNo: targetMembershipNo,
    });
    await this.realtime.broadcast(`block:${plot.blockId}`, 'BOOKING_CREATED', {
      bookingId: booking.id,
      customerId: result.customer.id,
    });

    return {
      ok: true,
      customer: result.customer,
      booking: result.booking,
      plot: { ...plot, price: effectivePrice },
      receipt: result.fullSettlementReceipt || result.downPaymentReceipt,
      credentials: {
        username: targetMembershipNo,
        password: initialPassword,
      },
      message: `Member registration completed successfully for ${result.customer.fullName} (${targetMembershipNo}).`,
    };
  }

  /**
   * 3. POST /customers (Path A)
   * Create new Customer account and attach first Plot Booking.
   */
  async createCustomerWithBooking(dto: CreateCustomerWithBookingDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasCustomerBox = isSuper || Boolean(
      session.permissions?.can_create_customer ||
      (session.permissions?.can_book && session.permissions?.can_view_customers)
    );
    if (!hasCustomerBox) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to register new customers.',
      });
    }

    const plot = await this.getPlotWithScopeCheck(dto.plotId, session, dto.reservationId);

    const cleanCnic = dto.cnic.replace(/\D/g, '');
    if (cleanCnic.length !== 13) {
      throw new BadRequestException({
        error: 'INVALID_CNIC',
        message: 'Customer CNIC must be exactly 13 digits.',
      });
    }
    if (dto.nokCnic) {
      const cleanNok = dto.nokCnic.replace(/\D/g, '');
      if (cleanNok.length !== 13) {
        throw new BadRequestException({
          error: 'INVALID_CNIC',
          message: 'Nominee CNIC must be exactly 13 digits.',
        });
      }
    }

    const phoneDigits = dto.phone.replace(/\D/g, '');
    if (phoneDigits.length > 11) {
      throw new BadRequestException({
        error: 'INVALID_PHONE',
        message: 'Phone number cannot be greater than 11 digits.',
      });
    }

    // Re-use existing customer if customerId provided OR CNIC already belongs to an existing customer
    let existingCustomer: any = null;
    if (dto.customerId) {
      existingCustomer = await this.prisma.withScopedSession(session, async (tx) => {
        return tx.customer.findUnique({
          where: { id: dto.customerId },
          include: { bookings: true },
        });
      });
      if (!existingCustomer) {
        throw new NotFoundException({
          error: 'CUSTOMER_NOT_FOUND',
          message: 'Customer not found.',
        });
      }
    } else if (cleanCnic) {
      const formattedCnic = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
      existingCustomer = await this.prisma.withScopedSession(session, async (tx) => {
        return tx.customer.findFirst({
          where: {
            OR: [{ cnic: cleanCnic }, { cnic: formattedCnic }],
          },
          include: { bookings: true },
        });
      });
    }

    if (existingCustomer) {
      if (existingCustomer.registrationStatus === 'minimal') {
        throw new BadRequestException({
          error: 'MEMBER_REGISTRATION_MINIMAL',
          message: 'Selected member has a pending minimal registration. Complete registration on their existing file first before adding another plot.',
        });
      }

      return this.addBookingToCustomer(existingCustomer.id, {
        plotId: dto.plotId,
        paymentType: dto.paymentType,
        paperInstallmentRef: dto.paperInstallmentRef,
        installmentPlan: dto.installmentPlan,
        plotPrice: dto.plotPrice,
        applicantPhotoUrl: dto.applicantPhotoUrl,
        nokName: dto.nokName,
        nokCnic: dto.nokCnic,
        fatherOrHusbandName: dto.fatherOrHusbandName,
        mailingAddress: dto.mailingAddress,
        phone: dto.phone,
        email: dto.email,
      }, session);
    }

    // Membership uniqueness check
    const targetMembershipNo = dto.membershipNo.trim();
    const dupMem = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findFirst({
        where: { membershipNo: { equals: targetMembershipNo, mode: 'insensitive' } },
      });
    });
    if (dupMem) {
      throw new BadRequestException({
        error: 'MEMBERSHIP_EXISTS',
        message: `Membership Number "${targetMembershipNo}" is already assigned to ${dupMem.fullName}.`,
      });
    }

    let effectivePrice = Number(plot.price);
    const canSetPrice =
      session.role === 'super_admin' ||
      (((Boolean(session.permissions?.can_book) && Boolean(session.permissions?.can_reserve) && Boolean(session.permissions?.can_view_master_plan)) ||
        (Boolean(session.permissions?.can_create_customer) && Boolean(session.permissions?.can_view_customers))) &&
        Array.isArray(session.assignedBlocks) &&
        session.assignedBlocks.includes(plot.blockId));

    const candidatePrice = (dto.plotPrice !== undefined && dto.plotPrice !== null)
      ? Number(dto.plotPrice)
      : (dto.installmentPlan?.totalPayment !== undefined && dto.installmentPlan?.totalPayment !== null)
        ? Number(dto.installmentPlan.totalPayment)
        : undefined;

    if (candidatePrice !== undefined) {
      const parsedPrice = Number(candidatePrice);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Total Payment (Plot Price) must be a valid positive amount greater than zero.',
        });
      }
      if (!canSetPrice) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'You do not have permission to set plot price in this block.',
        });
      }
      effectivePrice = parsedPrice;
    }

    if (effectivePrice <= 0 || effectivePrice % 10 !== 0 || !Number.isInteger(effectivePrice)) {
      throw new BadRequestException({
        error: 'INVALID_PLOT_PRICE',
        message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
      });
    }

    const now = new Date();
    const customerId = `cust-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const bookingId = `book-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    if (!dto.portalPassword || dto.portalPassword.trim().length === 0) {
      throw new BadRequestException({
        error: 'PASSWORD_REQUIRED',
        message: 'Portal password is required for member account creation.',
      });
    }
    const initialPassword = dto.portalPassword.trim();
    const passwordHash = await bcrypt.hash(initialPassword, 10);

    const pType = dto.paymentType === 'one_time' ? PaymentType.one_time : PaymentType.installment;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 0. Save that number onto the plot in the same save, before the schedule is built
      if (effectivePrice !== Number(plot.price)) {
        const existingPlotBills = await tx.paymentRecord.findMany({
          where: {
            booking: { plotId: plot.id },
          },
          select: {
            id: true,
            paidAmount: true,
            status: true,
          },
        });
        const hasPaidBill = existingPlotBills.some((b) => Number(b.paidAmount) > 0 || b.status === PaymentStatus.paid);
        if (hasPaidBill) {
          throw new BadRequestException({
            error: 'PRICE_CHANGE_FORBIDDEN',
            message: 'Cannot change plot price because payments have already been recorded against this plot.',
          });
        }

        await tx.plot.update({
          where: { id: plot.id },
          data: { price: effectivePrice },
        });
        plot.price = effectivePrice as any;
      }

      const {
        installmentPlanData,
        schedule,
      } = this.computeInstallmentPlan(effectivePrice, dto.installmentPlan, pType, now, session);

      // 1. Create Customer
      const customer = await tx.customer.create({
        data: {
          id: customerId,
          membershipNo: targetMembershipNo,
          fullName: dto.fullName.trim(),
          fatherOrHusbandName: dto.fatherOrHusbandName.trim(),
          cnic: cleanCnic,
          phone: dto.phone.trim(),
          email: dto.email?.trim() || null,
          mailingAddress: dto.mailingAddress.trim(),
          nokName: dto.nokName.trim(),
          nokCnic: dto.nokCnic ? dto.nokCnic.replace(/\D/g, '') : null,
          registrationStatus: 'complete',
          credentialsPending: false,
          passwordHash,
          accountStatus: 'active',
        },
      });

      // 2. Create Booking
      const booking = await tx.booking.create({
        data: {
          id: bookingId,
          customerId: customer.id,
          plotId: plot.id,
          paymentType: pType,
          status: 'completed',
          registrationStatus: 'complete',
          bookingDate: now,
          confirmationDate: now,
          createdByAdminId: session.adminId || session.username,
          installmentPlan: installmentPlanData,
          paperInstallmentRef: dto.paperInstallmentRef?.trim() || null,
        },
      });

      // 3. Update Plot
      const targetPlotStatus = pType === PaymentType.one_time ? PlotStatus.allotted : PlotStatus.booked;

      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: plot.status,
        toStatus: targetPlotStatus,
        changedBy: session.adminId || session.username,
        source: pType === PaymentType.one_time ? 'allot' : 'book',
        plotData: {
          currentOwnerId: customer.id,
          lockedBy: null,
          lockedAt: null,
        },
      });

      const updatedPlot = {
        ...plot,
        price: effectivePrice,
        status: targetPlotStatus,
        currentOwnerId: customer.id,
        lockedBy: null,
        lockedAt: null,
      };

      // 4. Supersede active reservations
      await tx.reservation.updateMany({
        where: { plotId: plot.id, status: 'active' },
        data: { status: 'superseded', supersededAt: now, supersededByBookingId: bookingId },
      });

      // Statutory fees are completely removed
      const paymentRecords: any[] = [];

      // 6. Plot Price Payments
      if (pType === PaymentType.one_time) {
        const fullPay = await tx.paymentRecord.create({
          data: {
            id: `pay-one-${bookingId}`,
            bookingId,
            feeType: FeeType.plot_one_time,
            dueDate: now,
            amount: effectivePrice,
            paidAmount: effectivePrice,
            status: PaymentStatus.paid,
          },
        });
        paymentRecords.push(fullPay);
      } else {
        const billsToCreate = schedule.map((item, i) => ({
          id: `pay-${item.feeType}-${bookingId}-${item.installmentNumber ?? i}`,
          bookingId,
          feeType: item.feeType,
          installmentNumber: item.installmentNumber,
          dueDate: item.dueDate,
          amount: item.amount,
          paidAmount: item.paidAmount,
          status: item.status,
        }));
        await tx.paymentRecord.createMany({ data: billsToCreate });
        paymentRecords.push(...billsToCreate);
      }

      // Generate official down payment receipt if downpayment was scheduled & paid
      let downPaymentReceipt: any = null;
      const downPaymentRecord = paymentRecords.find((b) => b.feeType === FeeType.plot_downpayment);
      if (downPaymentRecord && Number(downPaymentRecord.paidAmount) > 0) {
        downPaymentReceipt = await this.createDownPaymentReceipt(tx, {
          bookingId,
          customerId: customer.id,
          customer,
          plot,
          downPaymentRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          paperInstallmentRef: dto.paperInstallmentRef,
          session,
          now,
        });
      }

      // Generate official Full Settlement receipt if plot was paid in full
      let fullSettlementReceipt: any = null;
      const oneTimeRecord = paymentRecords.find((b) => b.feeType === FeeType.plot_one_time);
      if (oneTimeRecord && Number(oneTimeRecord.paidAmount) > 0) {
        fullSettlementReceipt = await this.createFullSettlementReceipt(tx, {
          bookingId,
          customerId: customer.id,
          customer,
          plot,
          oneTimeRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          session,
          now,
        });
      }

      await maybeAllotIfFullyPaid(tx, bookingId, session.adminId || session.username || 'system');

      // 7. Society Documents
      const confDoc = await tx.societyDocument.create({
        data: {
          id: `doc-${bookingId}-conf`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.booking_confirmation,
          fileName: `Booking_Confirmation_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-confirmation-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      });

      const agrDoc = await tx.societyDocument.create({
        data: {
          id: `doc-${bookingId}-agr`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.booking_agreement,
          fileName: `Booking_Agreement_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      });

      const rcptDoc = await tx.societyDocument.create({
        data: {
          id: `doc-${bookingId}-rcpt`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.payment_receipt,
          fileName: `Payment_Receipt_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/payment-receipt-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      });

      const schDoc = await tx.societyDocument.create({
        data: {
          id: `doc-${bookingId}-sch`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.installment_schedule,
          fileName: `Installment_Schedule_${targetMembershipNo}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      });

      // Optional Applicant Photo Document (preserves existing photo when omitted; rejects raw data:/blob: URIs)
      await this.upsertCanonicalApplicantPhoto(
        tx,
        customer.id,
        bookingId,
        dto.applicantPhotoUrl,
        session,
      );

      // 8. Write one PLOT_BOOKED audit in that same save with plotId, customerId, bookingId, paymentType, and salePrice set to the saved price
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_BOOKED',
          entityType: 'booking',
          entityId: bookingId,
          details: `Booking for Plot ${plot.plotNumber} created with sale price PKR ${effectivePrice.toLocaleString()} for Member ${customer.fullName} (${customer.membershipNo})`,
          newValue: {
            plotId: plot.id,
            customerId: customer.id,
            bookingId: bookingId,
            paymentType: pType,
            salePrice: effectivePrice,
            plotNumber: plot.plotNumber,
            customerName: customer.fullName,
            membershipNo: customer.membershipNo,
          },
        },
      });

      // Supersede active and confirmed reservations on that plot
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: [ReservationStatus.active, ReservationStatus.confirmed] },
        },
        data: {
          status: ReservationStatus.superseded,
          supersededAt: now,
          supersededByBookingId: bookingId,
          resolutionNote: `Superseded by booking ${bookingId}`,
        },
      });

      return {
        customer,
        booking,
        plot: updatedPlot,
        documents: [confDoc, agrDoc, rcptDoc, schDoc],
        payments: paymentRecords,
        downPaymentReceipt,
        fullSettlementReceipt,
      };
    });

    await this.realtime.broadcast('customers', 'CUSTOMER_CREATED', { customerId });
    await this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId,
      bookedBy: session.adminId,
    });
    await this.realtime.broadcast('plots', 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId,
      bookedBy: session.adminId,
    });

    return {
      ok: true,
      customer: result.customer,
      booking: result.booking,
      plot: result.plot,
      receipt: result.fullSettlementReceipt || result.downPaymentReceipt,
      credentials: {
        username: targetMembershipNo,
        password: initialPassword,
      },
    };
  }

  /**
   * 4. POST /customers/:id/bookings (Path B)
   * Add additional Plot Booking to an existing customer account.
   */
  async addBookingToCustomer(customerId: string, dto: AddBookingDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasCustomerBox = isSuper || Boolean(
      session.permissions?.can_create_customer &&
      session.permissions?.can_view_customers
    );
    if (!hasCustomerBox) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to attach bookings to customer accounts.',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({ where: { id: customerId } });
    });

    if (!customer) {
      throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Customer record not found.' });
    }

    if (customer.registrationStatus === 'minimal') {
      throw new BadRequestException({
        error: 'MEMBER_REGISTRATION_MINIMAL',
        message: 'Cannot attach new bookings: Customer has a pending minimal registration. Complete registration first.',
      });
    }

    if (customer.accountStatus === 'suspended') {
      throw new BadRequestException({
        error: 'CUSTOMER_SUSPENDED',
        message: 'Cannot attach new bookings: Customer account is currently suspended.',
      });
    }

    const plot = await this.getPlotWithScopeCheck(dto.plotId, session, dto.reservationId);

    let effectivePrice = Number(plot.price);
    const canSetPrice =
      session.role === 'super_admin' ||
      (((Boolean(session.permissions?.can_book) && Boolean(session.permissions?.can_reserve) && Boolean(session.permissions?.can_view_master_plan)) ||
        (Boolean(session.permissions?.can_create_customer) && Boolean(session.permissions?.can_view_customers))) &&
        Array.isArray(session.assignedBlocks) &&
        session.assignedBlocks.includes(plot.blockId));

    const candidatePrice = (dto.plotPrice !== undefined && dto.plotPrice !== null)
      ? Number(dto.plotPrice)
      : (dto.installmentPlan?.totalPayment !== undefined && dto.installmentPlan?.totalPayment !== null)
        ? Number(dto.installmentPlan.totalPayment)
        : undefined;

    if (candidatePrice !== undefined) {
      const parsedPrice = Number(candidatePrice);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Total Payment (Plot Price) must be a valid positive amount greater than zero.',
        });
      }
      if (!canSetPrice) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'You do not have permission to set plot price in this block.',
        });
      }
      effectivePrice = parsedPrice;
    }

    if (effectivePrice <= 0 || effectivePrice % 10 !== 0 || !Number.isInteger(effectivePrice)) {
      throw new BadRequestException({
        error: 'INVALID_PLOT_PRICE',
        message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
      });
    }

    let cleanNok: string | undefined = undefined;
    if (dto.nokCnic) {
      cleanNok = dto.nokCnic.replace(/\D/g, '');
      if (cleanNok.length !== 13) {
        throw new BadRequestException({
          error: 'INVALID_CNIC',
          message: 'Nominee CNIC must be exactly 13 digits.',
        });
      }
    }

    const now = new Date();
    const bookingId = `book-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const pType = dto.paymentType === 'one_time' ? PaymentType.one_time : PaymentType.installment;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // Update customer profile details if provided
      const customerUpdateData: any = {};
      if (dto.fatherOrHusbandName?.trim()) {
        customerUpdateData.fatherOrHusbandName = dto.fatherOrHusbandName.trim();
      }
      if (dto.mailingAddress?.trim()) {
        customerUpdateData.mailingAddress = dto.mailingAddress.trim();
      }
      if (dto.city?.trim()) {
        customerUpdateData.city = dto.city.trim();
      }
      if (dto.phone?.trim()) {
        customerUpdateData.phone = dto.phone.trim();
      }
      if (dto.email?.trim()) {
        customerUpdateData.email = dto.email.trim();
      }
      if (dto.nokName?.trim()) {
        customerUpdateData.nokName = dto.nokName.trim();
      }
      if (cleanNok) {
        customerUpdateData.nokCnic = cleanNok;
      }
      if (Object.keys(customerUpdateData).length > 0) {
        await tx.customer.update({
          where: { id: customer.id },
          data: customerUpdateData,
        });
      }

      // 0. Save that number onto the plot in the same save, before the schedule is built
      if (effectivePrice !== Number(plot.price)) {
        const existingPlotBills = await tx.paymentRecord.findMany({
          where: {
            booking: { plotId: plot.id },
          },
          select: {
            id: true,
            paidAmount: true,
            status: true,
          },
        });
        const hasPaidBill = existingPlotBills.some((b) => Number(b.paidAmount) > 0 || b.status === PaymentStatus.paid);
        if (hasPaidBill) {
          throw new BadRequestException({
            error: 'PRICE_CHANGE_FORBIDDEN',
            message: 'Cannot change plot price because payments have already been recorded against this plot.',
          });
        }

        await tx.plot.update({
          where: { id: plot.id },
          data: { price: effectivePrice },
        });
        plot.price = effectivePrice as any;
      }

      const {
        installmentPlanData,
        schedule,
      } = this.computeInstallmentPlan(effectivePrice, dto.installmentPlan, pType, now, session);

      // 1. Create Booking
      const booking = await tx.booking.create({
        data: {
          id: bookingId,
          customerId: customer.id,
          plotId: plot.id,
          paymentType: pType,
          status: 'completed',
          registrationStatus: 'complete',
          bookingDate: now,
          confirmationDate: now,
          createdByAdminId: session.adminId || session.username,
          installmentPlan: installmentPlanData,
          paperInstallmentRef: dto.paperInstallmentRef?.trim() || null,
        },
      });

      // 2. Update Plot
      const targetPlotStatus = pType === PaymentType.one_time ? PlotStatus.allotted : PlotStatus.booked;

      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: plot.status,
        toStatus: targetPlotStatus,
        changedBy: session.adminId || session.username,
        source: pType === PaymentType.one_time ? 'allot' : 'book',
        plotData: {
          currentOwnerId: customer.id,
          lockedBy: null,
          lockedAt: null,
        },
      });

      const updatedPlot = {
        ...plot,
        price: effectivePrice,
        status: targetPlotStatus,
        currentOwnerId: customer.id,
        lockedBy: null,
        lockedAt: null,
      };

      // 3. Supersede active and confirmed reservations
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: ['active', 'confirmed'] },
        },
        data: {
          status: 'superseded',
          supersededAt: now,
          supersededByBookingId: bookingId,
          resolutionNote: `Superseded by booking ${bookingId}`,
        },
      });

      // Statutory fees are completely removed
      const paymentRecords: any[] = [];

      // 5. Plot Price Payments
      if (pType === PaymentType.one_time) {
        const fullPay = await tx.paymentRecord.create({
          data: {
            id: `pay-one-${bookingId}`,
            bookingId,
            feeType: FeeType.plot_one_time,
            dueDate: now,
            amount: effectivePrice,
            paidAmount: effectivePrice,
            status: PaymentStatus.paid,
          },
        });
        paymentRecords.push(fullPay);
      } else {
        const billsToCreate = schedule.map((item, i) => ({
          id: `pay-${item.feeType}-${bookingId}-${item.installmentNumber ?? i}`,
          bookingId,
          feeType: item.feeType,
          installmentNumber: item.installmentNumber,
          dueDate: item.dueDate,
          amount: item.amount,
          paidAmount: item.paidAmount,
          status: item.status,
        }));
        await tx.paymentRecord.createMany({ data: billsToCreate });
        paymentRecords.push(...billsToCreate);
      }

      // Generate official down payment receipt if downpayment was scheduled & paid
      let downPaymentReceipt: any = null;
      const downPaymentRecord = paymentRecords.find((b) => b.feeType === FeeType.plot_downpayment);
      if (downPaymentRecord && Number(downPaymentRecord.paidAmount) > 0) {
        downPaymentReceipt = await this.createDownPaymentReceipt(tx, {
          bookingId,
          customerId: customer.id,
          customer,
          plot,
          downPaymentRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          paperInstallmentRef: dto.paperInstallmentRef,
          session,
          now,
        });
      }

      // Generate official Full Settlement receipt if plot was paid in full
      let fullSettlementReceipt: any = null;
      const oneTimeRecord = paymentRecords.find((b) => b.feeType === FeeType.plot_one_time);
      if (oneTimeRecord && Number(oneTimeRecord.paidAmount) > 0) {
        fullSettlementReceipt = await this.createFullSettlementReceipt(tx, {
          bookingId,
          customerId: customer.id,
          customer,
          plot,
          oneTimeRecord,
          paymentReference: dto.paperInstallmentRef?.trim() || null,
          session,
          now,
        });
      }

      await maybeAllotIfFullyPaid(tx, bookingId, session.adminId || session.username || 'system');

      // 6. Society Documents
      const docsToCreate = [
        {
          id: `doc-${bookingId}-agr`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.booking_agreement,
          fileName: `Allotment_Agreement_${customer.membershipNo || 'Customer'}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
        {
          id: `doc-${bookingId}-sch`,
          customerId: customer.id,
          bookingId,
          type: GeneratedDocType.installment_schedule,
          fileName: `Installment_Schedule_${customer.membershipNo || 'Customer'}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      ];
      await tx.societyDocument.createMany({ data: docsToCreate });

      await this.upsertCanonicalApplicantPhoto(
        tx,
        customer.id,
        bookingId,
        dto.applicantPhotoUrl,
        session,
      );

      // 7. Audit Entry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_BOOKED',
          entityType: 'booking',
          entityId: bookingId,
          details: `Admin ${session.fullName || session.username} attached Booking for Plot ${plot.plotNumber} to Member ${customer.fullName} (${customer.membershipNo}) with sale price PKR ${effectivePrice.toLocaleString()}`,
          newValue: {
            plotId: plot.id,
            customerId: customer.id,
            bookingId: bookingId,
            paymentType: pType,
            salePrice: effectivePrice,
            plotNumber: plot.plotNumber,
            customerName: customer.fullName,
            membershipNo: customer.membershipNo,
          },
        },
      });

      // Supersede active and confirmed reservations on that plot
      await tx.reservation.updateMany({
        where: {
          plotId: plot.id,
          status: { in: [ReservationStatus.active, ReservationStatus.confirmed] },
        },
        data: {
          status: ReservationStatus.superseded,
          supersededAt: now,
          supersededByBookingId: bookingId,
          resolutionNote: `Superseded by booking ${bookingId}`,
        },
      });

      return { booking, plot: updatedPlot, documents: docsToCreate, payments: paymentRecords, downPaymentReceipt, fullSettlementReceipt };
    });

    await this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId: customer.id,
      bookedBy: session.adminId,
    });
    await this.realtime.broadcast('plots', 'PLOT_BOOKED', {
      plotId: plot.id,
      bookingId,
      customerId: customer.id,
      bookedBy: session.adminId,
    });
    await this.realtime.broadcast('customers', 'CUSTOMER_UPDATED', { customerId: customer.id });

    return {
      ok: true,
      booking: result.booking,
      plot: result.plot,
      receipt: result.fullSettlementReceipt || result.downPaymentReceipt,
    };
  }

  /**
   * 5. POST /customers/:id/strikes
   * Assign an administrative strike to a customer.
   */
  async assignStrike(id: string, dto: AssignStrikeDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const canAct = Boolean(
      session.permissions?.can_verify_receipts ||
      session.permissions?.can_view_customers,
    );

    if (!isSuper && !canAct) {
      throw new ForbiddenException({
        reason: 'PERMISSION_DENIED',
        error: 'FORBIDDEN',
        message: 'You do not have permission to assign strikes to customer accounts.',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
        include: { bookings: { select: { plot: { select: { blockId: true } } } } },
      });
    });

    if (!customer) {
      throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Customer record not found.' });
    }

    if (!isSuper) {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      const inAssignedBlock = (customer.bookings || []).some(
        (b: any) => b.plot?.blockId && assigned.includes(b.plot.blockId),
      );
      if (!inAssignedBlock) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'Customer does not belong to your assigned blocks.',
        });
      }
    }

    const reasonTrimmed = dto.reason.trim();
    if (!reasonTrimmed) {
      throw new BadRequestException({ error: 'REASON_REQUIRED', message: 'A reason must be provided to assign a strike.' });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // Pessimistic customer-row lock to prevent concurrent race conditions
      await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customer.id} FOR UPDATE;`;

      const strikeId = `strike-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const strike = await tx.customerStrike.create({
        data: {
          id: strikeId,
          customerId: customer.id,
          reason: reasonTrimmed,
          receiptId: dto.receiptId || null,
          assignedBy: session.fullName || session.username,
          status: 'active',
        },
      });

      const activeStrikeCount = await tx.customerStrike.count({
        where: { customerId: customer.id, status: 'active' },
      });

      const updatedCustomer = await tx.customer.update({
        where: { id: customer.id },
        data: { strikeCount: activeStrikeCount },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'STRIKE_ASSIGNED',
          entityType: 'strike',
          entityId: strike.id,
          details: `Assigned Strike #${updatedCustomer.strikeCount} to Member ${customer.fullName} (${customer.membershipNo || customer.id}). Reason: ${reasonTrimmed}`,
          newValue: { strikeId, reason: reasonTrimmed, strikeCount: updatedCustomer.strikeCount, customerId: customer.id },
        },
      });

      return { strike, customer: updatedCustomer };
    });

    await this.realtime.broadcast('customers', 'STRIKE_ASSIGNED', {
      customerId: customer.id,
      strikeCount: result.customer.strikeCount,
      strike: result.strike,
    });
    await this.realtime.broadcast('customers', 'CUSTOMER_UPDATED', { customerId: customer.id });

    return {
      ok: true,
      strike: result.strike,
      strikeCount: result.customer.strikeCount,
      message: `Strike #${result.customer.strikeCount} assigned to ${customer.fullName} successfully.`,
    };
  }

  /**
   * 5b. POST /customers/:id/strikes/:strikeId/revoke
   * Revoke an administrative strike from a customer.
   */
  async revokeStrike(id: string, strikeId: string, dto: RevokeStrikeDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const canAct = Boolean(
      session.permissions?.can_verify_receipts ||
      session.permissions?.can_view_customers,
    );

    if (!isSuper && !canAct) {
      throw new ForbiddenException({
        reason: 'PERMISSION_DENIED',
        error: 'FORBIDDEN',
        message: 'You do not have permission to remove strikes from customer accounts.',
      });
    }

    const reasonTrimmed = dto?.reason ? dto.reason.trim() : '';
    if (!reasonTrimmed) {
      throw new BadRequestException({
        error: 'REASON_REQUIRED',
        message: 'A mandatory removal reason must be provided to revoke a strike.',
      });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Pessimistic customer-row lock to prevent concurrent race conditions
      await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${id} FOR UPDATE;`;

      const customer = await tx.customer.findUnique({
        where: { id },
        include: {
          bookings: { select: { plot: { select: { blockId: true } } } },
          reservations: { select: { plot: { select: { blockId: true } } } },
        },
      });

      if (!customer) {
        throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Customer record not found.' });
      }

      if (!isSuper) {
        const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
        const hasBookingInAssignedBlock = (customer.bookings || []).some(
          (b: any) => b.plot?.blockId && assigned.includes(b.plot.blockId),
        );
        const hasReservationInAssignedBlock = (customer.reservations || []).some(
          (r: any) => r.plot?.blockId && assigned.includes(r.plot.blockId),
        );
        if (!hasBookingInAssignedBlock && !hasReservationInAssignedBlock) {
          throw new ForbiddenException({
            error: 'OUT_OF_SCOPE',
            message: 'Customer does not belong to your assigned blocks.',
          });
        }
      }

      // 2. Fetch the target strike
      const strike = await tx.customerStrike.findUnique({
        where: { id: strikeId },
      });

      if (!strike) {
        throw new NotFoundException({ error: 'STRIKE_NOT_FOUND', message: 'Strike record not found.' });
      }

      if (strike.customerId !== id) {
        throw new BadRequestException({
          error: 'STRIKE_MISMATCH',
          message: 'The specified strike does not belong to this customer.',
        });
      }

      if (strike.status === 'revoked') {
        throw new BadRequestException({
          error: 'STRIKE_ALREADY_REVOKED',
          message: 'This strike has already been revoked and is inactive.',
        });
      }

      const revokedAt = new Date();
      const adminId = session.adminId || session.username;
      const adminName = session.fullName || session.username;

      // 3. Mark the strike as revoked (preserves original issuance fields)
      const updatedStrike = await tx.customerStrike.update({
        where: { id: strikeId },
        data: {
          status: 'revoked',
          revokedAt,
          revokedBy: adminName,
          revokedById: adminId,
          revokedByName: adminName,
          revokedReason: reasonTrimmed,
        },
      });

      // 4. Recalculate true active count within the locked transaction
      const activeStrikeCount = await tx.customerStrike.count({
        where: { customerId: id, status: 'active' },
      });

      // 5. Update customer active strike count (accountStatus is untouched)
      const updatedCustomer = await tx.customer.update({
        where: { id },
        data: { strikeCount: activeStrikeCount },
      });

      // 6. Record immutable AuditEntry
      await tx.auditEntry.create({
        data: {
          actorId: adminId,
          actorName: adminName,
          actorRole: session.role,
          action: 'STRIKE_REVOKED',
          entityType: 'strike',
          entityId: strike.id,
          details: `Revoked Strike for Member ${customer.fullName} (${customer.membershipNo || customer.id}). Reason: ${reasonTrimmed}`,
          oldValue: {
            strikeId: strike.id,
            customerId: customer.id,
            reason: strike.reason,
            assignedBy: strike.assignedBy,
            assignedAt: strike.assignedAt ? strike.assignedAt.toISOString() : null,
            receiptId: strike.receiptId,
            status: 'active',
          },
          newValue: {
            strikeId: strike.id,
            customerId: customer.id,
            status: 'revoked',
            revokedById: adminId,
            revokedByName: adminName,
            revokedAt: revokedAt.toISOString(),
            revokedReason: reasonTrimmed,
            newActiveStrikeCount: activeStrikeCount,
          },
        },
      });

      return {
        strike: updatedStrike,
        customer: updatedCustomer,
        activeStrikeCount,
      };
    });

    await this.realtime.broadcast('customers', 'STRIKE_REVOKED', {
      customerId: id,
      strikeId,
      strikeCount: result.activeStrikeCount,
      strike: result.strike,
    });
    await this.realtime.broadcast('customers', 'CUSTOMER_UPDATED', { customerId: id });

    return {
      ok: true,
      strike: result.strike,
      strikeCount: result.activeStrikeCount,
      message: `Strike revoked successfully for member. Active strike count is now ${result.activeStrikeCount}.`,
    };
  }

  /**
   * 6. POST /customers/:id/suspend
   * Suspend or reactivate a Customer account.
   */
  async toggleSuspension(id: string, dto: ToggleSuspensionDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const canAct = Boolean(session.permissions?.can_view_customers);

    if (!isSuper && !canAct) {
      throw new ForbiddenException({
        reason: 'PERMISSION_DENIED',
        error: 'FORBIDDEN',
        message: 'You do not have permission to modify customer account status.',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
        include: { bookings: { select: { plot: { select: { blockId: true } } } } },
      });
    });

    if (!customer) {
      throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Customer record not found.' });
    }

    if (!isSuper) {
      const assigned = Array.isArray(session.assignedBlocks) ? session.assignedBlocks : [];
      const inAssignedBlock = (customer.bookings || []).some(
        (b: any) => b.plot?.blockId && assigned.includes(b.plot.blockId),
      );
      if (!inAssignedBlock) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'Customer does not belong to your assigned blocks.',
        });
      }
    }

    const newStatus = dto.action === 'suspend' ? 'suspended' : 'active';

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const updated = await tx.customer.update({
        where: { id: customer.id },
        data: { accountStatus: newStatus },
      });

      const changedPlots: any[] = [];

      if (dto.action === 'suspend') {
        // Identify ONLY plots genuinely booked or allotted to this specific member
        const eligiblePlots = await tx.plot.findMany({
          where: {
            OR: [
              { currentOwnerId: customer.id, status: { in: [PlotStatus.booked, PlotStatus.allotted] } },
              {
                bookings: {
                  some: {
                    customerId: customer.id,
                    status: 'active',
                  },
                },
                status: { in: [PlotStatus.booked, PlotStatus.allotted] },
              },
            ],
          },
        });

        for (const p of eligiblePlots) {
          const priorStatus = p.status;
          await tx.plot.update({
            where: { id: p.id },
            data: {
              status: PlotStatus.disputed,
              preDisputeStatus: priorStatus,
              disputeCustomerId: customer.id,
            },
          });

          await tx.plotStatusHistory.create({
            data: {
              plotId: p.id,
              fromStatus: priorStatus,
              toStatus: PlotStatus.disputed,
              changedBy: session.adminId || session.username,
              reason: dto.reason || `Customer account suspended (${customer.fullName})`,
              source: 'customer_suspension',
            },
          });

          changedPlots.push({
            plotId: p.id,
            blockId: p.blockId,
            plotNumber: p.plotNumber,
            status: PlotStatus.disputed,
            preDisputeStatus: priorStatus,
            action: 'disputed',
          });
        }
      } else {
        // Reactivate: find ONLY plots that were marked Disputed because of this member's suspension
        const disputedPlots = await tx.plot.findMany({
          where: {
            status: PlotStatus.disputed,
            disputeCustomerId: customer.id,
            preDisputeStatus: { not: null },
          },
        });

        for (const p of disputedPlots) {
          const targetStatus = p.preDisputeStatus!;
          await tx.plot.update({
            where: { id: p.id },
            data: {
              status: targetStatus,
              preDisputeStatus: null,
              disputeCustomerId: null,
            },
          });

          await tx.plotStatusHistory.create({
            data: {
              plotId: p.id,
              fromStatus: PlotStatus.disputed,
              toStatus: targetStatus,
              changedBy: session.adminId || session.username,
              reason: dto.reason || `Customer account reinstated (${customer.fullName})`,
              source: 'customer_reactivation',
            },
          });

          changedPlots.push({
            plotId: p.id,
            blockId: p.blockId,
            plotNumber: p.plotNumber,
            status: targetStatus,
            action: 'restored',
          });
        }
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: dto.action === 'suspend' ? 'CUSTOMER_SUSPENDED' : 'CUSTOMER_REINSTATED',
          entityType: 'customer',
          entityId: customer.id,
          details: `Account for ${customer.fullName} (${customer.membershipNo || customer.id}) set to '${newStatus}' by ${session.fullName || session.username}. Reason: ${dto.reason || 'None specified'}. Affected plots: ${changedPlots.length}`,
          newValue: {
            accountStatus: newStatus,
            reason: dto.reason || null,
            affectedPlots: changedPlots.map((cp) => ({ plotId: cp.plotId, plotNumber: cp.plotNumber, status: cp.status })),
          },
        },
      });

      return { updated, changedPlots };
    });

    // Realtime broadcast for affected plots
    for (const cp of result.changedPlots) {
      if (cp.action === 'disputed') {
        void this.realtime.broadcast(`block:${cp.blockId}`, 'PLOT_DISPUTED', {
          plotId: cp.plotId,
          blockId: cp.blockId,
          plotNumber: cp.plotNumber,
          status: 'disputed',
          disputeReason: dto.reason || 'Customer account suspended',
          changedBy: session.fullName || session.username,
        });
      } else {
        void this.realtime.broadcast(`block:${cp.blockId}`, 'PLOT_STATUS_UPDATED', {
          plotId: cp.plotId,
          blockId: cp.blockId,
          plotNumber: cp.plotNumber,
          status: cp.status,
          changedBy: session.fullName || session.username,
        });
      }
    }

    await this.realtime.broadcast('customers', 'CUSTOMER_UPDATED', {
      customerId: customer.id,
      accountStatus: newStatus,
    });

    return {
      ok: true,
      customer: result.updated,
      affectedPlotsCount: result.changedPlots.length,
      message: `Customer account successfully ${dto.action === 'suspend' ? 'suspended' : 'reactivated'}.`,
    };
  }

  /**
   * POST /customers/:id/documents
   * Manual upload / attachment of CustomerDocument (can_create_customer or Super Admin).
   */
  async uploadDocument(customerId: string, dto: UploadCustomerDocumentDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasPerm = isSuper || Boolean(session.permissions?.can_create_customer);
    if (!hasPerm) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to upload customer documents.',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id: customerId },
        include: { bookings: { include: { plot: true } } },
      });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    if (!isSuper) {
      let blockIdToCheck: string | undefined;
      if (dto.bookingId) {
        const b = customer.bookings.find((bk) => bk.id === dto.bookingId);
        if (b) blockIdToCheck = b.plot.blockId;
      } else if (customer.bookings.length > 0) {
        blockIdToCheck = customer.bookings[0].plot.blockId;
      }

      if (blockIdToCheck && !session.assignedBlocks?.includes(blockIdToCheck)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'Customer booking is outside your assigned administrative scope.',
        });
      }
    }

    if (dto.type !== DocumentType.applicant_photo) {
      throw new BadRequestException({
        error: 'COMPLIANCE_VIOLATION',
        message: 'Customer documents accept only applicant_photo. Other document types are deprecated.',
      });
    }

    const normalizedFileUrl = this.normalizeApplicantPhotoUrl(dto.fileUrl);
    if (!normalizedFileUrl) {
      throw new BadRequestException({
        error: 'INVALID_FILE_URL',
        message: 'Uploaded applicant photograph storage reference is required.',
      });
    }

    const doc = await this.prisma.withScopedSession(session, async (tx) => {
      const created = await tx.customerDocument.create({
        data: {
          customerId: customer.id,
          bookingId: dto.bookingId || null,
          type: dto.type,
          label: dto.type === DocumentType.other ? dto.label?.trim() : null,
          fileUrl: normalizedFileUrl,
          fileName: dto.fileName,
          fileSizeKb: dto.fileSizeKb || 1,
          uploadedAt: new Date(),
          uploadedById: session.adminId || session.id || session.username || 'admin',
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || session.username || 'admin',
          actorName: session.fullName || session.username || 'Administrator',
          actorRole: session.role || 'admin',
          action: 'CUSTOMER_DOCUMENT_UPLOADED',
          entityType: 'document',
          entityId: created.id,
          details: `Uploaded ${created.type} document "${created.fileName}" for Customer ${customer.fullName} (${customer.membershipNo || customer.id})`,
        },
      });

      return created;
    });

    const resolvedUrl = await this.resolveCustomerPhotoUrl(doc.fileUrl, session);
    return { ok: true, document: { ...doc, fileUrl: resolvedUrl || doc.fileUrl } };
  }

  /**
   * DELETE /customers/:id/documents/:docId
   * Delete CustomerDocument attachment (can_create_customer or Super Admin).
   */
  async deleteDocument(customerId: string | null, docId: string, session: any) {
    const isSuper = session.role === 'super_admin';
    const hasPerm = isSuper || Boolean(session.permissions?.can_create_customer);
    if (!hasPerm) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to delete customer documents.',
      });
    }

    const doc = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customerDocument.findUnique({
        where: { id: docId },
        include: { customer: { include: { bookings: { include: { plot: true } } } } },
      });
    });

    if (!doc || (customerId && doc.customerId !== customerId)) {
      throw new NotFoundException({
        error: 'DOCUMENT_NOT_FOUND',
        message: 'Document record not found.',
      });
    }

    if (!isSuper) {
      let blockIdToCheck: string | undefined;
      if (doc.bookingId) {
        const b = doc.customer.bookings.find((bk) => bk.id === doc.bookingId);
        if (b) blockIdToCheck = b.plot.blockId;
      } else if (doc.customer.bookings.length > 0) {
        blockIdToCheck = doc.customer.bookings[0].plot.blockId;
      }

      if (blockIdToCheck && !session.assignedBlocks?.includes(blockIdToCheck)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'Cannot delete document: Associated plot is outside your assigned administrative scope.',
        });
      }
    }

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.customerDocument.delete({ where: { id: docId } });
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || session.username || 'admin',
          actorName: session.fullName || session.username || 'Administrator',
          actorRole: session.role || 'admin',
          action: 'CUSTOMER_DOCUMENT_DELETED',
          entityType: 'document',
          entityId: docId,
          details: `Deleted ${doc.type} document "${doc.fileName}" (ID: ${docId})`,
        },
      });
    });

    return { ok: true, message: 'Document deleted successfully.' };
  }

  /**
   * POST /customers/:id/accept-terms
   * Record customer terms and conditions acceptance upon first portal login.
   */
  async acceptTerms(id: string, session: any) {
    if (session.role === 'customer' && session.customerId !== id) {
      throw new ForbiddenException({
        error: 'IDENTITY_REJECTED',
        message: 'You can only accept terms for your own account.',
      });
    }

    const updated = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.update({
        where: { id },
        data: {
          termsAccepted: true,
          termsAcceptedAt: new Date(),
        },
      });
    });

    return { ok: true, customer: updated };
  }

  /**
   * PATCH /customers/:id/profile
   * Self-service profile update for logged-in customer.
   */
  async updateProfile(id: string, dto: UpdateCustomerProfileDto, session: any) {
    if (session.role === 'customer' && session.customerId !== id) {
      throw new ForbiddenException({
        error: 'IDENTITY_REJECTED',
        message: 'You can only update your own customer profile.',
      });
    }

    const existing = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({ where: { id } });
    });

    if (!existing) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    if (session.role !== 'super_admin' && session.role !== 'customer') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to update this customer profile.',
      });
    }

    if (dto.phone) {
      const phoneDigits = dto.phone.replace(/\D/g, '');
      if (phoneDigits.length > 11) {
        throw new BadRequestException({
          error: 'INVALID_PHONE',
          message: 'Phone number cannot be greater than 11 digits.',
        });
      }
    }

    let cleanCnic: string | undefined = undefined;
    if (dto.cnic !== undefined) {
      if (dto.cnic) {
        cleanCnic = dto.cnic.replace(/\D/g, '');
        if (cleanCnic.length !== 13) {
          throw new BadRequestException({
            error: 'INVALID_CNIC',
            message: 'Customer CNIC must be exactly 13 digits.',
          });
        }
        const existingCnicDigits = (existing.cnic || '').replace(/\D/g, '');
        if (session.role !== 'super_admin' && cleanCnic !== existingCnicDigits) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'Only super administrators can modify a customer CNIC.',
          });
        }
        if (session.role === 'super_admin') {
          const formattedCnic = `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}`;
          const dup = await this.prisma.withScopedSession(session, async (tx) => {
            return tx.customer.findFirst({
              where: {
                id: { not: id },
                OR: [{ cnic: cleanCnic }, { cnic: formattedCnic }],
              },
            });
          });
          if (dup) {
            throw new BadRequestException({
              error: 'DUPLICATE_CNIC',
              message: `This CNIC belongs to ${dup.fullName} (${dup.membershipNo || 'No membership #'}).`,
            });
          }
        }
      } else if (session.role !== 'super_admin' && existing.cnic) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'Only super administrators can clear or modify a customer CNIC.',
        });
      }
    }

    let cleanNokCnic: string | undefined = undefined;
    if (dto.nokCnic !== undefined) {
      if (dto.nokCnic) {
        cleanNokCnic = dto.nokCnic.replace(/\D/g, '');
        if (cleanNokCnic.length !== 13) {
          throw new BadRequestException({
            error: 'INVALID_CNIC',
            message: 'Nominee CNIC must be exactly 13 digits.',
          });
        }
      }
    }

    const updated = await this.prisma.withScopedSession(session, async (tx) => {
      const cust = await tx.customer.update({
        where: { id },
        data: {
          phone: dto.phone !== undefined ? dto.phone.trim() : undefined,
          email: dto.email !== undefined ? dto.email.trim() : undefined,
          mailingAddress: dto.mailingAddress !== undefined ? dto.mailingAddress.trim() : undefined,
          city: dto.city !== undefined ? dto.city.trim() : undefined,
          fatherOrHusbandName: dto.fatherOrHusbandName !== undefined ? dto.fatherOrHusbandName.trim() : undefined,
          nokName: dto.nokName !== undefined ? dto.nokName.trim() : undefined,
          nokCnic: cleanNokCnic !== undefined ? cleanNokCnic : undefined,
          cnic: session.role === 'super_admin' && cleanCnic !== undefined ? cleanCnic : undefined,
        },
      });

      let latestPhotoFileUrl: string | null | undefined = undefined;
      if (dto.applicantPhotoUrl !== undefined) {
        const trimmedPhoto = dto.applicantPhotoUrl.trim();
        if (trimmedPhoto.startsWith('data:') || trimmedPhoto.startsWith('blob:')) {
          throw new BadRequestException('Profile photos must be uploaded to storage. Data or blob URLs are not permitted.');
        }
        if (trimmedPhoto.length > 0 && !trimmedPhoto.includes('placeholder')) {
          const existingPhoto = await tx.customerDocument.findFirst({
            where: { customerId: id, type: 'applicant_photo' },
            orderBy: { uploadedAt: 'desc' },
          });
          if (existingPhoto) {
            await tx.customerDocument.update({
              where: { id: existingPhoto.id },
              data: { fileUrl: trimmedPhoto, uploadedAt: new Date() },
            });
          } else {
            await tx.customerDocument.create({
              data: {
                customerId: id,
                type: 'applicant_photo' as any,
                fileName: 'applicant_photo.jpg',
                fileUrl: trimmedPhoto,
                fileSizeKb: 1,
                uploadedAt: new Date(),
                uploadedById: session.customerId || session.adminId || session.username,
              },
            });
          }
          latestPhotoFileUrl = trimmedPhoto;
        } else if (trimmedPhoto.length === 0) {
          await tx.customerDocument.deleteMany({
            where: { customerId: id, type: 'applicant_photo' },
          });
          latestPhotoFileUrl = null;
        }
      } else {
        const currentPhoto = await tx.customerDocument.findFirst({
          where: { customerId: id, type: 'applicant_photo' },
          orderBy: { uploadedAt: 'desc' },
        });
        latestPhotoFileUrl = currentPhoto?.fileUrl || null;
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.customerId || session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CUSTOMER_PROFILE_UPDATED',
          entityType: 'customer',
          entityId: id,
          details: `Customer ${cust.fullName} profile updated`,
          oldValue: {
            phone: existing.phone,
            email: existing.email,
            mailingAddress: existing.mailingAddress,
            city: existing.city,
          },
          newValue: {
            phone: cust.phone,
            email: cust.email,
            mailingAddress: cust.mailingAddress,
            city: cust.city,
          },
        },
      });

      return { cust, latestPhotoFileUrl };
    });

    const resolvedApplicantPhotoUrl = await this.resolveCustomerPhotoUrl(
      updated.latestPhotoFileUrl,
      session,
    );

    return {
      ok: true,
      customer: {
        ...updated.cust,
        applicantPhotoUrl: resolvedApplicantPhotoUrl,
      },
    };
  }

  /**
   * POST /customers/:id/change-password
   * Customer password change self-service.
   */
  async changePassword(id: string, dto: ChangeCustomerPasswordDto, session: any) {
    if (session.role === 'customer' && session.customerId !== id) {
      throw new ForbiddenException({
        error: 'IDENTITY_REJECTED',
        message: 'You can only change your own password.',
      });
    }

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({ where: { id } });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    if (!customer.passwordHash) {
      throw new BadRequestException({
        error: 'NO_PASSWORD_SET',
        message: 'No existing password has been set for this account.',
      });
    }

    const isValid = await bcrypt.compare(dto.oldPassword, customer.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException({
        error: 'INVALID_CREDENTIALS',
        message: 'Current password does not match.',
      });
    }

    const newHash = await bcrypt.hash(dto.newPassword.trim(), 10);

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.customer.update({
        where: { id },
        data: {
          passwordHash: newHash,
          credentialsPending: false,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.customerId || session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CUSTOMER_PASSWORD_CHANGED',
          entityType: 'customer',
          entityId: id,
          details: `Password changed for customer ${customer.fullName} (${customer.membershipNo})`,
        },
      });
    });

    return { ok: true, message: 'Password changed successfully.' };
  }

  private generatePortalPassword(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(14);
    let out = '';
    for (let i = 0; i < 14; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }

  private assertAdminCustomerAccess(session: any, { superOnly = false } = {}) {
    const isSuper = session.role === 'super_admin';
    if (superOnly) {
      if (!isSuper) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'This operation is strictly restricted to Super Administrators.',
        });
      }
      return;
    }
    const hasCustomerBox = isSuper || Boolean(
      session.permissions?.can_create_customer ||
      session.permissions?.can_view_customers
    );
    if (!hasCustomerBox) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to manage customer portal access.',
      });
    }
  }

  /**
   * Admin Reset Password (Super Admin or can_view_customers).
   */
  async adminResetPassword(id: string, session: any) {
    this.assertAdminCustomerAccess(session);

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
      });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    if (customer.registrationStatus === 'minimal') {
      throw new BadRequestException({
        error: 'CREDENTIALS_NOT_READY',
        message: 'Complete registration before resetting a portal password.',
      });
    }

    const plain = this.generatePortalPassword();
    const hash = await bcrypt.hash(plain, 10);

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.customer.update({
        where: { id },
        data: {
          passwordHash: hash,
          failedLoginAttempts: 0,
          lockedUntil: null,
          credentialsPending: false,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CUSTOMER_PASSWORD_RESET',
          entityType: 'customer',
          entityId: id,
          details: `Password reset for ${customer.fullName} (${customer.membershipNo || 'No membership #'})`,
        },
      });
    });

    return {
      ok: true,
      username: customer.membershipNo,
      newPassword: plain,
      customerId: id,
    };
  }

  /**
   * Admin Issue Credentials (Super Admin only).
   */
  async adminIssueCredentials(id: string, session: any) {
    this.assertAdminCustomerAccess(session);

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
      });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    if (customer.registrationStatus === 'minimal') {
      throw new BadRequestException({
        error: 'CREDENTIALS_NOT_READY',
        message: 'Complete registration first.',
      });
    }

    const plain = this.generatePortalPassword();
    const hash = await bcrypt.hash(plain, 10);

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.customer.update({
        where: { id },
        data: {
          passwordHash: hash,
          failedLoginAttempts: 0,
          lockedUntil: null,
          credentialsPending: false,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CUSTOMER_CREDENTIALS_ISSUED',
          entityType: 'customer',
          entityId: id,
          details: `Credentials issued for ${customer.fullName} (${customer.membershipNo || 'No membership #'})`,
        },
      });
    });

    return {
      ok: true,
      username: customer.membershipNo,
      password: plain,
      customerId: id,
    };
  }

  /**
   * Admin Delete Customer (Super Admin only).
   */
  async adminDeleteCustomer(id: string, session: any) {
    this.assertAdminCustomerAccess(session, { superOnly: true });

    const customer = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.customer.findUnique({
        where: { id },
        include: {
          bookings: {
            include: {
              plot: true,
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
                  allocations: {
                    include: {
                      receipt: true,
                    },
                  },
                },
              },
            },
          },
          receipts: true,
        },
      });
    });

    if (!customer) {
      throw new NotFoundException({
        error: 'CUSTOMER_NOT_FOUND',
        message: 'Customer not found.',
      });
    }

    // Refuse live plots: any booking whose plot.status is booked or allotted
    for (const booking of customer.bookings) {
      if (booking.plot && (booking.plot.status === 'booked' || booking.plot.status === 'allotted')) {
        throw new BadRequestException({
          error: 'CUSTOMER_HAS_LIVE_PLOTS',
          message: 'Member has a booked or allotted plot and cannot be deleted.',
        });
      }
    }

    const ownedPlots = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.plot.findMany({ where: { currentOwnerId: id } });
    });
    for (const plot of ownedPlots) {
      if (plot.status === 'booked' || plot.status === 'allotted') {
        throw new BadRequestException({
          error: 'CUSTOMER_HAS_LIVE_PLOTS',
          message: 'Member has a booked or allotted plot and cannot be deleted.',
        });
      }
    }

    // Refuse ledger: any PaymentRecord with status === 'paid' or paidAmount > 0, or any ReceiptSubmission with status === 'verified'
    for (const booking of customer.bookings) {
      for (const payment of booking.payments) {
        if (payment.status === 'paid' || Number(payment.paidAmount) > 0) {
          throw new BadRequestException({
            error: 'CUSTOMER_HAS_LEDGER',
            message: 'Member has verified payments and cannot be deleted.',
          });
        }
      }
    }

    for (const receipt of customer.receipts) {
      if (receipt.status === 'verified') {
        throw new BadRequestException({
          error: 'CUSTOMER_HAS_LEDGER',
          message: 'Member has verified payments and cannot be deleted.',
        });
      }
    }

    // Delete customer and related empty/cancelled child records in one scoped transaction
    await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Audit entry created first
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CUSTOMER_DELETED',
          entityType: 'customer',
          entityId: id,
          details: `Deleted customer ${customer.fullName} (${customer.membershipNo || 'No membership #'})`,
        },
      });

      // 2. Receipt submissions (and payment allocations cascade/manual)
      await tx.paymentAllocation.deleteMany({
        where: { receipt: { customerId: id } },
      });
      await tx.receiptSubmission.deleteMany({
        where: { customerId: id },
      });

      // 3. Documents
      await tx.societyDocument.deleteMany({
        where: { customerId: id },
      });
      await tx.customerDocument.deleteMany({
        where: { customerId: id },
      });

      // 4. Payment records
      await tx.paymentRecord.deleteMany({
        where: { booking: { customerId: id } },
      });

      // 5. Bookings
      await tx.booking.deleteMany({
        where: { customerId: id },
      });

      // 6. Reservations
      await tx.reservation.deleteMany({
        where: { customerId: id },
      });

      // 7. Strikes
      await tx.customerStrike.deleteMany({
        where: { customerId: id },
      });

      // 8. Plots currentOwnerId clear if any
      await tx.plot.updateMany({
        where: { currentOwnerId: id },
        data: { currentOwnerId: null },
      });

      // 9. Customer record
      await tx.customer.delete({
        where: { id },
      });
    });

    return {
      ok: true,
      deletedId: id,
      membershipNo: customer.membershipNo,
    };
  }

  /**
   * Set payment plan on an existing held plot for an already registered member.
   * Only Super Admin can call this.
   */
  async setPaymentPlanForHeldPlot(
    customerId: string,
    plotId: string,
    dto: SetPaymentPlanDto,
    session: any,
  ) {
    const isSuper = session.role === 'super_admin';
    const isAuthorizedSubAdmin =
      session.role === 'sub_admin' &&
      Boolean(session.permissions?.can_book || session.permissions?.can_create_customer);
    if (!isSuper && !isAuthorizedSubAdmin) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Setting payment plans requires Super Administrator or Sub-Admin with Book Plots permission.',
      });
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        include: {
          bookings: {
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
                  allocations: {
                    include: {
                      receipt: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!customer) {
        throw new NotFoundException({
          error: 'CUSTOMER_NOT_FOUND',
          message: 'Customer record not found.',
        });
      }

      if (customer.registrationStatus === 'minimal') {
        throw new BadRequestException({
          error: 'MEMBER_REGISTRATION_MINIMAL',
          message: 'Customer registration is minimal. Complete Member Registration must be used for initial formal onboarding.',
        });
      }

      // Find held booking for this customer matching plotId (UUID), plotNumber, or an unbilled held plot
      let booking = customer.bookings.find((b: any) =>
        b.plotId === plotId ||
        b.plot?.id === plotId ||
        b.plot?.plotNumber === plotId ||
        String(b.plot?.plotNumber).toLowerCase() === String(plotId).toLowerCase()
      );

      if (!booking) {
        // If plotId is a UUID not yet matched in booking list, query plot directly with tx
        let standalonePlot = await tx.plot.findUnique({
          where: { id: plotId },
          include: { block: true },
        });

        if (!standalonePlot) {
          standalonePlot = await tx.plot.findFirst({
            where: { plotNumber: plotId },
            include: { block: true },
          });
        }

        if (standalonePlot) {
          booking = customer.bookings.find((b: any) => b.plotId === standalonePlot.id);
        }
      }

      // If still not found, locate the unbilled held booking for this customer
      if (!booking) {
        booking = customer.bookings.find((b: any) => {
          const plotBills = (b.payments || []).filter((p: any) =>
            ['plot_installment', 'plot_one_time', 'plot_downpayment', 'plot_biannual', 'plot_possession'].includes(p.feeType),
          );
          return plotBills.length === 0;
        });
      }

      if (!booking || !booking.plot) {
        throw new NotFoundException({
          error: 'PLOT_NOT_FOUND',
          message: 'Plot not found.',
        });
      }

      const plot = booking.plot;

      if (!isSuper && Array.isArray(session.assignedBlocks) && !session.assignedBlocks.includes(plot.blockId)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          message: 'You do not have permission to set payment plans in this block.',
        });
      }

      let effectivePrice = Number(plot.price);
      const candidatePrice = (dto.plotPrice !== undefined && dto.plotPrice !== null)
        ? Number(dto.plotPrice)
        : (dto.installmentPlan?.totalPayment !== undefined && dto.installmentPlan?.totalPayment !== null)
          ? Number(dto.installmentPlan.totalPayment)
          : undefined;

      const priceTypedOnThisSave = candidatePrice !== undefined && candidatePrice > 0;
      if (candidatePrice !== undefined) {
        const parsedPrice = Number(candidatePrice);
        if (isNaN(parsedPrice) || parsedPrice <= 0) {
          throw new BadRequestException({
            error: 'INVALID_PLOT_PRICE',
            message: 'Plot price must be a valid positive amount greater than zero.',
          });
        }
        effectivePrice = parsedPrice;
      }

      if (effectivePrice <= 0 || effectivePrice % 10 !== 0 || !Number.isInteger(effectivePrice)) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
        });
      }

      // If plot money is already paid, do not change the price
      const hasPaidPlotMoney = (booking.payments || []).some(
        (p: any) =>
          Number(p.paidAmount) > 0 &&
          ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession', 'plot_one_time'].includes(p.feeType),
      );
      if (hasPaidPlotMoney && effectivePrice !== Number(plot.price)) {
        throw new BadRequestException({
          error: 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS',
          message: 'Cannot change price because plot money has already been paid.',
        });
      }

      const existingPlotBills = (booking.payments || []).filter((p: any) =>
        ['plot_installment', 'plot_one_time', 'plot_downpayment', 'plot_biannual', 'plot_possession'].includes(p.feeType),
      );

      if (existingPlotBills.length > 0 && !priceTypedOnThisSave) {
        const hasInstallments = existingPlotBills.some((p: any) =>
          ['plot_installment', 'plot_one_time', 'plot_biannual', 'plot_possession'].includes(p.feeType)
        );
        if (hasInstallments) {
          throw new BadRequestException({
            error: 'BILLS_ALREADY_EXIST',
            message: 'This plot already has an active payment plan and bills generated.',
          });
        }
      }

      // Save that number onto the plot in the same save, before the schedule is built
      if (effectivePrice !== Number(plot.price)) {
        await tx.plot.update({
          where: { id: plot.id },
          data: { price: effectivePrice },
        });
        plot.price = effectivePrice as any;
      }

      // Delete only unpaid plot bills (paid bills stay as they are)
      if (priceTypedOnThisSave || existingPlotBills.length > 0) {
        await tx.paymentRecord.deleteMany({
          where: {
            bookingId: booking.id,
            paidAmount: 0,
            status: { not: PaymentStatus.paid },
            feeType: {
              in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession],
            },
          },
        });
      }

      const now = new Date();
      const pType = dto.paymentType === 'one_time' ? PaymentType.one_time : PaymentType.installment;

      // Build the installment plan, the downpayment, and schedule from that saved price
      const {
        installmentPlanData,
        schedule,
      } = this.computeInstallmentPlan(effectivePrice, dto.installmentPlan, pType, now, session);

      // 2. Update plot status if full payment
      const targetPlotStatus = pType === PaymentType.one_time ? PlotStatus.allotted : PlotStatus.booked;
      if (plot.status !== targetPlotStatus) {
        await updatePlotStatus(tx, {
          plotId: plot.id,
          fromStatus: plot.status,
          toStatus: targetPlotStatus,
          changedBy: session.adminId || session.username,
          source: pType === PaymentType.one_time ? 'allot' : 'book',
          plotData: {
            currentOwnerId: customer.id,
            lockedBy: null,
            lockedAt: null,
          },
        });
      }

      // 3. Update Booking
      const updatedBooking = await tx.booking.update({
        where: { id: booking.id },
        data: {
          paymentType: pType,
          status: 'completed',
          registrationStatus: 'complete',
          confirmationDate: now,
          installmentPlan: installmentPlanData,
          paperInstallmentRef: dto.paperInstallmentRef?.trim() || booking.paperInstallmentRef,
        },
      });

      // 4. Create bills - ZERO statutory fees
      const paymentRecords: any[] = [];
      let downPaymentReceipt: any = null;
      let fullSettlementReceipt: any = null;

      if (pType === PaymentType.one_time) {
        const fullPay = await tx.paymentRecord.create({
          data: {
            id: `pay-one-${booking.id}`,
            bookingId: booking.id,
            feeType: FeeType.plot_one_time,
            dueDate: now,
            amount: effectivePrice,
            paidAmount: effectivePrice,
            status: PaymentStatus.paid,
          },
        });
        paymentRecords.push(fullPay);

        fullSettlementReceipt = await this.createFullSettlementReceipt(tx, {
          bookingId: booking.id,
          customerId: customer.id,
          customer: {
            id: customer.id,
            fullName: customer.fullName,
            membershipNo: customer.membershipNo,
            cnic: customer.cnic,
          },
          plot: {
            id: plot.id,
            plotNumber: plot.plotNumber,
            blockId: plot.blockId,
            size: plot.size,
            category: plot.category,
          },
          oneTimeRecord: fullPay,
          paymentReference: dto.paperInstallmentRef?.trim() || booking.paperInstallmentRef || null,
          session,
          now,
        });
      } else {
        const existingPaidDown = (booking.payments || []).find(
          (p: any) => p.feeType === 'plot_downpayment' && (Number(p.paidAmount) > 0 || p.status === 'paid'),
        );

        const billsToCreate: any[] = [];
        for (let i = 0; i < schedule.length; i++) {
          const item = schedule[i];
          if (item.feeType === FeeType.plot_downpayment && existingPaidDown) {
            paymentRecords.push(existingPaidDown);
            continue;
          }
          billsToCreate.push({
            id: `pay-${item.feeType}-${booking.id}-${item.installmentNumber ?? i}`,
            bookingId: booking.id,
            feeType: item.feeType,
            installmentNumber: item.installmentNumber,
            dueDate: item.dueDate,
            amount: item.amount,
            paidAmount: item.paidAmount,
            status: item.status,
          });
        }
        if (billsToCreate.length > 0) {
          await tx.paymentRecord.createMany({ data: billsToCreate });
          paymentRecords.push(...billsToCreate);
        }

        const downPaymentRecord = paymentRecords.find((b: any) => b.feeType === FeeType.plot_downpayment);
        if (downPaymentRecord && Number(downPaymentRecord.paidAmount) > 0) {
          downPaymentReceipt = await this.createDownPaymentReceipt(tx, {
            bookingId: booking.id,
            customerId: customer.id,
            customer: {
              id: customer.id,
              fullName: customer.fullName,
              membershipNo: customer.membershipNo,
              cnic: customer.cnic,
            },
            plot: {
              id: plot.id,
              plotNumber: plot.plotNumber,
              blockId: plot.blockId,
              size: plot.size,
              category: plot.category,
            },
            downPaymentRecord,
            paymentReference: dto.paperInstallmentRef?.trim() || booking.paperInstallmentRef || null,
            paperInstallmentRef: dto.paperInstallmentRef?.trim() || booking.paperInstallmentRef || null,
            session,
            now,
          });
        }
      }

      // 5. Society Documents
      const docsToCreate = [
        {
          id: `doc-${booking.id}-agr-${Date.now()}`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.booking_agreement,
          fileName: `Allotment_Agreement_${customer.membershipNo || 'Customer'}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${booking.id}.pdf`,
          fileSizeKb: 1420,
        },
        {
          id: `doc-${booking.id}-sch-${Date.now()}`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.installment_schedule,
          fileName: `Installment_Schedule_${customer.membershipNo || 'Customer'}_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${booking.id}.pdf`,
          fileSizeKb: 1420,
        },
      ];
      await tx.societyDocument.createMany({ data: docsToCreate });

      await this.upsertCanonicalApplicantPhoto(
        tx,
        customer.id,
        booking.id,
        dto.applicantPhotoUrl,
        session,
      );

      // 6. Record immutable PAYMENT_PLAN_ASSIGNED audit event (preserves original PLOT_BOOKED minimal booking audit)
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PAYMENT_PLAN_ASSIGNED',
          entityType: 'booking',
          entityId: booking.id,
          details: `Booking for Plot ${plot.plotNumber} assigned payment plan (${pType}) with sale price PKR ${effectivePrice.toLocaleString()} for Member ${customer.fullName} (${customer.membershipNo})`,
          newValue: {
            plotId: plot.id,
            customerId: customer.id,
            bookingId: booking.id,
            paymentType: pType,
            salePrice: effectivePrice,
            plotNumber: plot.plotNumber,
            customerName: customer.fullName,
            membershipNo: customer.membershipNo,
          },
        },
      });

      this.realtime.broadcast('customers', 'PAYMENT_PLAN_ASSIGNED', { customerId, plotId: plot.id }).catch(() => { });
      this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_UPDATED', { plotId: plot.id }).catch(() => { });
      this.realtime.broadcast('plots', 'PLOT_UPDATED', { plotId: plot.id }).catch(() => { });

      return {
        ok: true,
        booking: updatedBooking,
        plot: { ...plot, price: effectivePrice, status: targetPlotStatus },
        documents: docsToCreate,
        payments: paymentRecords,
        receipt: fullSettlementReceipt || downPaymentReceipt,
      };
    });
  }

  /**
   * Explicit, authorized recovery operation for missing official receipts.
   * Generates the missing receipt strictly from an existing paid PaymentRecord
   * without creating duplicate payments or modifying financial balances.
   */
  async recoverBookingReceipt(
    customerId: string,
    bookingId: string,
    session: any,
  ) {
    if (session.role === 'customer') {
      throw new ForbiddenException('Only authorized administrators can initiate receipt recovery.');
    }

    const canRecover =
      session.role === 'super_admin' ||
      Boolean(session.permissions?.can_book || session.permissions?.can_create_customer);

    if (!canRecover) {
      throw new ForbiddenException({
        reason: 'PERMISSION_DENIED',
        message: 'You lack permission to recover receipts.',
      });
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        include: {
          bookings: {
            where: { id: bookingId },
            include: {
              plot: true,
              payments: {
                include: {
                  allocations: {
                    include: { receipt: true },
                  },
                },
              },
            },
          },
        },
      });

      if (!customer) {
        throw new NotFoundException('Customer not found');
      }

      const booking = customer.bookings?.[0];
      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      if (session.role !== 'super_admin' && session.assignedBlocks && booking.plot) {
        if (!session.assignedBlocks.includes(booking.plot.blockId)) {
          throw new ForbiddenException({
            reason: 'OUT_OF_SCOPE',
            message: 'You do not have access to this block for receipt recovery',
          });
        }
      }

      const now = new Date();

      // Check for full payment record first
      const oneTimeRecord = booking.payments?.find(
        (p) => p.feeType === FeeType.plot_one_time && (p.status === 'paid' || Number(p.paidAmount) > 0),
      );

      if (oneTimeRecord) {
        const existingReceipt = oneTimeRecord.allocations?.find((a: any) => Boolean(a.receipt))?.receipt;
        if (existingReceipt) {
          return { ok: true, receipt: existingReceipt, recovered: false };
        }

        const fsReceipt = await this.createFullSettlementReceipt(tx, {
          bookingId: booking.id,
          customerId: customer.id,
          customer: {
            id: customer.id,
            fullName: customer.fullName,
            membershipNo: customer.membershipNo,
            cnic: customer.cnic,
          },
          plot: {
            id: booking.plot.id,
            plotNumber: booking.plot.plotNumber,
            blockId: booking.plot.blockId,
            size: booking.plot.size,
            category: booking.plot.category,
          },
          oneTimeRecord,
          paymentReference: booking.paperInstallmentRef || null,
          session,
          now,
        });

        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'RECEIPT_RECOVERED',
            entityType: 'receipt',
            entityId: fsReceipt.id,
            details: `Official Full Settlement Receipt ${fsReceipt.slipNumber} recovered for Plot ${booking.plot.plotNumber} (Customer: ${customer.fullName})`,
            newValue: {
              bookingId: booking.id,
              plotId: booking.plot.id,
              slipNumber: fsReceipt.slipNumber,
              receiptCategory: 'full_settlement',
            },
          },
        });

        return { ok: true, receipt: fsReceipt, recovered: true };
      }

      // Check for down payment record
      const downPaymentRecord = booking.payments?.find(
        (p) => p.feeType === FeeType.plot_downpayment && (p.status === 'paid' || Number(p.paidAmount) > 0),
      );

      if (downPaymentRecord) {
        const existingReceipt = downPaymentRecord.allocations?.find((a: any) => Boolean(a.receipt))?.receipt;
        if (existingReceipt) {
          return { ok: true, receipt: existingReceipt, recovered: false };
        }

        const dpReceipt = await this.createDownPaymentReceipt(tx, {
          bookingId: booking.id,
          customerId: customer.id,
          customer: {
            id: customer.id,
            fullName: customer.fullName,
            membershipNo: customer.membershipNo,
            cnic: customer.cnic,
          },
          plot: {
            id: booking.plot.id,
            plotNumber: booking.plot.plotNumber,
            blockId: booking.plot.blockId,
            size: booking.plot.size,
            category: booking.plot.category,
          },
          downPaymentRecord,
          paymentReference: booking.paperInstallmentRef || null,
          paperInstallmentRef: booking.paperInstallmentRef || null,
          session,
          now,
        });

        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'RECEIPT_RECOVERED',
            entityType: 'receipt',
            entityId: dpReceipt.id,
            details: `Official Down Payment Receipt ${dpReceipt.slipNumber} recovered for Plot ${booking.plot.plotNumber} (Customer: ${customer.fullName})`,
            newValue: {
              bookingId: booking.id,
              plotId: booking.plot.id,
              slipNumber: dpReceipt.slipNumber,
              receiptCategory: 'downpayment',
            },
          },
        });

        return { ok: true, receipt: dpReceipt, recovered: true };
      }

      throw new BadRequestException({
        reason: 'NO_PAID_RECORD_FOR_RECEIPT',
        message: 'No paid down payment or full settlement payment record found for this booking to generate a receipt from.',
      });
    });
  }
}
