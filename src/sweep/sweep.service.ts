import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { updatePlotStatus } from '../plots/update-plot-status';

export interface SweepStatus {
  isRunning: boolean;
  totalSweepsRun: number;
  lastSweepTime: string | null;
  totalPlotLocksCleared: number;
  totalContentLocksCleared: number;
  totalReservationsExpired: number;
  intervalMs: number;
}

interface PendingSweepBroadcast {
  channel: string;
  event: string;
  payload: any;
}

@Injectable()
export class SweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SweepService.name);
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private totalSweepsRun = 0;
  private lastSweepTime: Date | null = null;
  private totalPlotLocksCleared = 0;
  private totalContentLocksCleared = 0;
  private totalReservationsExpired = 0;
  private readonly intervalMs = Number(process.env.SWEEP_INTERVAL_MS) || 30000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  async onModuleInit() {
    this.logger.log('Starting autonomous SweepService...');
    // 1. Run immediately on module initialization / server boot
    try {
      await this.runSweep();
    } catch (err) {
      this.logger.error('Startup sweep failed');
    }

    // 2. Schedule autonomous ticker every 30 seconds (configurable via SWEEP_INTERVAL_MS)
    this.timer = setInterval(async () => {
      try {
        await this.runSweep();
      } catch (err) {
        this.logger.error('Autonomous sweep cycle failed');
      }
    }, this.intervalMs);

    this.logger.log(`Autonomous SweepService scheduled every ${this.intervalMs}ms`);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.logger.log('SweepService stopped.');
    }
  }

  async runSweep(): Promise<{
    clearedPlotLocks: number;
    clearedContentLocks: number;
    expiredReservations: number;
  }> {
    if (this.isRunning) {
      return { clearedPlotLocks: 0, clearedContentLocks: 0, expiredReservations: 0 };
    }

    this.isRunning = true;
    const now = new Date();
    const plotLockExpiryThreshold = new Date(now.getTime() - 10 * 60 * 1000); // 10 minutes
    const contentLockExpiryThreshold = new Date(now.getTime() - 30 * 60 * 1000); // 30 minutes

    let clearedPlotLocks = 0;
    let clearedContentLocks = 0;
    let expiredReservations = 0;
    const pendingBroadcasts: PendingSweepBroadcast[] = [];

    // P2-02 & P2-03: Documented SYSTEM session used exclusively by daemon worker (source: 'sweep' required)
    const SYSTEM_SWEEP_SESSION = { role: 'system_sweep', adminId: 'sweep', source: 'sweep' };

    try {
      await this.prisma.withScopedSession(SYSTEM_SWEEP_SESSION, async (tx) => {
        // Pooler-safe advisory transaction lock: prevents concurrent sweeps across multiple backend replicas
        const lockRows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(882910) AS acquired
        `;
        if (!lockRows || !lockRows[0]?.acquired) {
          this.logger.debug('[SWEEP] Another backend instance is currently executing sweep (advisory xact lock busy). Skipping.');
          return;
        }

        // ── 1. Expire Plot Locks (> 10 minutes) ──
        const expiredPlots = await tx.plot.findMany({
          where: {
            lockedBy: { not: null },
            lockedAt: { lt: plotLockExpiryThreshold },
            OR: [
              { lockReason: null },
              { lockReason: { not: 'booking_request_pending' } },
            ],
          },
        });

        for (const plot of expiredPlots) {
          await tx.plot.update({
            where: { id: plot.id },
            data: {
              lockedBy: null,
              lockedByName: null,
              lockedAt: null,
              lockReason: null,
            },
          });

          await tx.auditEntry.create({
            data: {
              actorId: 'system',
              actorName: 'System Background Worker',
              actorRole: 'system',
              action: 'PLOT_LOCK_EXPIRED',
              entityType: 'Plot',
              entityId: plot.id,
              details: JSON.stringify({
                reason: 'Plot lock exceeded 10-minute validity threshold',
                plotNumber: plot.plotNumber,
                blockId: plot.blockId,
                previousLockedBy: plot.lockedBy,
                lockedAt: plot.lockedAt,
              }),
              oldValue: { lockedBy: plot.lockedBy, lockedAt: plot.lockedAt },
              newValue: { lockedBy: null, lockedAt: null },
            },
          });

          // Queue Realtime Broadcasts (dispatched post-commit)
          pendingBroadcasts.push({
            channel: 'plots',
            event: 'PLOT_UNLOCKED',
            payload: {
              plotId: plot.id,
              blockId: plot.blockId,
              plotNumber: plot.plotNumber,
              reason: 'LOCK_EXPIRED',
              unlockedAt: now.toISOString(),
            },
          });

          pendingBroadcasts.push({
            channel: `block:${plot.blockId}`,
            event: 'PLOT_UNLOCKED',
            payload: {
              plotId: plot.id,
              blockId: plot.blockId,
              plotNumber: plot.plotNumber,
              reason: 'LOCK_EXPIRED',
              unlockedAt: now.toISOString(),
            },
          });

          clearedPlotLocks++;
          this.logger.log(`[SWEEP] Cleared expired plot lock for Plot ${plot.plotNumber} (${plot.blockId})`);
        }

        // ── 2. Expire Content CMS Locks (> 30 minutes) ──
        const expiredContent = await tx.contentBlock.findMany({
          where: {
            lockedBy: { not: null },
            lockedAt: { lt: contentLockExpiryThreshold },
          },
        });

        for (const block of expiredContent) {
          await tx.contentBlock.update({
            where: { id: block.id },
            data: {
              lockedBy: null,
              lockedAt: null,
            },
          });

          await tx.auditEntry.create({
            data: {
              actorId: 'system',
              actorName: 'System Background Worker',
              actorRole: 'system',
              action: 'CONTENT_LOCK_EXPIRED',
              entityType: 'ContentBlock',
              entityId: block.id,
              details: JSON.stringify({
                reason: 'Content block lock exceeded 30-minute validity threshold',
                section: block.section,
                title: block.title,
                previousLockedBy: block.lockedBy,
                lockedAt: block.lockedAt,
              }),
              oldValue: { lockedBy: block.lockedBy, lockedAt: block.lockedAt },
              newValue: { lockedBy: null, lockedAt: null },
            },
          });

          // Queue Realtime Broadcast (dispatched post-commit)
          pendingBroadcasts.push({
            channel: 'content',
            event: 'CONTENT_UNLOCKED',
            payload: {
              blockId: block.id,
              section: block.section,
              title: block.title,
              reason: 'LOCK_EXPIRED',
              unlockedAt: now.toISOString(),
            },
          });

          clearedContentLocks++;
          this.logger.log(`[SWEEP] Cleared expired content lock for ${block.title} (${block.section})`);
        }

        // ── 3. Expire Active Reservations (validUntil < NOW) ──
        const expiredResList = await tx.reservation.findMany({
          where: {
            status: 'active',
            validUntil: { lt: now },
          },
          include: {
            plot: true,
          },
        });

        for (const res of expiredResList) {
          await tx.reservation.update({
            where: { id: res.id },
            data: { status: 'expired' },
          });

          await tx.auditEntry.create({
            data: {
              actorId: 'system',
              actorName: 'System Background Worker',
              actorRole: 'system',
              action: 'RESERVATION_EXPIRED',
              entityType: 'Reservation',
              entityId: res.id,
              details: JSON.stringify({
                reason: 'Reservation validity window expired',
                plotId: res.plotId,
                customerName: res.customerName,
                validUntil: res.validUntil,
              }),
              oldValue: { status: 'active', validUntil: res.validUntil },
              newValue: { status: 'expired' },
            },
          });

          // If plot is unbooked and no other active reservations, restore to available
          const otherActiveRes = await tx.reservation.count({
            where: {
              plotId: res.plotId,
              status: 'active',
              validUntil: { gte: now },
            },
          });

          const isBooked = await tx.booking.count({
            where: {
              plotId: res.plotId,
              status: 'active',
            },
          });

          const currentPlot = await tx.plot.findUnique({
            where: { id: res.plotId },
          });

          // P2-02: Ensure unbooked plots restore to available, but NEVER revert allotted or disputed plots, or plots with pending booking requests
          if (
            currentPlot &&
            !['booked', 'allotted', 'disputed'].includes(currentPlot.status) &&
            currentPlot.lockReason !== 'booking_request_pending' &&
            otherActiveRes === 0 &&
            isBooked === 0
          ) {
            await updatePlotStatus(tx, {
              plotId: res.plotId,
              fromStatus: 'reserved',
              toStatus: 'available',
              changedBy: 'system_sweep',
              source: 'expire',
            });

            pendingBroadcasts.push({
              channel: 'plots',
              event: 'PLOT_STATUS_CHANGED',
              payload: {
                plotId: res.plotId,
                status: 'available',
                reason: 'RESERVATION_EXPIRED',
              },
            });

            pendingBroadcasts.push({
              channel: `block:${currentPlot.blockId}`,
              event: 'PLOT_AVAILABLE',
              payload: {
                plotId: res.plotId,
                status: 'available',
                reason: 'RESERVATION_EXPIRED',
              },
            });
          }

          pendingBroadcasts.push({
            channel: 'reservations',
            event: 'RESERVATION_EXPIRED',
            payload: {
              reservationId: res.id,
              plotId: res.plotId,
              customerName: res.customerName,
              expiredAt: now.toISOString(),
            },
          });

          expiredReservations++;
          this.logger.log(`[SWEEP] Expired reservation ${res.id} for plot ${res.plotId}`);
        }
      });

      // ── 4. POST-COMMIT REALTIME BROADCAST DISPATCH ──
      // Runs outside the database transaction with individual failure isolation
      for (const item of pendingBroadcasts) {
        try {
          await this.realtime.broadcast(item.channel, item.event, item.payload);
        } catch (broadcastErr: any) {
          this.logger.warn(
            `[SWEEP] Post-commit broadcast failed for ${item.channel}:${item.event} - ${broadcastErr?.message || broadcastErr}`,
          );
        }
      }

      this.totalPlotLocksCleared += clearedPlotLocks;
      this.totalContentLocksCleared += clearedContentLocks;
      this.totalReservationsExpired += expiredReservations;
      this.lastSweepTime = now;
      this.totalSweepsRun++;
    } catch (error) {
      this.logger.error('Sweep execution encountered an error');
      throw error;
    } finally {
      this.isRunning = false;
    }

    return { clearedPlotLocks, clearedContentLocks, expiredReservations };
  }

  getStatus(): SweepStatus {
    return {
      isRunning: this.isRunning,
      totalSweepsRun: this.totalSweepsRun,
      lastSweepTime: this.lastSweepTime ? this.lastSweepTime.toISOString() : null,
      totalPlotLocksCleared: this.totalPlotLocksCleared,
      totalContentLocksCleared: this.totalContentLocksCleared,
      totalReservationsExpired: this.totalReservationsExpired,
      intervalMs: this.intervalMs,
    };
  }
}
