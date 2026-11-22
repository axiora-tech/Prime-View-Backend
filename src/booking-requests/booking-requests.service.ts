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
          matchedCustomerId: dto.matchedCustomerId || null,
          sourceReservationId: sourceResId,
          previousPlotStatus: plot.status,
          status: 'pending',
        },
      });

      // Write AuditEntry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_CREATED',
          entityType: 'booking_request',
          entityId: request.id,
          details: `Booking request created for Plot ${plot.plotNumber} by ${session.fullName || session.username} (Price: PKR ${priceNum.toLocaleString()})`,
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

      // Check if source reservation is still alive
      const now = new Date();
      let restoredStatus: PlotStatus = PlotStatus.available;
      if (request.sourceReservationId) {
        const res = await tx.reservation.findUnique({
          where: { id: request.sourceReservationId },
        });
        if (res && res.status === ReservationStatus.active && res.validUntil > now) {
          restoredStatus = PlotStatus.reserved;
        }
      }

      // Release long lock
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
    if (session.role !== 'super_admin') {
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

      const now = new Date();
      let restoredStatus: PlotStatus = PlotStatus.available;
      if (request.sourceReservationId) {
        const res = await tx.reservation.findUnique({
          where: { id: request.sourceReservationId },
        });
        if (res && res.status === ReservationStatus.active && res.validUntil > now) {
          restoredStatus = PlotStatus.reserved;
        }
      }

      // Release long lock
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
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'SUPER_ADMIN_REQUIRED',
        message: 'Only Super Administrators can approve booking requests.',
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

      // Idempotency: if already approved, return existing booking
      if (request.status === 'approved' && request.bookingId) {
        return {
          alreadyApproved: true,
          bookingId: request.bookingId,
          plot: request.plot,
        };
      }

      if (request.status !== 'pending') {
        throw new BadRequestException({
          error: 'REQUEST_NOT_PENDING',
          message: `Cannot approve booking request in status '${request.status}'.`,
        });
      }

      const plotRows = await tx.$queryRaw<any[]>`
        SELECT * FROM "Plot" WHERE id = ${request.plotId} FOR UPDATE
      `;
      const plot = plotRows[0];

      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', message: 'Plot not found.' });
      }

      if (plot.status === PlotStatus.disputed) {
        throw new ConflictException({
          error: 'PLOT_DISPUTED',
          message: 'Plot is currently marked as disputed and cannot be approved for booking.',
        });
      }

      if (plot.isAdjustment) {
        throw new ConflictException({
          error: 'PLOT_UNDER_ADJUSTMENT',
          message: 'Plot is currently under Town Planning adjustment and cannot be approved.',
        });
      }

      const now = new Date();
      const requestedPrice = Number(request.price);

      // Point 2: Apply price-change logic (including "no payments made" check) ONLY at approval
      if (requestedPrice !== Number(plot.price)) {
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

        // Apply new price onto Plot
        await tx.plot.update({
          where: { id: plot.id },
          data: { price: requestedPrice },
        });
        plot.price = requestedPrice as any;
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

      if (request.receiptFileUrl) {
        await tx.customerDocument.create({
          data: {
            customerId: customer.id,
            bookingId: booking.id,
            type: DocumentType.other,
            label: 'Quick Booking Payment Receipt',
            fileName: `Quick_Booking_Receipt_${plot.plotNumber}.jpg`,
            fileUrl: request.receiptFileUrl.trim(),
            fileSizeKb: 512,
            uploadedById: session.adminId || session.username,
          },
        });
      }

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
          data: { status: ReservationStatus.superseded },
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

      // Write AuditEntry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'BOOKING_REQUEST_APPROVED',
          entityType: 'booking_request',
          entityId: requestId,
          details: `Booking request for Plot ${plot.plotNumber} approved by ${session.fullName || session.username}. Booking ID: ${booking.id}. Sub-admin: ${request.requestedByAdminId}`,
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
      message: 'Booking request approved successfully.',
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
            orderBy: { createdAt: 'desc' },
            skip,
            take: pageSize,
          }),
        ]);

        const pendingCount = isPendingFilter ? total : (maybePending ?? 0);

        const formatted = requests.map((r) => ({
          id: r.id,
          plotId: r.plotId,
          plotNumber: r.plot?.plotNumber,
          plotSize: r.plot?.size,
          plotPrice: Number(r.plot?.price),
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
        }));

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
    if (session.role !== 'super_admin') {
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
          orderBy: { createdAt: 'desc' },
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

        const formatted = requests.map((r) => ({
          id: r.id,
          plotId: r.plotId,
          plotNumber: r.plot?.plotNumber,
          plotSize: r.plot?.size,
          plotPrice: Number(r.plot?.price),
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
        }));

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
