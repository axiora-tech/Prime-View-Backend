import {
  Injectable,
  Logger,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { updatePlotStatus, maybeAllotIfFullyPaid } from './update-plot-status';
import { ReservePlotDto } from './dto/reserve-plot.dto';
import { BookPlotDto } from './dto/book-plot.dto';
import { TogglePlotAdjustmentDto } from './dto/toggle-adjustment.dto';
import { ApplyPlotDisputeDto } from './dto/apply-plot-dispute.dto';
import { ResolvePlotDisputeDto } from './dto/resolve-plot-dispute.dto';
import { UpdatePlotPriceDto } from './dto/update-plot-price.dto';
import { AcquireLockDto } from './dto/acquire-lock.dto';
import { GeneratedDocType, PaymentType, FeeType, PaymentStatus, ReservationStatus, PlotStatus, Prisma } from '@prisma/client';

import { attachDisplayStatus } from './display-status';
import { MemoryCacheService } from '../common/cache/memory-cache.service';
import { generateSchedule } from '../common/schedule-calculator';
import { assertAuthorizedForCustomPercentages, STANDARD_INSTALLMENT_PLAN } from '../common/installment-validation';

@Injectable()
export class PlotsService {
  private readonly logger = new Logger(PlotsService.name);

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private cache: MemoryCacheService,
  ) { }

  async findAll(blockId: string, session: any, search?: string) {
    const trimmedSearch = typeof search === 'string' ? search.trim() : '';
    if (!blockId && trimmedSearch.length < 2) {
      return [];
    }

    let whereClause: any = {};
    if (blockId && blockId !== 'all') {
      whereClause.blockId = blockId;
    } else if (session.role !== 'super_admin') {
      whereClause.blockId = { in: session.assignedBlocks || [] };
    }

    if (trimmedSearch) {
      whereClause.OR = [
        { plotNumber: { contains: trimmedSearch, mode: 'insensitive' } },
        { size: { contains: trimmedSearch, mode: 'insensitive' } },
      ];
      whereClause.category = { not: 'amenity' };
      whereClause.isAdjustment = false;
      whereClause.status = PlotStatus.available;
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      const plots = await tx.plot.findMany({
        where: whereClause,
        orderBy: trimmedSearch
          ? [{ blockId: 'asc' }, { plotNumber: 'asc' }, { id: 'asc' }]
          : [{ plotNumber: 'asc' }, { id: 'asc' }],
        take: trimmedSearch ? 20 : undefined,
        include: {
          currentOwner: {
            select: {
              accountStatus: true,
            },
          },
        },
      });

      const disputedPlotIds = plots.filter((p) => p.status === PlotStatus.disputed).map((p) => p.id);
      let disputeReasonMap = new Map<string, string>();
      if (disputedPlotIds.length > 0) {
        const histories = await tx.plotStatusHistory.findMany({
          where: {
            plotId: { in: disputedPlotIds },
            toStatus: PlotStatus.disputed,
            source: 'dispute',
          },
          orderBy: { changedAt: 'desc' },
          select: { plotId: true, reason: true },
        });
        histories.forEach((h) => {
          if (!disputeReasonMap.has(h.plotId)) {
            disputeReasonMap.set(h.plotId, h.reason || 'Plot is under genuine dispute');
          }
        });
      }

      const lockedByIds = [...new Set(plots.map((p) => p.lockedBy).filter(Boolean))] as string[];
      let adminMap = new Map<string, { fullName: string; username: string }>();
      if (lockedByIds.length > 0) {
        const admins = await tx.adminUser.findMany({
          where: { id: { in: lockedByIds } },
          select: { id: true, fullName: true, username: true },
        });
        admins.forEach((a) => adminMap.set(a.id, a));
      }

      return plots.map((p) => {
        const disputeReason = disputeReasonMap.get(p.id);
        const withStatus = attachDisplayStatus(disputeReason ? { ...p, disputeReason } : p);
        let lockedByName: string | null = null;
        if (p.lockedBy) {
          const admin = adminMap.get(p.lockedBy);
          lockedByName = admin ? (admin.fullName || admin.username) : null;
        }
        const isBookingPending = p.lockReason === 'booking_request_pending';
        return {
          ...withStatus,
          status: isBookingPending ? 'pending' : withStatus.displayStatus,
          displayStatus: isBookingPending ? 'pending' : withStatus.displayStatus,
          isDisputed: withStatus.displayStatus === 'disputed',
          isCustomerSuspended: withStatus.isCustomerSuspended,
          customerSuspensionReason: withStatus.customerSuspensionReason,
          lockedByName,
        };
      });
    });
  }

  /**
   * Fast lightweight sync: return only active locks and status for plots in a block.
   * Avoids scanning full rows, geometries, relations, etc.
   */
  async getBlockLocks(blockId: string, session: any) {
    if (session.role !== 'super_admin' && !session.assignedBlocks?.includes(blockId)) {
      throw new ForbiddenException({
        error: 'OUT_OF_SCOPE',
        message: 'You do not have access to this block',
      });
    }

    const now = new Date();
    const lockExpiryWindowMs = 10 * 60 * 1000;
    const expiryThreshold = new Date(now.getTime() - lockExpiryWindowMs);

    return this.prisma.withScopedSession(session, async (tx) => {
      const plots = await tx.plot.findMany({
        where: { blockId },
        select: {
          id: true,
          status: true,
          lockedBy: true,
          lockedByName: true,
          lockedAt: true,
          lockReason: true,
          isAdjustment: true,
          currentOwner: {
            select: {
              accountStatus: true,
            },
          },
        },
      });

      return plots.map((p) => {
        const withStatus = attachDisplayStatus(p);
        const isLongLock = p.lockReason === 'booking_request_pending';
        const isLockActive = Boolean(p.lockedBy && (isLongLock || (p.lockedAt && p.lockedAt >= expiryThreshold)));
        const lockedBy = isLockActive ? p.lockedBy : null;
        const lockedByName = isLockActive ? (p.lockedByName || 'Admin') : null;
        const lockedAt = isLockActive && p.lockedAt ? p.lockedAt.toISOString() : null;
        const lockReason = isLockActive ? p.lockReason : null;

        return {
          id: p.id,
          status: isLongLock ? 'pending' : withStatus.displayStatus,
          displayStatus: isLongLock ? 'pending' : withStatus.displayStatus,
          displayStatusReason: withStatus.displayStatusReason,
          isDisputed: withStatus.displayStatus === 'disputed',
          isCustomerSuspended: withStatus.isCustomerSuspended,
          customerSuspensionReason: withStatus.customerSuspensionReason,
          isAdjustment: p.isAdjustment,
          lockedBy,
          lockedByName,
          lockedAt,
          lockReason,
        };
      });
    });
  }

  private async getPlotWithScopeCheck(plotId: string, session: any) {
    const plotMeta = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.plot.findUnique({ where: { id: plotId } });
    });

    if (!plotMeta) {
      throw new NotFoundException({ error: 'PLOT_NOT_FOUND', reason: 'PLOT_NOT_FOUND', message: 'Plot not found' });
    }

    if (session.role !== 'super_admin' && !session.assignedBlocks?.includes(plotMeta.blockId)) {
      throw new ForbiddenException({
        error: 'OUT_OF_SCOPE',
        reason: 'OUT_OF_SCOPE',
        message: 'You do not have access to this block',
      });
    }

    return plotMeta;
  }

  async findOne(id: string, session: any) {
    return this.prisma.withScopedSession(session, async (tx) => {
      const plot = await tx.plot.findUnique({
        where: { id },
        include: {
          reservations: true,
          bookings: {
            select: {
              id: true,
              plotId: true,
              customerId: true,
              paymentType: true,
              status: true,
              bookingDate: true,
              installmentPlan: true,
              registrationStatus: true,
              payments: {
                select: {
                  id: true,
                  feeType: true,
                  status: true,
                },
              },
            },
          },
          currentOwner: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              email: true,
              cnic: true,
              city: true,
              mailingAddress: true,
              membershipNo: true,
              registrationStatus: true,
              accountStatus: true,
            },
          },
        },
      });

      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', reason: 'PLOT_NOT_FOUND', message: 'Plot not found' });
      }

      const canView = session.role === 'super_admin' ||
        Boolean(session.permissions?.can_view_master_plan) ||
        Boolean(session.permissions?.can_create_customer && session.permissions?.can_view_customers);
      if (!canView) {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'You do not have permission to view plot details',
        });
      }

      if (session.role !== 'super_admin' && !session.assignedBlocks?.includes(plot.blockId)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          reason: 'OUT_OF_SCOPE',
          message: 'You do not have access to this block',
        });
      }

      let lockedByName: string | null = null;
      if (plot.lockedBy) {
        const admin = await tx.adminUser.findUnique({
          where: { id: plot.lockedBy },
          select: { fullName: true, username: true },
        });
        lockedByName = admin ? (admin.fullName || admin.username) : null;
      }

      let disputeDetails: { reason: string; changedBy: string; changedAt: Date } | null = null;
      if (plot.status === PlotStatus.disputed) {
        const hist = await tx.plotStatusHistory.findFirst({
          where: { plotId: plot.id, toStatus: PlotStatus.disputed, source: 'dispute' },
          orderBy: { changedAt: 'desc' },
          select: { reason: true, changedBy: true, changedAt: true },
        });
        if (hist) {
          disputeDetails = {
            reason: hist.reason || 'Plot is under genuine dispute',
            changedBy: hist.changedBy,
            changedAt: hist.changedAt,
          };
        }
      }

      const withStatus = attachDisplayStatus(disputeDetails?.reason ? { ...plot, disputeReason: disputeDetails.reason } : plot);

      let lastPriceChange: {
        previousPrice: number;
        newPrice: number;
        difference: number;
        reason: string;
        changedBy: string;
        timestamp: string;
        bookingRequestId?: string | null;
      } | null = null;

      try {
        const lastPriceAudit = await tx.auditEntry.findFirst({
          where: {
            entityType: 'plot',
            entityId: plot.id,
            action: 'PLOT_PRICE_UPDATED',
          },
          orderBy: { timestamp: 'desc' },
        });

        if (lastPriceAudit) {
          const oldVal = (lastPriceAudit.oldValue || {}) as any;
          const newVal = (lastPriceAudit.newValue || {}) as any;
          const prevPrice = typeof oldVal.price === 'number' ? oldVal.price : Number(oldVal.price) || 0;
          const approvedPrice = typeof newVal.price === 'number' ? newVal.price : Number(newVal.price) || Number(plot.price);
          lastPriceChange = {
            previousPrice: prevPrice,
            newPrice: approvedPrice,
            difference: typeof newVal.difference === 'number' ? newVal.difference : approvedPrice - prevPrice,
            reason: newVal.reason || lastPriceAudit.details || 'Approved price adjustment',
            changedBy: newVal.approver || lastPriceAudit.actorName || lastPriceAudit.actorId,
            timestamp: lastPriceAudit.timestamp ? lastPriceAudit.timestamp.toISOString() : new Date().toISOString(),
            bookingRequestId: newVal.bookingRequestId || null,
          };
        }
      } catch {}

      return {
        ...withStatus,
        disputeDetails,
        lockedByName,
        lastPriceChange,
      };
    });
  }

  /**
   * Acquire a 10-minute soft lock on a plot (Layer 1 Soft Lock)
   */
  async acquireLock(plotId: string, dto: AcquireLockDto, session: any) {
    const reason = dto?.reason || 'book';
    if (reason === 'adjust') {
      if (session.role !== 'super_admin') {
        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'Only Super Admin can lock plots for Town Planning adjustment',
        });
      }
    } else if (
      session.role !== 'super_admin' &&
      !(session.permissions?.can_reserve && session.permissions?.can_book) &&
      !(session.permissions?.can_create_customer && session.permissions?.can_view_customers)
    ) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to lock plots for booking or reservation',
      });
    }

    await this.getPlotWithScopeCheck(plotId, session);

    const now = new Date();
    const lockExpiryWindowMs = 10 * 60 * 1000;
    const officerName = session.fullName || session.username || 'Admin';

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const expiryThreshold = new Date(now.getTime() - lockExpiryWindowMs);
      const updateResult = await tx.plot.updateMany({
        where: {
          id: plotId,
          isAdjustment: false,
          category: { not: 'amenity' },
          status: { notIn: [PlotStatus.booked, PlotStatus.allotted, PlotStatus.disputed] },
          AND: [
            {
              OR: [
                { lockReason: null },
                { lockReason: { not: 'booking_request_pending' } },
              ],
            },
            {
              OR: [
                { lockedBy: null },
                { lockedBy: session.adminId },
                { lockedAt: null },
                { lockedAt: { lt: expiryThreshold } },
              ],
            },
          ],
        },
        data: {
          lockedBy: session.adminId,
          lockedByName: officerName,
          lockedAt: now,
          lockReason: reason,
        },
      });

      if (updateResult.count === 0) {
        // Query current state to determine failure reason
        const currentPlot = await tx.plot.findUnique({ where: { id: plotId } });
        if (!currentPlot) {
          throw new NotFoundException({ error: 'PLOT_NOT_FOUND', message: 'Plot not found' });
        }
        if (currentPlot.isAdjustment) {
          throw new BadRequestException({
            error: 'PLOT_UNDER_ADJUSTMENT',
            message: 'Plot is currently under Town Planning adjustment',
          });
        }
        if (currentPlot.category === 'amenity') {
          throw new BadRequestException({
            error: 'AMENITY_NOT_SELLABLE',
            message: 'Amenity plots cannot be locked, reserved or booked',
          });
        }
        if (currentPlot.lockReason === 'booking_request_pending') {
          throw new ConflictException({
            error: 'BOOKING_REQUEST_PENDING',
            message: 'Booking request pending for this plot',
          });
        }
        if (currentPlot.status === PlotStatus.booked || currentPlot.status === PlotStatus.allotted || currentPlot.status === PlotStatus.disputed) {
          throw new ConflictException({
            error: 'PLOT_NOT_AVAILABLE',
            message: `Plot is ${currentPlot.status} and cannot be locked`,
          });
        }

        const holderName = currentPlot.lockedByName || 'Another Administrator';
        throw new ConflictException({
          error: 'LOCKED_BY_ANOTHER',
          message: `Plot is currently locked by ${holderName}`,
          lockedBy: currentPlot.lockedBy,
          lockedByName: holderName,
          lockedAt: currentPlot.lockedAt,
          lockReason: currentPlot.lockReason,
        });
      }

      const updatedPlot = (await tx.plot.findUnique({ where: { id: plotId } }))!;

      const audit = await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: officerName,
          actorRole: session.role,
          action: 'PLOT_LOCK_ACQUIRED',
          entityType: 'lock',
          entityId: plotId,
          details: `Admin ${officerName} acquired 10m ${reason} lock on ${updatedPlot.plotNumber}`,
          newValue: { lockedBy: session.adminId, lockedByName: officerName, lockedAt: now, lockReason: reason },
        },
      });

      return { updatedPlot, audit };
    });

    const lockToken = `lock-${plotId}-${session.adminId}-${now.getTime()}`;

    // Non-blocking notice push
    void this.realtime.broadcast(`block:${result.updatedPlot.blockId}`, 'PLOT_LOCKED', {
      plotId: result.updatedPlot.id,
      blockId: result.updatedPlot.blockId,
      lockReason: reason,
      lockedBy: session.adminId,
      lockedByName: officerName,
      lockedAt: now.toISOString(),
      status: result.updatedPlot.status,
    });

    return {
      ok: true,
      plot: {
        ...result.updatedPlot,
        lockedByName: officerName,
        lockedBy: session.adminId,
        lockedAt: now.toISOString(),
        lockReason: reason,
      },
      lockToken,
    };
  }

  /**
   * Release an acquired soft lock manually
   */
  async releaseLock(plotId: string, session: any) {
    const canRelease = session.role === 'super_admin' ||
      Boolean(session.permissions?.can_view_master_plan) ||
      Boolean(session.permissions?.can_create_customer && session.permissions?.can_view_customers);
    if (!canRelease) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to release locks',
      });
    }

    await this.getPlotWithScopeCheck(plotId, session);

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const plot = await tx.plot.findUnique({ where: { id: plotId } });
      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', message: 'Plot not found' });
      }

      if (plot.lockReason === 'booking_request_pending') {
        // Point 6: When sub-admin form closes after "Send Booking Request", return success quietly (no-op, lock kept)
        return {
          ok: true,
          message: 'Plot lock retained for pending booking request.',
          plot,
          lockKept: true,
        };
      }

      if (plot.lockedBy !== session.adminId && session.role !== 'super_admin') {
        throw new ForbiddenException({
          error: 'UNAUTHORIZED_RELEASE',
          message: 'Only the lock holder or a Super Admin can release this lock',
        });
      }

      const updatedPlot = await tx.plot.update({
        where: { id: plotId },
        data: {
          lockedBy: null,
          lockedByName: null,
          lockedAt: null,
          lockReason: null,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_LOCK_RELEASED',
          entityType: 'lock',
          entityId: plotId,
          details: `Lock released on ${plot.plotNumber}`,
        },
      });

      return { updatedPlot, lockKept: false };
    });

    if (result.lockKept) {
      return { ok: true, message: 'Plot lock retained for pending booking request.', plot: result.plot, lockKept: true };
    }

    const unPlot = result.updatedPlot!;
    void this.realtime.broadcast(`block:${unPlot.blockId}`, 'PLOT_UNLOCKED', {
      plotId: unPlot.id,
      blockId: unPlot.blockId,
      lockReason: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: unPlot.status,
    });

    return { ok: true, plot: unPlot };
  }

  /**
   * Reserve a plot with an admin-specified token fee (Layer 1 Soft Reservation)
   */
  async reservePlot(plotId: string, dto: ReservePlotDto, session: any) {
    const hasWrite = session.role === 'super_admin' || Boolean(
      session.permissions?.can_reserve &&
      session.permissions?.can_book
    );
    if (!hasWrite) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to reserve plots',
      });
    }

    await this.getPlotWithScopeCheck(plotId, session);

    // Pre-validate inputs & compute values OUTSIDE the database lock transaction
    const phoneDigits = dto.customerPhone ? dto.customerPhone.replace(/\D/g, '') : '';
    if (phoneDigits.length > 11) {
      throw new BadRequestException({
        error: 'INVALID_PHONE',
        message: 'Customer phone number cannot be greater than 11 digits.',
      });
    }

    const tokenFee = dto.tokenFee !== undefined ? Number(dto.tokenFee) : 5000;
    if (isNaN(tokenFee) || tokenFee < 5000) {
      throw new BadRequestException({
        error: 'INVALID_TOKEN_FEE',
        message: 'Minimum token fee is Rs 5,000.',
      });
    }

    const customerNameClean = dto.customerName ? dto.customerName.trim() : '';
    const customerPhoneClean = dto.customerPhone ? dto.customerPhone.trim() : '';
    const customerCityClean = dto.customerCity?.trim() || null;
    const customerEmailClean = dto.customerEmail?.trim() || null;
    const noteClean = dto.note?.trim() || null;
    const reservationId = `res-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const now = new Date();
    const lockExpiryWindowMs = 10 * 60 * 1000;
    // Enforce fixed 72-hour hold duration (3 days), ignoring client duration
    const validUntil = new Date(now.getTime() + 72 * 60 * 60 * 1000);

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // Set lock timeout to 2 seconds to avoid holding or waiting on locks indefinitely
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`);

      // 1. Concurrency Gate: Acquire row lock on plot
      const plots: any[] = await tx.$queryRaw`SELECT * FROM "Plot" WHERE id = ${plotId} FOR UPDATE`;
      const plot = plots[0];
      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', reason: 'PLOT_NOT_FOUND', message: 'Plot not found' });
      }

      const pendingBookingReq = await tx.bookingRequest.findFirst({
        where: { plotId, status: 'pending' },
      });
      if (plot.lockReason === 'booking_request_pending' || pendingBookingReq) {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'Booking request pending for this plot',
        });
      }

      if (plot.isAdjustment) {
        throw new BadRequestException({
          error: 'PLOT_UNDER_ADJUSTMENT',
          message: 'Plot is currently under Town Planning adjustment',
        });
      }

      if (plot.category === 'amenity') {
        throw new BadRequestException({
          error: 'AMENITY_NOT_SELLABLE',
          message: 'Amenity plots cannot be reserved or booked',
        });
      }

      if (plot.status !== PlotStatus.available) {
        throw new ConflictException({
          error: 'PLOT_NOT_AVAILABLE',
          reason: 'PLOT_NOT_AVAILABLE',
          message: `Plot is ${plot.status} and cannot be reserved`,
        });
      }

      // Enforce one person: check if any active reservation exists
      const existingRes = await tx.reservation.findFirst({
        where: {
          plotId: plot.id,
          status: ReservationStatus.active,
          validUntil: { gt: now },
        },
      });
      if (existingRes) {
        throw new ConflictException({
          error: 'ALREADY_RESERVED',
          message: 'Plot already has an active reservation',
        });
      }

      // Check if any live non-void booking exists
      const existingBooking = await tx.booking.findFirst({
        where: {
          plotId: plot.id,
          status: { not: 'void' },
        },
      });
      if (existingBooking) {
        throw new ConflictException({
          error: 'ALREADY_BOOKED',
          message: 'Plot already has a live booking',
        });
      }

      // Check if locked by another admin
      if (plot.lockedBy && plot.lockedBy !== session.adminId) {
        const lockedAtDate = plot.lockedAt ? new Date(plot.lockedAt) : null;
        if (lockedAtDate && now.getTime() - lockedAtDate.getTime() <= lockExpiryWindowMs) {
          throw new ConflictException({
            error: 'LOCKED_BY_ANOTHER',
            message: 'Plot is currently locked by another admin',
          });
        }
      }

      // 2. Conditional update on plot: guard against booked status
      await updatePlotStatus(tx, {
        plotId,
        fromStatus: plot.status,
        toStatus: PlotStatus.reserved,
        changedBy: session.adminId || session.username,
        source: 'reserve',
        plotData: {
          lockedBy: null,
          lockedByName: null,
          lockedAt: null,
          lockReason: null,
        },
      });

      const updatedPlot = {
        ...plot,
        status: PlotStatus.reserved,
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        lockReason: null,
      };

      // 3. Create Reservation record (allows multi-reservation queue per Doc 02 §4)
      const reservation = await tx.reservation.create({
        data: {
          id: reservationId,
          plotId: plot.id,
          customerName: customerNameClean,
          customerPhone: customerPhoneClean,
          customerCity: customerCityClean,
          customerEmail: customerEmailClean,
          tokenFee,
          validUntil,
          reservedByAdminId: session.adminId || session.username,
          reservedByAdminName: session.fullName || session.username,
          status: ReservationStatus.active,
          resolutionNote: noteClean,
          customerId: dto.customerId || null,
        },
      });

      // 4. Audit entry in exact same transaction
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_RESERVED',
          entityType: 'reservation',
          entityId: reservation.id,
          details: `Plot ${plot.plotNumber} reserved for ${reservation.customerName} (Token: PKR ${reservation.tokenFee.toLocaleString()})`,
        },
      });

      return { updatedPlot, reservation };
    });

    void this.realtime.broadcast(`block:${result.updatedPlot.blockId}`, 'PLOT_RESERVED', {
      plotId: result.updatedPlot.id,
      blockId: result.updatedPlot.blockId,
      lockReason: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: 'reserved',
    });

    return {
      ok: true,
      reservation: result.reservation,
      plot: result.updatedPlot,
    };
  }

  /**
   * Commit a Booking (Layer 2 Atomic Commit Guard)
   * Single-transaction commit for Plot status, Booking, PaymentRecords, SocietyDocuments, Reservations, AuditEntry.
   */
  async bookPlot(plotId: string, dto: BookPlotDto, session: any) {
    const t0 = Date.now();
    const hasWrite = session.role === 'super_admin' || Boolean(
      session.permissions?.can_reserve &&
      session.permissions?.can_book
    );
    if (!hasWrite) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to book plots',
      });
    }
    if (session.role !== 'super_admin') {
      await this.getPlotWithScopeCheck(plotId, session);
    }

    const now = new Date();
    const lockExpiryWindowMs = 10 * 60 * 1000;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const tTxStart = Date.now();

      // 1. Concurrency Gate & Scope Check: Acquire row lock and fetch plot in 1 single roundtrip
      const plots: any[] = await tx.$queryRaw`SELECT * FROM "Plot" WHERE id = ${plotId} FOR UPDATE`;
      const plot = plots[0];
      if (!plot) {
        throw new NotFoundException({ error: 'PLOT_NOT_FOUND', reason: 'PLOT_NOT_FOUND', message: 'Plot not found' });
      }

      // Check 2: Scope check - Verify admin has authority over the block
      if (session.role !== 'super_admin' && !session.assignedBlocks?.includes(plot.blockId)) {
        throw new ForbiddenException({
          error: 'OUT_OF_SCOPE',
          reason: 'OUT_OF_SCOPE',
          message: 'You do not have access to this block',
        });
      }

      const pendingBookingReq = await tx.bookingRequest.findFirst({
        where: { plotId, status: 'pending' },
      });
      if (plot.lockReason === 'booking_request_pending' || pendingBookingReq) {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'Booking request pending for this plot',
        });
      }

      if (plot.isAdjustment) {
        throw new BadRequestException({
          error: 'PLOT_UNDER_ADJUSTMENT',
          message: 'Plot is currently under Town Planning adjustment',
        });
      }

      if (plot.category === 'amenity') {
        throw new BadRequestException({
          error: 'AMENITY_NOT_SELLABLE',
          message: 'Amenity plots cannot be reserved or booked',
        });
      }

      if (plot.status === PlotStatus.booked || plot.status === PlotStatus.allotted) {
        throw new ConflictException({
          error: 'ALREADY_BOOKED',
          message: 'Plot is already booked or allotted',
        });
      }

      // Defense in depth (F-22): Verify no active Booking record exists for this plot
      const existingActiveBooking = await tx.booking.findFirst({
        where: {
          plotId: plot.id,
          status: { notIn: ['cancelled', 'void', 'rejected'] },
        },
        select: { id: true },
      });
      if (existingActiveBooking) {
        throw new ConflictException({
          error: 'ALREADY_BOOKED',
          message: `Plot is already booked (${existingActiveBooking.id})`,
        });
      }

      if (dto.reservationId) {
        const targetRes = await tx.reservation.findUnique({
          where: { id: dto.reservationId },
        });
        if (!targetRes || targetRes.status === ReservationStatus.expired || (targetRes.validUntil && new Date(targetRes.validUntil) <= now)) {
          throw new BadRequestException({
            error: 'RESERVATION_EXPIRED',
            message: 'This reservation has expired and cannot be moved to booked.',
          });
        }
      }

      if (plot.status === PlotStatus.reserved && !dto.reservationId) {
        throw new ConflictException({
          error: 'PLOT_RESERVED',
          message: 'Plot is currently reserved and cannot be booked directly. Resolve the reservation in Sort Reservations.',
        });
      }

      if (!dto.reservationId) {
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
            message: 'Plot is currently reserved and cannot be booked directly. Resolve the reservation in Sort Reservations.',
          });
        }
      }

      // Lock-ownership re-check (Exception 5.1 / Doc 10)
      if (plot.lockedBy && plot.lockedBy !== session.adminId) {
        const lockedAtDate = plot.lockedAt ? new Date(plot.lockedAt) : null;
        if (lockedAtDate && now.getTime() - lockedAtDate.getTime() <= lockExpiryWindowMs) {
          throw new ConflictException({
            error: 'LOCK_LOST',
            message: 'Plot lock has expired or belongs to another admin',
          });
        }
      }

      // 2. Resolve Customer inside tx (only reached if plot is valid, in-scope, and bookable)
      let customer: any = null;
      if (dto.customerId) {
        customer = await tx.customer.findUnique({ where: { id: dto.customerId } });
        if (!customer) {
          throw new NotFoundException({ error: 'CUSTOMER_NOT_FOUND', message: 'Specified customer not found' });
        }
        if (dto.customer?.city) {
          customer = await tx.customer.update({
            where: { id: customer.id },
            data: {
              city: dto.customer.city.trim(),
              mailingAddress: customer.mailingAddress || dto.customer.city.trim(),
            },
          });
        }
      } else if (dto.customer) {
        if (dto.customer.phone) {
          const phoneDigits = dto.customer.phone.replace(/\D/g, '');
          if (phoneDigits.length > 11) {
            throw new BadRequestException({
              error: 'INVALID_PHONE',
              message: 'Customer phone number cannot be greater than 11 digits.',
            });
          }
        }
        const cnicRegex = /^\d{5}-\d{7}-\d{1}$/;
        if (dto.customer.cnic && dto.customer.cnic !== 'Pending' && !cnicRegex.test(dto.customer.cnic)) {
          throw new BadRequestException({
            error: 'INVALID_CNIC',
            message: 'Customer CNIC must be exactly 13 digits in 00000-0000000-0 format.',
          });
        }
        if (dto.customer.nokCnic && !cnicRegex.test(dto.customer.nokCnic)) {
          throw new BadRequestException({
            error: 'INVALID_CNIC',
            message: 'Nominee CNIC must be exactly 13 digits in 00000-0000000-0 format.',
          });
        }

        // The same CNIC must not create a second member: check by CNIC first
        const cnicToFind = dto.customer.cnic && dto.customer.cnic !== 'Pending' ? dto.customer.cnic.trim() : null;
        if (cnicToFind) {
          customer = await tx.customer.findFirst({
            where: { cnic: { equals: cnicToFind, mode: 'insensitive' } },
          });
        }

        if (!customer) {
          customer = await tx.customer.findFirst({
            where: {
              OR: [
                { email: dto.customer.email.trim() },
                { phone: dto.customer.phone.trim() },
              ],
            },
          });
        }

        if (customer) {
          if (dto.customer.city) {
            customer = await tx.customer.update({
              where: { id: customer.id },
              data: {
                city: dto.customer.city.trim(),
                mailingAddress: customer.mailingAddress || dto.customer.city.trim(),
              },
            });
          }
        } else {
          const custId = `cust-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          customer = await tx.customer.create({
            data: {
              id: custId,
              membershipNo: `PV-M-${Math.floor(1000 + Math.random() * 9000)}`,
              fullName: dto.customer.fullName.trim(),
              fatherOrHusbandName: dto.customer.fatherOrHusbandName?.trim() || 'Pending Information',
              cnic: dto.customer.cnic?.trim() || 'Pending',
              email: dto.customer.email.trim(),
              phone: dto.customer.phone.trim(),
              city: dto.customer.city?.trim() || null,
              mailingAddress: dto.customer.mailingAddress?.trim() || dto.customer.city?.trim() || null,
              nokName: dto.customer.nokName?.trim() || null,
              nokCnic: dto.customer.nokCnic?.trim() || null,
              registrationStatus: 'minimal',
            },
          });
        }
      } else {
        throw new BadRequestException({
          error: 'CUSTOMER_REQUIRED',
          message: 'Either customerId or customer details must be provided',
        });
      }

      // Enforce One Person: Check for live non-void booking
      const existingBooking = await tx.booking.findFirst({
        where: { plotId: plot.id, status: { not: 'void' } },
      });
      if (existingBooking || plot.status === PlotStatus.booked || plot.status === PlotStatus.allotted) {
        throw new ConflictException({
          error: 'ALREADY_BOOKED',
          message: 'Plot already has an active booking',
        });
      }

      // Check for live reservation
      const liveRes = await tx.reservation.findFirst({
        where: {
          plotId: plot.id,
          status: ReservationStatus.active,
          validUntil: { gt: now },
        },
      });

      if (liveRes) {
        // Enforce one person: check if this reservation belongs to the same person
        const isSamePerson =
          (liveRes.customerId && liveRes.customerId === customer.id) ||
          (dto.reservationId && dto.reservationId === liveRes.id) ||
          (liveRes.customerPhone && customer.phone && liveRes.customerPhone.trim() === customer.phone.trim()) ||
          (liveRes.customerEmail && customer.email && liveRes.customerEmail.toLowerCase().trim() === customer.email.toLowerCase().trim());

        if (!isSamePerson) {
          throw new ConflictException({
            error: 'RESERVED_BY_ANOTHER',
            message: 'Plot is currently reserved by another customer',
          });
        }
      }

      if (plot.status === PlotStatus.disputed) {
        throw new ConflictException({
          error: 'PLOT_DISPUTED',
          message: 'Plot is currently disputed and cannot be booked',
        });
      }

      // 3. Atomic Conditional Update on Plot (Hold only: set status to booked, do not allot)
      const pType: PaymentType = dto.paymentType === 'one_time' ? PaymentType.one_time : PaymentType.installment;
      const targetPlotStatus = PlotStatus.booked;

      await updatePlotStatus(tx, {
        plotId,
        fromStatus: plot.status,
        toStatus: targetPlotStatus,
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

      const updatedPlot = {
        ...plot,
        status: targetPlotStatus,
        currentOwnerId: customer.id,
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        lockReason: null,
      };

      // 4. Compute Installment Plan & Validation
      const plotPriceNum = Number(plot.price);

      // Single Source of Truth Pricing: Master Plot.price is strictly authoritative. Any mismatched client price is rejected.
      if (dto.salePrice !== undefined && dto.salePrice !== null && Number(dto.salePrice) !== plotPriceNum) {
        throw new BadRequestException({
          error: 'PRICE_MISMATCH',
          message: `The plot price has changed or does not match authoritative master plot price (PKR ${plotPriceNum.toLocaleString()}). Please refresh the page to load the latest authoritative price.`,
        });
      }
      if (dto.installmentPlan?.totalPayment !== undefined && dto.installmentPlan?.totalPayment !== null && Number(dto.installmentPlan.totalPayment) !== plotPriceNum) {
        throw new BadRequestException({
          error: 'PRICE_MISMATCH',
          message: `The plot price has changed or does not match authoritative master plot price. Installment plan total payment (PKR ${Number(dto.installmentPlan.totalPayment).toLocaleString()}) does not match authoritative master plot price (PKR ${plotPriceNum.toLocaleString()}). Please refresh the page to load the latest authoritative price.`,
        });
      }

      let installmentPlanData: any = null;
      let schedule: any[] = [];

      if (pType === PaymentType.installment) {
        const plan = dto.installmentPlan;
        assertAuthorizedForCustomPercentages(session, plan?.downPaymentPercent, plan?.biannualPercent);

        const rawYears = plan?.planYears ?? plan?.years ?? (plan as any)?.totalYears ?? (dto as any)?.planYears ?? 1;
        const planYears = Number(rawYears);

        const downPaymentPercent = plan?.downPaymentPercent ?? STANDARD_INSTALLMENT_PLAN.DOWN_PAYMENT_PERCENT;
        const biannualPercent = plan?.biannualPercent ?? STANDARD_INSTALLMENT_PLAN.BIANNUAL_PERCENT;

        const scheduleResult = generateSchedule({
          plotPriceRupees: plotPriceNum,
          planYears,
          downPaymentPercent,
          biannualPercent,
          bookingDate: now,
          scheduleVersion: 2,
        });

        schedule = scheduleResult.rows;

        const downBp = Math.round(downPaymentPercent * 100);
        const biBp = Math.round(biannualPercent * 100);
        const possBp = 800;
        const monthlyBp = 10000 - downBp - biBp - possBp;

        installmentPlanData = {
          scheduleVersion: 2,
          planYears,
          totalPayment: plotPriceNum,
          downPaymentBp: downBp,
          biannualBp: biBp,
          possessionBp: possBp,
          monthlyBp,
          downpayment: schedule[0].amount,
          rowCount: scheduleResult.rowCount,
          monthlyInstallmentCount: scheduleResult.monthlyInstallmentCount,
          biannualInstallmentCount: scheduleResult.biannualInstallmentCount,
          numberOfInstallments: scheduleResult.numberOfInstallments,
        };
      }

      // 5. Create Booking
      const bookingId = `book-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

      const booking = await tx.booking.create({
        data: {
          id: bookingId,
          customerId: customer.id,
          plotId: plot.id,
          paymentType: pType,
          status: 'completed',
          registrationStatus: customer.registrationStatus || 'minimal',
          bookingDate: now,
          confirmationDate: now,
          createdByAdminId: session.adminId || session.username,
          installmentPlan: installmentPlanData,
        },
      });

      // 6. Generate Payment Records in batch via single createMany roundtrip
      const paymentsToCreate: any[] = [];

      if (pType === PaymentType.one_time) {
        paymentsToCreate.push({
          id: `pay-one-${bookingId}`,
          bookingId: booking.id,
          feeType: FeeType.plot_one_time,
          dueDate: now,
          amount: plotPriceNum,
          paidAmount: 0,
          status: PaymentStatus.pending,
        });
      } else {
        for (let i = 0; i < schedule.length; i++) {
          const item = schedule[i];
          paymentsToCreate.push({
            id: `pay-${item.feeType}-${bookingId}-${item.installmentNumber ?? i}`,
            bookingId: booking.id,
            feeType: item.feeType,
            installmentNumber: item.installmentNumber,
            dueDate: item.dueDate,
            amount: item.amount,
            paidAmount: item.paidAmount,
            status: item.status,
          });
        }
      }

      await tx.paymentRecord.createMany({ data: paymentsToCreate });

      // 7. Test-Only Failure Injection (Strictly gated: no-op outside test simulation environment)
      if (process.env.ENABLE_TEST_SIMULATIONS === 'true' && dto.simulateRollback) {
        throw new BadRequestException({
          error: 'SIMULATED_TRANSACTION_FAILURE_ON_DOCUMENT_STEP',
          message: 'Intentional transactional failure triggered at document generation step',
        });
      }

      // 8. Generate SocietyDocument records in batch via single createMany roundtrip
      const societyDocsToCreate: any[] = [
        {
          id: `doc-${bookingId}-1`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.booking_confirmation,
          fileName: `Booking_Confirmation_Plot_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-confirmation-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
        {
          id: `doc-${bookingId}-2`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.booking_agreement,
          fileName: `Allotment_Agreement_Plot_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/booking-agreement-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
        {
          id: `doc-${bookingId}-3`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.payment_receipt,
          fileName: `Full_Payment_Receipt_Plot_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/payment-receipt-${bookingId}.pdf`,
          fileSizeKb: 1420,
        },
      ];

      if (pType === PaymentType.installment) {
        societyDocsToCreate.push({
          id: `doc-${bookingId}-4`,
          customerId: customer.id,
          bookingId: booking.id,
          type: GeneratedDocType.installment_schedule,
          fileName: `Installment_Schedule_Plot_${plot.plotNumber}.pdf`,
          fileUrl: `/documents/installment-schedule-${bookingId}.pdf`,
          fileSizeKb: 1420,
        });
      }

      await tx.societyDocument.createMany({ data: societyDocsToCreate });

      // 9. Supersede active and confirmed reservations on that plot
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

      // 10. Audit entry for PLOT_BOOKED inside same transaction
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_BOOKED',
          entityType: 'booking',
          entityId: bookingId,
          details: `Committed booking ${bookingId} for plot ${plot.plotNumber} to ${customer.fullName}`,
          newValue: {
            plotId: plot.id,
            customerId: customer.id,
            bookingId,
            salePrice: plotPriceNum,
            paymentType: pType,
          },
        },
      });

      return {
        booking,
        plot: updatedPlot,
        customer,
        payments: paymentsToCreate,
        societyDocs: societyDocsToCreate,
      };
    });

    // Realtime Broadcast (non-blocking)
    void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_BOOKED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      lockReason: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: 'booked',
    });

    this.logger.log(`[bookPlot:${plotId}] Transaction completed and committed in ${Date.now() - t0}ms (booking: ${result.booking.id})`);

    return {
      ok: true,
      booking: result.booking,
      plot: result.plot,
      customer: result.customer,
    };
  }

  /**
   * Toggle Master Plan Adjustment (Town Planning Re-Survey Freeze) state on a plot.
   * Super Administrator exclusive capability.
   */
  async toggleAdjustment(plotId: string, dto: TogglePlotAdjustmentDto, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only Super Administrators have authority to modify Master Plan plot adjustments.',
      });
    }

    const now = new Date();

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      // 1. Pessimistic row lock to prevent race conditions with dispute, booking, or reservation
      const plotRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: PlotStatus;
          blockId: string;
          plotNumber: string;
          isAdjustment: boolean;
          category: string;
          lockReason: string | null;
          lockedBy: string | null;
          lockedByName: string | null;
        }>
      >`
        SELECT id, status, "blockId", "plotNumber", "isAdjustment", category, "lockReason", "lockedBy", "lockedByName"
        FROM "Plot"
        WHERE id = ${plotId}
        FOR UPDATE
      `;
      const plot = plotRows[0];
      if (!plot) {
        throw new NotFoundException({
          error: 'PLOT_NOT_FOUND',
          message: 'Plot not found in Master Plan.',
        });
      }

      if (plot.lockReason === 'booking_request_pending') {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'Cannot adjust plot with pending booking request.',
        });
      }

      if (dto.isAdjustment) {
        if (plot.status === PlotStatus.disputed) {
          throw new BadRequestException({
            error: 'PLOT_DISPUTED',
            message: `Plot ${plot.plotNumber} is currently marked as disputed and cannot be placed under adjustment.`,
          });
        }

        if (plot.category !== 'residential' && plot.category !== 'commercial') {
          throw new BadRequestException({
            error: 'INVALID_ADJUSTMENT_CATEGORY',
            message: 'Only residential and commercial plots can be put into adjustment.',
          });
        }

        if (plot.status === PlotStatus.reserved || plot.lockReason === 'reserve') {
          throw new BadRequestException({
            error: 'PLOT_RESERVED',
            message: 'Cannot place plot into adjustment while it is reserved.',
          });
        }

        const activeRes = await tx.reservation.findFirst({
          where: {
            plotId: plot.id,
            status: ReservationStatus.active,
            validUntil: { gt: now },
          },
        });

        if (activeRes) {
          throw new BadRequestException({
            error: 'PLOT_RESERVED',
            message: 'Cannot place plot into adjustment while it is reserved.',
          });
        }
      }

      const updatedPlot = await tx.plot.update({
        where: { id: plot.id },
        data: {
          isAdjustment: dto.isAdjustment,
          adjustmentReason: dto.isAdjustment ? (dto.reason?.trim() || 'Town Planning re-survey and boundary adjustment') : null,
          adjustmentDate: dto.isAdjustment ? now : null,
          adjustmentBy: dto.isAdjustment ? (session.fullName || session.username) : null,
          ...(dto.isAdjustment ? { lockedBy: null, lockedAt: null } : {}),
        },
      });

      const detailsMsg = dto.isAdjustment
        ? `Plot ${plot.plotNumber} (${plot.blockId}) placed under Administrative Adjustment / Re-Survey Freeze. Reason: ${updatedPlot.adjustmentReason}`
        : `Plot ${plot.plotNumber} (${plot.blockId}) released from Administrative Adjustment / Re-Survey Freeze`;

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_ADJUSTMENT_TOGGLED',
          entityType: 'plot',
          entityId: plot.id,
          details: detailsMsg,
          newValue: { isAdjustment: dto.isAdjustment, reason: updatedPlot.adjustmentReason },
        },
      });

      return { updatedPlot, plot };
    });

    void this.realtime.broadcast(`block:${result.plot.blockId}`, 'PLOT_ADJUSTMENT_TOGGLED', {
      plotId: result.plot.id,
      blockId: result.plot.blockId,
      lockReason: dto.isAdjustment ? 'adjust' : null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      status: result.updatedPlot.status,
    });

    await this.cache.invalidatePrefix('blocks:');

    return {
      ok: true,
      plot: result.updatedPlot,
      message: dto.isAdjustment
        ? `Plot ${result.plot.plotNumber} flagged for Master Plan Adjustment.`
        : `Plot ${result.plot.plotNumber} adjustment hold released.`,
    };
  }

  /**
   * POST /plots/:id/dispute
   * Super Admin marks plot as genuinely disputed.
   * Atomically preserves previous lifecycle status in PlotStatusHistory, locks out booking/reservation,
   * writes AuditEntry, invalidates block cache, and broadcasts realtime event.
   */
  async applyDispute(plotId: string, dto: ApplyPlotDisputeDto, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only Super Admin can apply a plot dispute',
      });
    }

    const trimmedReason = dto.reason?.trim();
    if (!trimmedReason) {
      throw new BadRequestException({
        error: 'INVALID_INPUT',
        message: 'A meaningful dispute reason is required',
      });
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      // 1. Pessimistic lock row to avoid race conditions with booking, reservation, or adjustment
      const plotRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: PlotStatus;
          blockId: string;
          plotNumber: string;
          isAdjustment: boolean;
          category: string;
          lockReason: string | null;
          lockedBy: string | null;
          lockedByName: string | null;
        }>
      >`
        SELECT id, status, "blockId", "plotNumber", "isAdjustment", category, "lockReason", "lockedBy", "lockedByName"
        FROM "Plot"
        WHERE id = ${plotId}
        FOR UPDATE
      `;
      const plot = plotRows[0];
      if (!plot) {
        throw new NotFoundException({
          error: 'PLOT_NOT_FOUND',
          message: 'Plot not found',
        });
      }

      if (plot.status === PlotStatus.disputed) {
        throw new ConflictException({
          error: 'ALREADY_DISPUTED',
          message: `Plot ${plot.plotNumber} is already marked as disputed`,
        });
      }

      if (plot.isAdjustment) {
        throw new BadRequestException({
          error: 'PLOT_UNDER_ADJUSTMENT',
          message: `Plot ${plot.plotNumber} is under Town Planning adjustment and cannot be disputed`,
        });
      }

      // 2. Concurrency-safe status update via updatePlotStatus
      const previousStatus = plot.status;
      const changedBy = session.adminId || session.username || 'super_admin';

      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: previousStatus,
        toStatus: PlotStatus.disputed,
        changedBy,
        reason: trimmedReason,
        source: 'dispute',
        plotData: {
          lockedBy: null,
          lockedByName: null,
          lockedAt: null,
          lockReason: null,
        },
      });

      // 3. Write immutable AuditEntry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || 'super_admin',
          actorName: session.fullName || session.username || 'Super Admin',
          actorRole: session.role || 'super_admin',
          action: 'PLOT_DISPUTE_APPLIED',
          entityType: 'plot',
          entityId: plot.id,
          details: `Genuine dispute applied to plot ${plot.plotNumber} (${plot.blockId}) from status ${previousStatus}. Reason: ${trimmedReason}`,
          oldValue: {
            status: previousStatus,
            lockedBy: plot.lockedBy,
            lockedByName: (plot as any).lockedByName || null,
            lockReason: plot.lockReason,
          },
          newValue: {
            status: PlotStatus.disputed,
            disputeReason: trimmedReason,
            lockedBy: null,
            lockReason: null,
          },
        },
      });

      // 4. Invalidate blocks cache
      await this.cache.invalidatePrefix('blocks:');

      // 5. Broadcast realtime event
      void this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_DISPUTED', {
        plotId: plot.id,
        blockId: plot.blockId,
        plotNumber: plot.plotNumber,
        status: 'disputed',
        disputeReason: trimmedReason,
        changedBy,
      });

      return {
        ok: true,
        plotId: plot.id,
        plotNumber: plot.plotNumber,
        status: PlotStatus.disputed,
        previousStatus,
        reason: trimmedReason,
        message: `Plot ${plot.plotNumber} marked as disputed successfully.`,
      };
    });
  }

  /**
   * POST /plots/:id/resolve-dispute
   * Super Admin resolves genuine plot dispute.
   * Restores exact preserved previous status from PlotStatusHistory,
   * validates reservation freshness, writes AuditEntry, invalidates blocks cache,
   * and broadcasts realtime event.
   */
  async resolveDispute(plotId: string, dto: ResolvePlotDisputeDto, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only Super Admin can resolve a plot dispute',
      });
    }

    const trimmedNote = dto.note?.trim();
    if (!trimmedNote) {
      throw new BadRequestException({
        error: 'INVALID_INPUT',
        message: 'A meaningful resolution note is required',
      });
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      // 1. Lock row
      const plotRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: PlotStatus;
          blockId: string;
          plotNumber: string;
        }>
      >`
        SELECT id, status, "blockId", "plotNumber"
        FROM "Plot"
        WHERE id = ${plotId}
        FOR UPDATE
      `;
      const plot = plotRows[0];
      if (!plot) {
        throw new NotFoundException({
          error: 'PLOT_NOT_FOUND',
          message: 'Plot not found',
        });
      }

      if (plot.status !== PlotStatus.disputed) {
        throw new BadRequestException({
          error: 'PLOT_NOT_DISPUTED',
          message: `Plot ${plot.plotNumber} is not currently marked as disputed (current status: ${plot.status})`,
        });
      }

      // 2. Find latest dispute history to retrieve fromStatus
      const latestDisputeHistory = await tx.plotStatusHistory.findFirst({
        where: {
          plotId: plot.id,
          toStatus: PlotStatus.disputed,
          source: 'dispute',
        },
        orderBy: { changedAt: 'desc' },
      });

      let restoredStatus: PlotStatus = PlotStatus.available;
      if (latestDisputeHistory?.fromStatus) {
        restoredStatus = latestDisputeHistory.fromStatus;
      }

      // 2. Check for active pending booking request
      const pendingRequest = await tx.bookingRequest.findFirst({
        where: { plotId: plot.id, status: 'pending' },
        include: { requestedByAdmin: true },
      });

      let plotLockData: {
        lockedBy: string | null;
        lockedByName: string | null;
        lockedAt: Date | null;
        lockReason: string | null;
      } = {
        lockedBy: null,
        lockedByName: null,
        lockedAt: null,
        lockReason: null,
      };

      if (pendingRequest) {
        // Crucially: never make a plot Available while a pending booking request still exists.
        // Preserve its request and lock workflow so Super Admin can review/approve/reject it.
        restoredStatus = pendingRequest.previousPlotStatus || PlotStatus.available;
        plotLockData = {
          lockedBy: pendingRequest.requestedByAdminId,
          lockedByName:
            pendingRequest.requestedByAdmin?.fullName ||
            pendingRequest.requestedByAdmin?.username ||
            'Officer',
          lockedAt: pendingRequest.createdAt,
          lockReason: 'booking_request_pending',
        };
      } else {
        // If previously reserved, verify if reservation is still active, non-expired, and non-conflicting
        if (restoredStatus === PlotStatus.reserved) {
          const now = new Date();
          const activeReservations = await tx.reservation.findMany({
            where: {
              plotId: plot.id,
              status: ReservationStatus.active,
              validUntil: { gt: now },
            },
          });
          if (activeReservations.length !== 1) {
            // If 0 active reservations (expired), or >1 (reservation conflict),
            // safely restore to available instead of restoring an invalid or conflicting reserved state
            restoredStatus = PlotStatus.available;
          }
        }
      }

      const changedBy = session.adminId || session.username || 'super_admin';

      // 3. Atomically update plot status and restore pending request lock if present (or clear stale locks)
      await updatePlotStatus(tx, {
        plotId: plot.id,
        fromStatus: PlotStatus.disputed,
        toStatus: restoredStatus,
        changedBy,
        reason: trimmedNote,
        source: 'dispute_resolved',
        plotData: plotLockData,
      });

      // 4. Write immutable AuditEntry
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.id || 'super_admin',
          actorName: session.fullName || session.username || 'Super Admin',
          actorRole: session.role || 'super_admin',
          action: 'PLOT_DISPUTE_RESOLVED',
          entityType: 'plot',
          entityId: plot.id,
          details: `Dispute resolved for plot ${plot.plotNumber} (${plot.blockId}). Restored to ${restoredStatus}${plotLockData.lockReason ? ` with lock [${plotLockData.lockReason}]` : ''}. Resolution note: ${trimmedNote}`,
          oldValue: { status: PlotStatus.disputed },
          newValue: {
            status: restoredStatus,
            resolutionNote: trimmedNote,
            lockedBy: plotLockData.lockedBy,
            lockReason: plotLockData.lockReason,
          },
        },
      });

      // 5. Invalidate blocks cache
      await this.cache.invalidatePrefix('blocks:');

      // 6. Broadcast realtime event
      void this.realtime.broadcast(`block:${plot.blockId}`, 'PLOT_DISPUTE_RESOLVED', {
        plotId: plot.id,
        blockId: plot.blockId,
        plotNumber: plot.plotNumber,
        status: restoredStatus,
        resolutionNote: trimmedNote,
        changedBy,
        lockReason: plotLockData.lockReason,
        lockedBy: plotLockData.lockedBy,
        lockedByName: plotLockData.lockedByName,
      });

      return {
        ok: true,
        plotId: plot.id,
        plotNumber: plot.plotNumber,
        status: restoredStatus,
        note: trimmedNote,
        message: `Plot ${plot.plotNumber} dispute resolved successfully. Restored to ${restoredStatus}.`,
      };
    });
  }

  /**
   * PATCH /plots/:id/price
   * Super Admin updates plot price.
   * Rejects with 409 Conflict if paid payment records exist for this plot in the ledger.
   * PaymentRecord.amount is NEVER touched.
   */
  async updatePlotPrice(plotId: string, dto: UpdatePlotPriceDto, session: any) {
    if (!dto.price || dto.price <= 0) {
      throw new BadRequestException({
        error: 'INVALID_PRICE',
        message: 'Price must be a positive number.',
      });
    }

    return this.prisma.withScopedSession(session, async (tx) => {
      const plot = await tx.plot.findUnique({
        where: { id: plotId },
        include: {
          bookings: {
            include: {
              payments: {
                select: {
                  id: true,
                  feeType: true,
                  paidAmount: true,
                  status: true,
                },
              },
            },
          },
        },
      });

      if (!plot) {
        throw new NotFoundException({
          error: 'PLOT_NOT_FOUND',
          message: 'Plot not found.',
        });
      }

      if (plot.lockReason === 'booking_request_pending') {
        throw new ConflictException({
          error: 'BOOKING_REQUEST_PENDING',
          message: 'Cannot update price of plot with pending booking request.',
        });
      }

      // F-20: Master plot pricing management is strictly reserved for Super Administrators.
      if (session.role !== 'super_admin') {
        throw new ForbiddenException({
          error: 'SUPER_ADMIN_REQUIRED',
          message: 'Only Super Administrators can adjust master plot pricing directly.',
        });
      }

      // Check if plot has paid plot payments
      const hasPaidPlotPayments = plot.bookings.some((b) =>
        b.payments.some(
          (p) =>
            p.status === 'paid' &&
            Number(p.paidAmount) > 0 &&
            ['plot_downpayment', 'plot_installment', 'plot_biannual', 'plot_possession', 'plot_one_time'].includes(p.feeType),
        ),
      );

      if (hasPaidPlotPayments) {
        throw new ConflictException({
          error: 'CANNOT_MODIFY_PRICE_WITH_PAID_RECORDS',
          message: 'Cannot change plot price because plot payments have already been recorded.',
        });
      }

      const oldPrice = Number(plot.price);
      const newPrice = Number(dto.price);
      if (isNaN(newPrice) || newPrice <= 0 || newPrice % 10 !== 0 || !Number.isInteger(newPrice)) {
        throw new BadRequestException({
          error: 'INVALID_PLOT_PRICE',
          message: 'Plot price must end in 0 (e.g. 2,500,000) and contain no decimals. Prices ending in 1 to 9 are not allowed.',
        });
      }

      const updatedPlot = await tx.plot.update({
        where: { id: plotId },
        data: {
          price: new Prisma.Decimal(newPrice),
        },
      });

      for (const booking of plot.bookings) {
        if (booking.installmentPlan) {
          const plan = booking.installmentPlan as any;
          const planYears = Number(plan.planYears || plan.years || 1);

          const isV2 = plan.scheduleVersion === 2;

          let schedule: any[] = [];
          let downpayment = 0;
          let scheduleRes: any = null;

          if (booking.paymentType === PaymentType.installment) {
            scheduleRes = generateSchedule({
              plotPriceRupees: newPrice,
              planYears,
              downPaymentBp: isV2 ? plan.downPaymentBp : undefined,
              biannualBp: isV2 ? plan.biannualBp : undefined,
              bookingDate: booking.bookingDate || new Date(),
              scheduleVersion: isV2 ? 2 : 1,
            });
            schedule = scheduleRes.rows;
            const downpaymentRow = schedule.find((s) => s.feeType === FeeType.plot_downpayment);
            downpayment = downpaymentRow ? downpaymentRow.amount : (schedule[0]?.amount || 0);
          } else {
            downpayment = newPrice;
          }

          const updatedPlan = isV2
            ? {
              ...plan,
              totalPayment: newPrice,
              downpayment,
              rowCount: scheduleRes.rowCount,
              monthlyInstallmentCount: scheduleRes.monthlyInstallmentCount,
              biannualInstallmentCount: scheduleRes.biannualInstallmentCount,
              numberOfInstallments: scheduleRes.numberOfInstallments,
            }
            : {
              ...plan,
              totalPayment: newPrice,
              downpayment,
              monthlyInstallmentCount: scheduleRes.monthlyInstallmentCount,
              biannualInstallmentCount: scheduleRes.biannualInstallmentCount,
              numberOfInstallments: scheduleRes.numberOfInstallments,
            };

          await tx.booking.update({
            where: { id: booking.id },
            data: {
              installmentPlan: updatedPlan,
            },
          });

          // Check if this booking had existing plot bills
          const existingPlotBills = (booking.payments || []).filter((p: any) =>
            ['plot_installment', 'plot_downpayment', 'plot_one_time', 'plot_biannual', 'plot_possession'].includes(p.feeType),
          );

          if (existingPlotBills.length > 0) {
            // Delete only unpaid plot bills
            await tx.paymentRecord.deleteMany({
              where: {
                bookingId: booking.id,
                feeType: { in: [FeeType.plot_installment, FeeType.plot_downpayment, FeeType.plot_one_time, FeeType.plot_biannual, FeeType.plot_possession] },
                paidAmount: 0,
                status: { not: PaymentStatus.paid },
              },
            });

            if (booking.paymentType === PaymentType.installment) {
              if (schedule.length === 0) {
                schedule = generateSchedule({
                  plotPriceRupees: newPrice,
                  planYears,
                  downPaymentBp: isV2 ? plan.downPaymentBp : undefined,
                  biannualBp: isV2 ? plan.biannualBp : undefined,
                  bookingDate: booking.bookingDate || new Date(),
                  scheduleVersion: isV2 ? 2 : 1,
                }).rows;
              }

              // Check if downpayment was already paid
              const existingPaidDown = existingPlotBills.find(
                (p: any) => p.feeType === 'plot_downpayment' && (p.paidAmount > 0 || p.status === 'paid'),
              );

              const billsToCreate: any[] = [];
              for (let i = 0; i < schedule.length; i++) {
                const item = schedule[i];
                if (item.feeType === FeeType.plot_downpayment && existingPaidDown) {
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
              }
            } else if (booking.paymentType === PaymentType.one_time) {
              await tx.paymentRecord.create({
                data: {
                  id: `pay-one-${booking.id}-${Date.now()}`,
                  bookingId: booking.id,
                  feeType: FeeType.plot_one_time,
                  dueDate: new Date(),
                  amount: newPrice,
                  paidAmount: 0,
                  status: PaymentStatus.pending,
                },
              });
            }
          }

        }
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'PLOT_PRICE_UPDATED',
          entityType: 'plot',
          entityId: plotId,
          details: `Updated price for plot ${plot.plotNumber} from PKR ${oldPrice.toLocaleString()} to PKR ${newPrice.toLocaleString()}`,
          oldValue: { price: oldPrice },
          newValue: {
            price: newPrice,
            difference: newPrice - oldPrice,
            reason: dto.reason || 'Master plot price updated',
            approver: session.fullName || session.username,
          },
        },
      });

      return {
        ok: true,
        plot: updatedPlot,
      };
    });
  }
}
