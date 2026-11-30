import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { PlotStatus, ReservationStatus, PaymentType, FeeType, PaymentStatus, DocumentType } from '@prisma/client';
import { CreateBookingRequestDto } from './dto/create-booking-request.dto';
import { RejectBookingRequestDto } from './dto/reject-booking-request.dto';
import { updatePlotStatus } from '../plots/update-plot-status';
import { assertPlotAvailableAndLock } from '../plots/concurrency-guard';

export function isAuthorizedApprover(session: any): boolean {
  if (!session) return false;
  if (session.role === 'super_admin') return true;
  if (session.permissions?.can_approve_booking_requests === true) return true;
  if (session.permissions?.can_book === true && session.role !== 'sub_admin') return true;
  return false;
}

@Injectable()
export class BookingRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * 1. Sub-admin creates a booking request for super-admin review.
   * Lock plot with long-term 'booking_request_pending'.
   * Do NOT update Plot.price at request time (Point 2).
   */
  async createRequest(dto: CreateBookingRequestDto, session: any) {
    const isSuper = session.role === 'super_admin';
    const canBook = isSuper || Boolean(session.permissions?.can_book);
    if (!canBook) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to initiate plot bookings.',
      });
    }

    const priceNum = Number(dto.price);
    if (isNaN(priceNum) || priceNum <= 0 || priceNum % 10 !== 0 || !Number.isInteger(priceNum)) {
      throw new BadRequestException({
        error: 'INVALID_PLOT_PRICE',
        message: 'Requested price must be a positive integer ending in 0 (e.g. 2,500,000).',
      });
    }

    const cleanPhone = dto.phone.replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 11) {
      throw new BadRequestException({
        error: 'INVALID_PHONE',
        message: 'Phone number must be a valid 11-digit Pakistani phone number.',
      });
    }

    const cleanCnic = dto.cnic ? dto.cnic.replace(/\D/g, '') : null;
    if (cleanCnic && cleanCnic.length !== 13) {
      throw new BadRequestException({
        error: 'INVALID_CNIC',
        message: 'CNIC must be exactly 13 digits.',
      });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Pessimistic row lock to prevent race conditions with dispute, direct booking, or reservation
      const plotRows = await tx.$queryRaw<any[]>`
        SELECT * FROM "Plot" WHERE id = ${dto.plotId} FOR UPDATE
      `;
      const plot = plotRows[0];

      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', message: 'Plot not found.' });
      }

      // F-21: Mandatory justification reason whenever proposed price differs from master plot price (higher or lower)
      if (Number(plot.price) > 0 && priceNum !== Number(plot.price)) {
        if (!dto.priceChangeReason || !dto.priceChangeReason.trim()) {
          throw new BadRequestException({
            error: 'PRICE_CHANGE_REASON_REQUIRED',
            message: 'A justification reason is required whenever the proposed booking price differs from the official society price.',
          });
        }
      }

      if (plot.isAdjustment) {
        throw new BadRequestException({
          error: 'PLOT_UNDER_ADJUSTMENT',
          message: 'Plot is currently under Town Planning adjustment.',
        });
      }

      if (plot.category === 'amenity') {
        throw new BadRequestException({
          error: 'AMENITY_NOT_SELLABLE',
          message: 'Amenity plots cannot be booked.',
        });
      }

      if (plot.status === PlotStatus.booked || plot.status === PlotStatus.allotted || plot.status === PlotStatus.disputed) {
        throw new ConflictException({
          error: 'PLOT_NOT_AVAILABLE',
          message: `Plot is already ${plot.status}.`,
        });
      }

      // Check block assignment scope for sub-admin
      if (!isSuper && (!Array.isArray(session.assignedBlocks) || !session.assignedBlocks.includes(plot.blockId))) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: `Plot ${plot.plotNumber} is outside your assigned administrative block scope.`,
        });
      }

      // Lock checks
      const now = new Date();
      const existingPendingReq = await tx.bookingRequest.findFirst({
        where: { plotId: plot.id, status: 'pending' },
      });
      if (plot.lockReason === 'booking_request_pending' || existingPendingReq) {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'A booking request is already pending for this plot.',
        });
      }

      if (plot.lockedBy && plot.lockedBy !== session.adminId) {
        const lockedAtDate = plot.lockedAt ? new Date(plot.lockedAt) : null;
        if (lockedAtDate && now.getTime() - lockedAtDate.getTime() <= 10 * 60 * 1000) {
          throw new ConflictException({
            error: 'LOCKED_BY_ANOTHER',
            message: `Plot is currently locked by ${plot.lockedByName || 'another administrator'}.`,
          });
        }
      }

      // Reservation checks: if plot is reserved, ensure caller holds that reservation
      let sourceResId: string | null = null;
      if (dto.reservationId) {
        const res = await tx.reservation.findFirst({
          where: {
            id: dto.reservationId,
            plotId: plot.id,
            status: ReservationStatus.active,
          },
        });
        if (!res) {
          throw new BadRequestException({
            error: 'INVALID_RESERVATION',
            message: 'Active reservation not found for this plot.',
          });
        }
        sourceResId = res.id;
      } else if (plot.status === PlotStatus.reserved) {
        const activeRes = await tx.reservation.findFirst({
          where: {
            plotId: plot.id,
            status: ReservationStatus.active,
            validUntil: { gt: now },
          },
        });
        if (activeRes) {
          throw new ConflictException({
            error: 'PLOT_RESERVED',
            message: 'Plot is currently reserved. You must convert it through your reservation.',
          });
        }
      }

      // Apply Long Lock: 'booking_request_pending'
      // Note: Plot.price is NOT updated here (Point 2)
      await tx.plot.update({
        where: { id: plot.id },
        data: {
          lockedBy: session.adminId,
          lockedByName: session.fullName || session.username,
          lockedAt: now,
          lockReason: 'booking_request_pending',
        },
      });

      // Create BookingRequest row
      const request = await tx.bookingRequest.create({
        data: {
          plotId: plot.id,
          blockId: plot.blockId,
          requestedByAdminId: session.adminId,
          applicantName: dto.customerName.trim(),
          city: dto.city.trim(),
          phone: cleanPhone,
          cnic: cleanCnic,
          email: dto.email?.trim() || null,
          paymentReference: dto.paymentReference ? dto.paymentReference.trim() : null,
          paymentMethod: dto.paymentMethod ? dto.paymentMethod.trim() : null,
          initialPaymentType: dto.initialPaymentType ? dto.initialPaymentType.trim() : null,
          receiptFileUrl: dto.receiptFileUrl ? dto.receiptFileUrl.trim() : dto.receiptStorageKey ? dto.receiptStorageKey.trim() : null,
          price: priceNum,
          officialPriceAtSubmission: Number(plot.price),
          proposedPrice: priceNum,
          priceChangeReason: dto.priceChangeReason ? dto.priceChangeReason.trim() : null,
          matchedCustomerId: dto.matchedCustomerId || null,
          sourceReservationId: sourceResId,
          previousPlotStatus: plot.status,
          status: 'pending',
        },
      });

      // Write AuditEntry capturing submission price snapshot and proposal justification
      const isPriceModified = priceNum !== Number(plot.price);
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_CREATED',
          entityType: 'booking_request',
          entityId: request.id,
          details: `Booking request created for Plot ${plot.plotNumber} by ${session.fullName || session.username} (Price: PKR ${priceNum.toLocaleString()}${isPriceModified ? ` vs Official: PKR ${Number(plot.price).toLocaleString()}` : ''}${dto.priceChangeReason ? ` | Reason: ${dto.priceChangeReason.trim()}` : ''})`,
          oldValue: {
            officialPriceAtSubmission: Number(plot.price),
          },
          newValue: {
            proposedPrice: priceNum,
            priceChangeReason: dto.priceChangeReason ? dto.priceChangeReason.trim() : null,
          },
        },
      });

      return { request, plot };
    });

    // Realtime notification
    void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_LOCKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      lockReason: 'booking_request_pending',
      lockedBy: session.adminId,
      lockedByName: session.fullName || session.username,
      lockedAt: new Date().toISOString(),
      status: 'pending',
    });

    void this.realtime.broadcast('admin_notifications', 'BOOKING_REQUEST_CREATED', {
      requestId: result.request.id,
      plotId: result.plot.id,
      plotNumber: result.plot.plotNumber,
      applicantName: result.request.applicantName,
      requestedByName: session.fullName || session.username,
      price: priceNum,
    });

    return {
      ok: true,
      request: result.request,
    };
  }

  /**
   * 2. Sub-admin cancels their active pending request.
   */
  async cancelRequest(requestId: string, session: any) {
    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const request = await tx.bookingRequest.findUnique({
        where: { id: requestId },
        include: { plot: true },
      });

      if (!request) {
        throw new NotFoundException({ error: 'REQUEST_NOT_FOUND', message: 'Booking request not found.' });
      }

      if (request.requestedByAdminId !== session.adminId && session.role !== 'super_admin') {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'Only the requesting officer or a Super Admin can cancel this request.',
        });
      }

      if (request.status !== 'pending') {
        throw new BadRequestException({
          error: 'REQUEST_NOT_PENDING',
          message: `Cannot cancel request in status '${request.status}'.`,
        });
      }

      // Concurrency & Active Booking Protection:
      // Lock the Plot row exclusively before evaluating status change
      let currentPlot: any = null;
      if (typeof tx.$queryRaw === 'function') {
        try {
          const plotRows = await tx.$queryRaw<any[]>`
            SELECT * FROM "Plot" WHERE id = ${request.plotId} FOR UPDATE;
          `;
          if (Array.isArray(plotRows) && plotRows.length > 0) {
            currentPlot = plotRows[0];
          }
        } catch {}
      }
      if (!currentPlot && tx.plot) {
        currentPlot = await tx.plot.findUnique({ where: { id: request.plotId } });
      }

      // Check if the plot already has an active booking or is already booked/allotted
      let activeBooking: any = null;
      if (tx.booking && typeof tx.booking.findFirst === 'function') {
        activeBooking = await tx.booking.findFirst({
          where: {
            plotId: request.plotId,
            status: { notIn: ['cancelled', 'void', 'rejected'] },
          },
          select: { id: true },
        });
      }
      const isAlreadyBooked =
        (currentPlot && (currentPlot.status === PlotStatus.booked || currentPlot.status === PlotStatus.allotted)) ||
        Boolean(activeBooking);

      const now = new Date();
      let restoredStatus: PlotStatus = currentPlot?.status || PlotStatus.available;

      if (isAlreadyBooked) {
        // Plot is already booked. DO NOT reset status to 'available' or 'reserved'!
        // Only clear the booking request lock if it was held by this request.
        restoredStatus = currentPlot?.status || PlotStatus.booked;
        if (currentPlot && currentPlot.lockedBy === requestId) {
          await tx.plot.update({
            where: { id: request.plotId },
            data: {
              lockedBy: null,
              lockedByName: null,
              lockedAt: null,
              lockReason: null,
            },
          });
        }
      } else {
        // Plot has no active bookings; determine whether to restore to 'reserved' or 'available'
        restoredStatus = PlotStatus.available;
        if (request.sourceReservationId) {
          const res = await tx.reservation.findUnique({
            where: { id: request.sourceReservationId },
          });
          if (res && res.status === ReservationStatus.active && res.validUntil > now) {
            restoredStatus = PlotStatus.reserved;
          }
        }

        // Release long lock and update status
        await tx.plot.update({
          where: { id: request.plotId },
          data: {
            status: restoredStatus,
            lockedBy: null,
            lockedByName: null,
            lockedAt: null,
            lockReason: null,
          },
        });
      }

      // Update request status
      const updatedReq = await tx.bookingRequest.update({
        where: { id: requestId },
        data: {
          status: 'cancelled',
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_CANCELLED',
          entityType: 'booking_request',
          entityId: requestId,
          details: `Booking request for Plot ${request.plot?.plotNumber || request.plotId} cancelled by ${session.fullName || session.username}.`,
        },
      });

      return { request: updatedReq, plot: request.plot, restoredStatus };
    });

    void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_UNLOCKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      lockReason: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: result.restoredStatus,
    });

    void this.realtime.broadcast('plots', 'PLOT_UNLOCKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      status: result.restoredStatus,
    });

    void this.realtime.broadcast('admin_notifications', 'BOOKING_REQUEST_CANCELLED', {
      requestId,
      plotId: result.plot.id,
      plotNumber: result.plot.plotNumber,
    });

    return {
      ok: true,
      message: 'Booking request cancelled successfully.',
    };
  }

  /**
   * 3. Super-admin rejects booking request with required reason.
   */
  async rejectRequest(requestId: string, dto: RejectBookingRequestDto, session: any) {
    if (!isAuthorizedApprover(session)) {
      throw new ForbiddenException({
        error: 'SUPER_ADMIN_REQUIRED',
        message: 'Only Super Administrators can reject booking requests.',
      });
    }

    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException({
        error: 'REASON_REQUIRED',
        message: 'A rejection reason is required.',
      });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const request = await tx.bookingRequest.findUnique({
        where: { id: requestId },
        include: { plot: true },
      });

      if (!request) {
        throw new NotFoundException({ error: 'REQUEST_NOT_FOUND', message: 'Booking request not found.' });
      }

      if (request.status !== 'pending') {
        throw new BadRequestException({
          error: 'REQUEST_NOT_PENDING',
          message: `Cannot reject request in status '${request.status}'.`,
        });
      }

      // Concurrency & Active Booking Protection:
      // Lock the Plot row exclusively before evaluating status change
      let currentPlot: any = null;
      if (typeof tx.$queryRaw === 'function') {
        try {
          const plotRows = await tx.$queryRaw<any[]>`
            SELECT * FROM "Plot" WHERE id = ${request.plotId} FOR UPDATE;
          `;
          if (Array.isArray(plotRows) && plotRows.length > 0) {
            currentPlot = plotRows[0];
          }
        } catch {}
      }
      if (!currentPlot && tx.plot) {
        currentPlot = await tx.plot.findUnique({ where: { id: request.plotId } });
      }

      // Check if the plot already has an active booking or is already booked/allotted
      let activeBooking: any = null;
      if (tx.booking && typeof tx.booking.findFirst === 'function') {
        activeBooking = await tx.booking.findFirst({
          where: {
            plotId: request.plotId,
            status: { notIn: ['cancelled', 'void', 'rejected'] },
          },
          select: { id: true },
        });
      }
      const isAlreadyBooked =
        (currentPlot && (currentPlot.status === PlotStatus.booked || currentPlot.status === PlotStatus.allotted)) ||
        Boolean(activeBooking);

      const now = new Date();
      let restoredStatus: PlotStatus = currentPlot?.status || PlotStatus.available;

      if (isAlreadyBooked) {
        // Plot is already booked. DO NOT reset status to 'available' or 'reserved'!
        // Only clear the booking request lock if it was held by this request.
        restoredStatus = currentPlot?.status || PlotStatus.booked;
        if (currentPlot && currentPlot.lockedBy === requestId) {
          await tx.plot.update({
            where: { id: request.plotId },
            data: {
              lockedBy: null,
              lockedByName: null,
              lockedAt: null,
              lockReason: null,
            },
          });
        }
      } else {
        // Plot has no active bookings; determine whether to restore to 'reserved' or 'available'
        restoredStatus = PlotStatus.available;
        if (request.sourceReservationId) {
          const res = await tx.reservation.findUnique({
            where: { id: request.sourceReservationId },
          });
          if (res && res.status === ReservationStatus.active && res.validUntil > now) {
            restoredStatus = PlotStatus.reserved;
          }
        }

        // Release long lock and update status
        await tx.plot.update({
          where: { id: request.plotId },
          data: {
            status: restoredStatus,
            lockedBy: null,
            lockedByName: null,
            lockedAt: null,
            lockReason: null,
          },
        });
      }

      const updatedReq = await tx.bookingRequest.update({
        where: { id: requestId },
        data: {
          status: 'rejected',
          rejectionReason: dto.reason.trim(),
          decidedAt: now,
          decidedByAdminId: session.adminId,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_REJECTED',
          entityType: 'booking_request',
          entityId: requestId,
          details: `Booking request for Plot ${request.plot?.plotNumber || request.plotId} rejected by ${session.fullName || session.username}. Reason: ${dto.reason.trim()}`,
        },
      });

      return { request: updatedReq, plot: request.plot, restoredStatus };
    });

    void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_UNLOCKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      lockReason: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: result.restoredStatus,
    });

    void this.realtime.broadcast('plots', 'PLOT_UNLOCKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      status: result.restoredStatus,
    });

    void this.realtime.broadcast('admin_notifications', 'BOOKING_REQUEST_REJECTED', {
      requestId,
      plotId: result.plot.id,
      plotNumber: result.plot.plotNumber,
    });

    return {
      ok: true,
      message: 'Booking request rejected successfully.',
    };
  }

  /**
   * 4. Super-admin approves booking request (Idempotent).
   * Executes price-change logic ONLY at approval (Point 2).
   * Attaches booking to applicant (Point 7 CNIC identity).
   */
  async approveRequest(requestId: string, session: any) {
    if (!isAuthorizedApprover(session)) {
      throw new ForbiddenException({
        error: 'SUPER_ADMIN_REQUIRED',
        message: 'Only Super Administrators can approve booking requests.',
      });
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 0. Initial un-locked read of BookingRequest to obtain target plotId and pre-validate status
      let initialReq: any = null;
      if (tx.bookingRequest && typeof tx.bookingRequest.findUnique === 'function') {
        initialReq = await tx.bookingRequest.findUnique({ where: { id: requestId } });
      }
      if (!initialReq && typeof tx.$queryRaw === 'function') {
        try {
          const reqRows = await tx.$queryRaw<any[]>`
            SELECT id, "plotId", status, "bookingId", "sourceReservationId" FROM "BookingRequest" WHERE id = ${requestId}
          `;
          if (Array.isArray(reqRows) && reqRows.length > 0) {
            initialReq = reqRows[0];
          }
        } catch {}
      }

      if (!initialReq) {
        throw new NotFoundException({ error: 'REQUEST_NOT_FOUND', message: 'Booking request not found.' });
      }

      // Fast check prior to lock acquisition
      if (initialReq.status === 'approved' && initialReq.bookingId) {
        const existingPlot = await tx.plot.findUnique({ where: { id: initialReq.plotId } });
        return {
          alreadyApproved: true,
          bookingId: initialReq.bookingId,
          plot: existingPlot,
          message: 'Booking request was already approved.',
        };
      }

      if (initialReq.status !== 'pending') {
        throw new BadRequestException({
          error: 'REQUEST_NOT_PENDING',
          message: `Cannot approve booking request in status '${initialReq.status}'.`,
        });
      }

      // 1. Standardize Lock Hierarchy (F-22 Lock Order Alignment)
      // Acquire exclusive row-level lock on Plot FIRST via assertPlotAvailableAndLock
      const plot = await assertPlotAvailableAndLock(tx, initialReq.plotId, {
        sourceReservationId: initialReq.sourceReservationId,
      });

      // 2. Acquire exclusive row-level lock on BookingRequest SECOND and re-read authoritative state
      let request: any = null;
      if (typeof tx.$queryRaw === 'function') {
        try {
          const reqRows = await tx.$queryRaw<any[]>`
            SELECT * FROM "BookingRequest" WHERE id = ${requestId} FOR UPDATE
          `;
          if (Array.isArray(reqRows) && reqRows.length > 0) {
            request = reqRows[0];
          }
        } catch {}
      }
      if (!request && tx.bookingRequest) {
        request = await tx.bookingRequest.findUnique({ where: { id: requestId } });
      }

      if (!request) {
        throw new NotFoundException({ error: 'REQUEST_NOT_FOUND', message: 'Booking request not found.' });
      }

      // Revalidate state under locked BookingRequest row
      if (request.status === 'approved' && request.bookingId) {
        return {
          alreadyApproved: true,
          bookingId: request.bookingId,
          plot,
          message: 'Booking request was already approved.',
        };
      }

      if (request.status !== 'pending') {
        throw new BadRequestException({
          error: 'REQUEST_NOT_PENDING',
          message: `Cannot approve booking request in status '${request.status}'.`,
        });
      }

      if (request.plotId !== initialReq.plotId) {
        throw new ConflictException({
          error: 'PLOT_MISMATCH',
          message: 'Booking request plot target has been modified.',
        });
      }

      const now = new Date();
      const requestedPrice = Number(request.price);
      const currentMasterPrice = Number(plot.price);

      // F-21: Retrieve submission baseline and justification reason from request or creation audit
      let officialPriceAtSubmission: number | undefined =
        request.officialPriceAtSubmission !== null && request.officialPriceAtSubmission !== undefined
          ? Number(request.officialPriceAtSubmission)
          : undefined;
      let priceChangeReason: string | null = request.priceChangeReason ?? null;

      if (officialPriceAtSubmission === undefined || !priceChangeReason) {
        const creationAudit = await tx.auditEntry.findFirst({
          where: {
            entityType: 'booking_request',
            entityId: request.id,
            action: 'BOOKING_REQUEST_CREATED',
          },
          select: { oldValue: true, newValue: true },
        });
        if (officialPriceAtSubmission === undefined && creationAudit?.oldValue) {
          const val = (creationAudit.oldValue as any)?.officialPriceAtSubmission;
          if (val !== undefined && val !== null) {
            officialPriceAtSubmission = Number(val);
          }
        }
        if (!priceChangeReason && creationAudit?.newValue) {
          priceChangeReason = (creationAudit.newValue as any)?.priceChangeReason ?? null;
        }
      }

      // F-21 Unverifiable Baseline Guard: Prevent approval if historical baseline cannot be established
      if (officialPriceAtSubmission === undefined) {
        throw new ConflictException({
          error: 'UNVERIFIABLE_BASELINE',
          message: 'Historical master plot price at submission could not be verified from record or audit trail. This request cannot be approved against an unverified baseline and must be reviewed or resubmitted.',
        });
      }

      // F-21 Stale Baseline Check: If master plot price drifted since proposal submission, reject to prevent approving against an obsolete baseline
      if (officialPriceAtSubmission !== currentMasterPrice) {
        throw new ConflictException({
          error: 'STALE_PRICE_PROPOSAL',
          message: `Master plot price has changed from PKR ${officialPriceAtSubmission.toLocaleString()} to PKR ${currentMasterPrice.toLocaleString()} since this request was submitted. The proposal must be re-evaluated.`,
        });
      }

      // F-21: Combined atomic approval — if requested price differs from master price, validate and update Plot.price atomically
      if (requestedPrice !== currentMasterPrice) {
        const existingPayments = await tx.paymentRecord.findMany({
          where: {
            booking: { plotId: plot.id },
            status: PaymentStatus.paid,
            paidAmount: { gt: 0 },
            feeType: {
              in: [
                FeeType.plot_downpayment,
                FeeType.plot_installment,
                FeeType.plot_biannual,
                FeeType.plot_possession,
                FeeType.plot_one_time,
              ],
            },
          },
          select: {
            id: true,
            feeType: true,
            paidAmount: true,
            status: true,
          },
        });

        if (existingPayments.length > 0) {
          throw new ConflictException({
            error: 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS',
            message: 'Cannot apply requested price change because plot payments have already been recorded.',
          });
        }

        // Apply new price onto Plot atomically as part of this combined approval
        await tx.plot.update({
          where: { id: plot.id },
          data: { price: requestedPrice },
        });
        plot.price = requestedPrice as any;

        // Record traceable plot price update in AuditEntry (Requirement 6)
        await tx.auditEntry.create({
          data: {
            actorId: session.adminId || session.username,
            actorName: session.fullName || session.username,
            actorRole: session.role,
            action: 'PLOT_PRICE_UPDATED',
            entityType: 'plot',
            entityId: plot.id,
            details: `Approved price adjustment for plot ${plot.plotNumber} from PKR ${currentMasterPrice.toLocaleString()} to PKR ${requestedPrice.toLocaleString()} via booking request ${requestId}. Reason: ${priceChangeReason || 'Super Admin approved price adjustment'}`,
            oldValue: { price: currentMasterPrice },
            newValue: {
              price: requestedPrice,
              difference: requestedPrice - currentMasterPrice,
              reason: priceChangeReason || 'Super Admin approved price adjustment',
              approver: session.fullName || session.username,
              bookingRequestId: requestId,
              approvedAt: now.toISOString(),
            },
          },
        });
      }

      // Point 7: Resolve Customer Identity
      let customer: any = null;
      if (request.matchedCustomerId) {
        customer = await tx.customer.findUnique({
          where: { id: request.matchedCustomerId },
        });
      }

      if (!customer && request.cnic) {
        const cleanCnic = request.cnic.replace(/\D/g, '');
        // Search by both normalized digits and formatted hyphenated format
        customer = await tx.customer.findFirst({
          where: {
            OR: [
              { cnic: cleanCnic },
              { cnic: `${cleanCnic.slice(0, 5)}-${cleanCnic.slice(5, 12)}-${cleanCnic.slice(12)}` },
            ],
          },
        });
      }

      if (!customer) {
        // Create minimal customer record
        const customerId = `cust-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const membershipNo = `PV-${now.getFullYear()}-${Math.floor(100 + Math.random() * 900)}`;
        customer = await tx.customer.create({
          data: {
            id: customerId,
            membershipNo,
            fullName: request.applicantName.trim(),
            cnic: request.cnic ? request.cnic.replace(/\D/g, '') : null,
            phone: request.phone.trim(),
            email: request.email?.trim() || null,
            city: request.city.trim(),
            registrationStatus: 'minimal',
            accountStatus: 'active',
          },
        });
      }

      // Create Booking: credited to requesting sub-admin
      const bookingId = `book-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const booking = await tx.booking.create({
        data: {
          id: bookingId,
          customerId: customer.id,
          plotId: plot.id,
          paymentType: PaymentType.installment,
          status: 'completed',
          registrationStatus: customer.registrationStatus === 'minimal' ? 'minimal' : 'complete',
          bookingDate: now,
          confirmationDate: now,
          createdByAdminId: request.requestedByAdminId, // Credited to sub-admin
          paperInstallmentRef: request.paymentReference || null,
          paymentReference: request.paymentReference || null,
          paymentMethod: request.paymentMethod || null,
          initialPaymentType: request.initialPaymentType || null,
          receiptFileUrl: request.receiptFileUrl || null,
        },
      });

      // Update Plot status to booked & clear locks
      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: plot.status,
        toStatus: PlotStatus.booked,
        changedBy: session.adminId || session.username,
        source: 'book',
        plotData: {
          currentOwnerId: customer.id,
          lockedBy: null,
          lockedByName: null,
          lockedAt: null,
          lockReason: null,
        },
      });

      // If source reservation existed, close it
      if (request.sourceReservationId) {
        await tx.reservation.updateMany({
          where: { id: request.sourceReservationId },
          data: {
            status: ReservationStatus.superseded,
            supersededAt: now,
            supersededByBookingId: booking.id,
          },
        });
      }

      // Mark request approved
      const updatedReq = await tx.bookingRequest.update({
        where: { id: requestId },
        data: {
          status: 'approved',
          bookingId: booking.id,
          decidedAt: now,
          decidedByAdminId: session.adminId,
        },
      });

      // Write AuditEntry with combined approval and price adjustment details
      const priceDiff = requestedPrice - currentMasterPrice;
      const pctChange = currentMasterPrice > 0 ? ((priceDiff / currentMasterPrice) * 100).toFixed(1) : '0';
      const priceDetails = requestedPrice !== currentMasterPrice
        ? ` Combined price adjustment: PKR ${currentMasterPrice.toLocaleString()} -> PKR ${requestedPrice.toLocaleString()} (${priceDiff >= 0 ? '+' : ''}${pctChange}%). Reason: ${priceChangeReason || 'Super Admin approved combined request'}.`
        : '';

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_APPROVED',
          entityType: 'booking_request',
          entityId: requestId,
          details: `Booking request for Plot ${plot.plotNumber} approved by ${session.fullName || session.username}.${priceDetails} Booking ID: ${booking.id}. Sub-admin: ${request.requestedByAdminId}`,
          oldValue: { price: currentMasterPrice },
          newValue: { price: requestedPrice, bookingId: booking.id, decidedByAdminId: session.adminId },
        },
      });

      return {
        alreadyApproved: false,
        bookingId: booking.id,
        customerId: customer.id,
        plot,
        request: updatedReq,
      };
    });

    if (!result.alreadyApproved) {
      void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_BOOKED', {
        plotId: result.plot.id,
        blockId: result.plot.blockId,
        lockReason: null,
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        status: 'booked',
        currentOwnerId: result.customerId,
      });

      void this.realtime.broadcast('admin_notifications', 'BOOKING_REQUEST_APPROVED', {
        requestId,
        plotId: result.plot.id,
        plotNumber: result.plot.plotNumber,
        bookingId: result.bookingId,
      });
    }

    return {
      ok: true,
      bookingId: result.bookingId,
      customerId: (result as any).customerId,
      alreadyApproved: Boolean(result.alreadyApproved),
      message: result.alreadyApproved
        ? 'Booking request was already approved.'
        : 'Booking request approved successfully.',
    };
  }

  /**
   * 5. Sub-admin queries their own booking requests.
   */
  async getMyRequests(session: any, query: { status?: string; page?: string; pageSize?: string }) {
    const page = Math.max(1, parseInt(query.page || '1', 10));
    const pageSize = Math.max(1, Math.min(100, parseInt(query.pageSize || '20', 10)));
    const skip = (page - 1) * pageSize;

    try {
      return await this.prisma.withScopedSession(session, async (tx) => {
        const where: any = {
          requestedByAdminId: session.adminId,
        };
        if (query.status && ['pending', 'approved', 'rejected', 'cancelled'].includes(query.status)) {
          where.status = query.status;
        }

        const isPendingFilter = where.status === 'pending';
        const pendingWhere = { requestedByAdminId: session.adminId, status: 'pending' };

        const [total, maybePending, requests] = await Promise.all([
          tx.bookingRequest.count({ where }),
          isPendingFilter ? Promise.resolve(null) : tx.bookingRequest.count({ where: pendingWhere }),
          tx.bookingRequest.findMany({
            where,
            include: {
              plot: {
                select: {
                  id: true,
                  plotNumber: true,
                  size: true,
                  price: true,
                  blockId: true,
                  status: true,
                },
              },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            skip,
            take: pageSize,
          }),
        ]);

        const pendingCount = isPendingFilter ? total : (maybePending ?? 0);

        const requestIds = requests.map((r) => r.id);
        const audits = requestIds.length > 0
          ? await tx.auditEntry.findMany({
              where: {
                entityType: 'booking_request',
                entityId: { in: requestIds },
                action: 'BOOKING_REQUEST_CREATED',
              },
              select: { entityId: true, oldValue: true, newValue: true },
            })
          : [];
        const auditMap = new Map<string, { officialPriceAtSubmission?: number; priceChangeReason?: string }>();
        for (const a of audits) {
          auditMap.set(a.entityId, {
            officialPriceAtSubmission: (a.oldValue as any)?.officialPriceAtSubmission,
            priceChangeReason: (a.newValue as any)?.priceChangeReason,
          });
        }

        const formatted = requests.map((r) => {
          const auditInfo = auditMap.get(r.id);
          return {
            id: r.id,
            plotId: r.plotId,
            plotNumber: r.plot?.plotNumber,
            plotSize: r.plot?.size,
            plotPrice: Number(r.plot?.price),
            officialPriceAtSubmission: r.officialPriceAtSubmission !== null && r.officialPriceAtSubmission !== undefined
              ? Number(r.officialPriceAtSubmission)
              : (auditInfo?.officialPriceAtSubmission !== undefined && auditInfo?.officialPriceAtSubmission !== null
                  ? Number(auditInfo.officialPriceAtSubmission)
                  : null),
            proposedPrice: r.proposedPrice !== null && r.proposedPrice !== undefined
              ? Number(r.proposedPrice)
              : Number(r.price),
            priceChangeReason: r.priceChangeReason ?? auditInfo?.priceChangeReason ?? null,
            blockName: r.blockId,
            customerName: r.applicantName,
            customerCity: r.city,
            customerPhone: r.phone,
            customerCnic: r.cnic,
            customerEmail: r.email,
            price: Number(r.price),
            paymentReference: r.paymentReference,
            paymentMethod: r.paymentMethod,
            initialPaymentType: r.initialPaymentType,
            receiptFileUrl: r.receiptFileUrl,
            matchedCustomerId: r.matchedCustomerId,
            status: r.status,
            rejectionReason: r.rejectionReason,
            requestedByAdminId: r.requestedByAdminId,
            decidedAt: r.decidedAt,
            decidedByAdminId: r.decidedByAdminId,
            bookingId: r.bookingId,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          };
        });

        return {
          ok: true,
          requests: formatted,
          total,
          pendingCount,
        };
      });
    } catch (err: any) {
      if (err?.code === 'P2021' || err?.message?.includes('does not exist')) {
        return { ok: true, requests: [], total: 0, pendingCount: 0 };
      }
      throw err;
    }
  }

  /**
   * 6. Super-admin queries all booking requests with filtering, pagination & status counts.
   */
  async getAllRequests(session: any, query: { status?: string; page?: string; pageSize?: string }) {
    if (!isAuthorizedApprover(session)) {
      throw new ForbiddenException({
        error: 'SUPER_ADMIN_REQUIRED',
        message: 'Only Super Administrators can review all booking requests.',
      });
    }

    const page = Math.max(1, parseInt(query.page || '1', 10));
    const pageSize = Math.max(1, Math.min(100, parseInt(query.pageSize || '20', 10)));
    const skip = (page - 1) * pageSize;

    try {
      return await this.prisma.withScopedSession(session, async (tx) => {
        const where: any = {};
        if (query.status && ['pending', 'approved', 'rejected', 'cancelled'].includes(query.status)) {
          where.status = query.status;
        }

        const isPendingFilter = where.status === 'pending';
        const pendingWhere = { status: 'pending' };

        const requests = await tx.bookingRequest.findMany({
          where,
          include: {
            plot: {
              select: {
                id: true,
                plotNumber: true,
                size: true,
                price: true,
                blockId: true,
                status: true,
              },
            },
            requestedByAdmin: {
              select: {
                id: true,
                fullName: true,
                username: true,
              },
            },
            decidedByAdmin: {
              select: {
                id: true,
                fullName: true,
                username: true,
              },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take: pageSize,
        });

        let total = 0;
        let maybePending: number | null = null;
        if (page === 1 && requests.length < pageSize) {
          total = requests.length;
          maybePending = isPendingFilter ? total : (await tx.bookingRequest.count({ where: pendingWhere }));
        } else {
          const [totalCnt, pendingCnt] = await Promise.all([
            tx.bookingRequest.count({ where }),
            isPendingFilter ? Promise.resolve(null) : tx.bookingRequest.count({ where: pendingWhere }),
          ]);
          total = totalCnt;
          maybePending = pendingCnt;
        }

        const pendingCount = isPendingFilter ? total : (maybePending ?? 0);

        const requestIds = requests.map((r) => r.id);
        const audits = requestIds.length > 0
          ? await tx.auditEntry.findMany({
              where: {
                entityType: 'booking_request',
                entityId: { in: requestIds },
                action: 'BOOKING_REQUEST_CREATED',
              },
              select: { entityId: true, oldValue: true, newValue: true },
            })
          : [];
        const auditMap = new Map<string, { officialPriceAtSubmission?: number; priceChangeReason?: string }>();
        for (const a of audits) {
          auditMap.set(a.entityId, {
            officialPriceAtSubmission: (a.oldValue as any)?.officialPriceAtSubmission,
            priceChangeReason: (a.newValue as any)?.priceChangeReason,
          });
        }

        const formatted = requests.map((r) => {
          const auditInfo = auditMap.get(r.id);
          return {
            id: r.id,
            plotId: r.plotId,
            plotNumber: r.plot?.plotNumber,
            plotSize: r.plot?.size,
            plotPrice: Number(r.plot?.price),
            officialPriceAtSubmission: r.officialPriceAtSubmission !== null && r.officialPriceAtSubmission !== undefined
              ? Number(r.officialPriceAtSubmission)
              : (auditInfo?.officialPriceAtSubmission !== undefined && auditInfo?.officialPriceAtSubmission !== null
                  ? Number(auditInfo.officialPriceAtSubmission)
                  : null),
            proposedPrice: r.proposedPrice !== null && r.proposedPrice !== undefined
              ? Number(r.proposedPrice)
              : Number(r.price),
            priceChangeReason: r.priceChangeReason ?? auditInfo?.priceChangeReason ?? null,
            blockName: r.blockId,
            customerName: r.applicantName,
            customerCity: r.city,
            customerPhone: r.phone,
            customerCnic: r.cnic,
            customerEmail: r.email,
            price: Number(r.price),
            paymentReference: r.paymentReference,
            paymentMethod: r.paymentMethod,
            initialPaymentType: r.initialPaymentType,
            receiptFileUrl: r.receiptFileUrl,
            matchedCustomerId: r.matchedCustomerId,
            status: r.status,
            rejectionReason: r.rejectionReason,
            requestedByAdminId: r.requestedByAdminId,
            requestedByAdminName: r.requestedByAdmin?.fullName || r.requestedByAdmin?.username,
            decidedAt: r.decidedAt,
            decidedByAdminId: r.decidedByAdminId,
            decidedByAdminName: r.decidedByAdmin?.fullName || r.decidedByAdmin?.username,
            bookingId: r.bookingId,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          };
        });

        return {
          ok: true,
          requests: formatted,
          total,
          pendingCount,
        };
      });
    } catch (err: any) {
      if (err?.code === 'P2021' || err?.message?.includes('does not exist')) {
        return { ok: true, requests: [], total: 0, pendingCount: 0 };
      }
      throw err;
    }
  }
}
