import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { SweepService } from '../src/sweep/sweep.service';

describe('PERF-01: Sweep Transaction / Realtime Separation Test Suite', () => {

  function createMockDependencies() {
    const broadcastCalls: Array<{ channel: string; event: string; payload: any; timestamp: number }> = [];
    const dbOperations: Array<{ op: string; args: any; timestamp: number }> = [];
    let transactionCommitTimestamp = 0;
    let shouldTxRollback = false;
    let advisoryLockAcquired = true;
    let broadcastShouldFailOnChannel: string | null = null;

    const mockTx: any = {
      $queryRaw: async (query: any) => {
        dbOperations.push({ op: '$queryRaw', args: query, timestamp: Date.now() });
        return [{ acquired: advisoryLockAcquired }];
      },
      plot: {
        findMany: async (args: any) => {
          dbOperations.push({ op: 'plot.findMany', args, timestamp: Date.now() });
          return [
            {
              id: 'plot-1',
              plotNumber: 'P-101',
              blockId: 'royal',
              lockedBy: 'admin-1',
              lockedByName: 'Admin One',
              lockedAt: new Date(Date.now() - 15 * 60 * 1000),
              lockReason: null,
            },
          ];
        },
        update: async (args: any) => {
          if (shouldTxRollback) {
            throw new Error('SIMULATED_DB_ROLLBACK_ERROR');
          }
          dbOperations.push({ op: 'plot.update', args, timestamp: Date.now() });
          return { id: args.where.id, ...args.data };
        },
        updateMany: async (args: any) => {
          dbOperations.push({ op: 'plot.updateMany', args, timestamp: Date.now() });
          return { count: 1 };
        },
        findUnique: async (args: any) => {
          dbOperations.push({ op: 'plot.findUnique', args, timestamp: Date.now() });
          return {
            id: 'plot-res-1',
            plotNumber: 'P-202',
            blockId: 'royal',
            status: 'reserved',
            lockReason: null,
          };
        },
      },
      contentBlock: {
        findMany: async (args: any) => {
          dbOperations.push({ op: 'contentBlock.findMany', args, timestamp: Date.now() });
          return [
            {
              id: 'content-1',
              section: 'hero',
              title: 'Hero Banner',
              lockedBy: 'admin-2',
              lockedAt: new Date(Date.now() - 35 * 60 * 1000),
            },
          ];
        },
        update: async (args: any) => {
          dbOperations.push({ op: 'contentBlock.update', args, timestamp: Date.now() });
          return { id: args.where.id, ...args.data };
        },
      },
      reservation: {
        findMany: async (args: any) => {
          dbOperations.push({ op: 'reservation.findMany', args, timestamp: Date.now() });
          return [
            {
              id: 'res-1',
              plotId: 'plot-res-1',
              customerName: 'John Doe',
              validUntil: new Date(Date.now() - 5000),
              status: 'active',
              plot: {
                id: 'plot-res-1',
                plotNumber: 'P-202',
                blockId: 'royal',
                status: 'reserved',
              },
            },
          ];
        },
        update: async (args: any) => {
          dbOperations.push({ op: 'reservation.update', args, timestamp: Date.now() });
          return { id: args.where.id, ...args.data };
        },
        count: async (args: any) => {
          dbOperations.push({ op: 'reservation.count', args, timestamp: Date.now() });
          return 0; // No other active reservations
        },
      },
      booking: {
        count: async (args: any) => {
          dbOperations.push({ op: 'booking.count', args, timestamp: Date.now() });
          return 0; // No bookings
        },
      },
      auditEntry: {
        create: async (args: any) => {
          dbOperations.push({ op: 'auditEntry.create', args, timestamp: Date.now() });
          return { id: 'audit-1' };
        },
      },
      plotStatusHistory: {
        create: async (args: any) => {
          dbOperations.push({ op: 'plotStatusHistory.create', args, timestamp: Date.now() });
          return { id: 'psh-1' };
        },
      },
    };

    const mockPrisma: any = {
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        // Run transactional callback
        const result = await callback(mockTx);
        // Record commit timestamp AFTER callback finishes successfully
        transactionCommitTimestamp = Date.now();
        return result;
      },
    };

    const mockRealtime: any = {
      broadcast: async (channel: string, event: string, payload: any) => {
        if (broadcastShouldFailOnChannel && channel === broadcastShouldFailOnChannel) {
          throw new Error(`MOCK_BROADCAST_FAILURE_ON_${channel}`);
        }
        broadcastCalls.push({
          channel,
          event,
          payload,
          timestamp: Date.now(),
        });
      },
    };

    return {
      mockPrisma,
      mockRealtime,
      mockTx,
      broadcastCalls,
      dbOperations,
      setRollback: (v: boolean) => { shouldTxRollback = v; },
      setAdvisoryLock: (v: boolean) => { advisoryLockAcquired = v; },
      setBroadcastFailure: (ch: string | null) => { broadcastShouldFailOnChannel = ch; },
      getCommitTimestamp: () => transactionCommitTimestamp,
    };
  }

  test('1. No broadcast is invoked before the transaction successfully commits', async () => {
    const deps = createMockDependencies();
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    const result = await sweepService.runSweep();

    assert.equal(result.clearedPlotLocks, 1);
    assert.equal(result.clearedContentLocks, 1);
    assert.equal(result.expiredReservations, 1);

    const commitTs = deps.getCommitTimestamp();
    assert.ok(commitTs > 0, 'Transaction must have committed');

    assert.ok(deps.broadcastCalls.length > 0, 'Expected broadcasts');
    for (const call of deps.broadcastCalls) {
      assert.ok(
        call.timestamp >= commitTs,
        `Broadcast on ${call.channel}:${call.event} occurred at ${call.timestamp}, which is before commit ${commitTs}`,
      );
    }
  });

  test('2. A transaction rollback results in zero broadcasts', async () => {
    const deps = createMockDependencies();
    deps.setRollback(true); // forces tx.plot.update to throw
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    await assert.rejects(
      async () => {
        await sweepService.runSweep();
      },
      { message: 'SIMULATED_DB_ROLLBACK_ERROR' },
    );

    assert.equal(
      deps.broadcastCalls.length,
      0,
      'Zero broadcasts must be dispatched when transaction rolls back',
    );
  });

  test('3. All six expected broadcasts in the documented scenario are dispatched with exact payloads and FIFO order', async () => {
    const deps = createMockDependencies();
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    await sweepService.runSweep();

    // 1 expired plot (2 broadcasts) + 1 expired content block (1 broadcast) + 1 expired reservation restoring plot (3 broadcasts) = 6 total
    assert.equal(deps.broadcastCalls.length, 6, 'Exactly 6 broadcasts must be dispatched');

    // 1. Plot unlock global
    assert.equal(deps.broadcastCalls[0].channel, 'plots');
    assert.equal(deps.broadcastCalls[0].event, 'PLOT_UNLOCKED');
    assert.equal(deps.broadcastCalls[0].payload.plotId, 'plot-1');
    assert.equal(deps.broadcastCalls[0].payload.blockId, 'royal');
    assert.equal(deps.broadcastCalls[0].payload.plotNumber, 'P-101');
    assert.equal(deps.broadcastCalls[0].payload.reason, 'LOCK_EXPIRED');

    // 2. Plot unlock block-scoped
    assert.equal(deps.broadcastCalls[1].channel, 'block:royal');
    assert.equal(deps.broadcastCalls[1].event, 'PLOT_UNLOCKED');
    assert.equal(deps.broadcastCalls[1].payload.plotId, 'plot-1');

    // 3. Content unlock
    assert.equal(deps.broadcastCalls[2].channel, 'content');
    assert.equal(deps.broadcastCalls[2].event, 'CONTENT_UNLOCKED');
    assert.equal(deps.broadcastCalls[2].payload.blockId, 'content-1');
    assert.equal(deps.broadcastCalls[2].payload.section, 'hero');
    assert.equal(deps.broadcastCalls[2].payload.title, 'Hero Banner');

    // 4. Plot status changed (restored)
    assert.equal(deps.broadcastCalls[3].channel, 'plots');
    assert.equal(deps.broadcastCalls[3].event, 'PLOT_STATUS_CHANGED');
    assert.equal(deps.broadcastCalls[3].payload.plotId, 'plot-res-1');
    assert.equal(deps.broadcastCalls[3].payload.status, 'available');
    assert.equal(deps.broadcastCalls[3].payload.reason, 'RESERVATION_EXPIRED');

    // 5. Block plot available
    assert.equal(deps.broadcastCalls[4].channel, 'block:royal');
    assert.equal(deps.broadcastCalls[4].event, 'PLOT_AVAILABLE');
    assert.equal(deps.broadcastCalls[4].payload.plotId, 'plot-res-1');
    assert.equal(deps.broadcastCalls[4].payload.status, 'available');

    // 6. Reservation expired
    assert.equal(deps.broadcastCalls[5].channel, 'reservations');
    assert.equal(deps.broadcastCalls[5].event, 'RESERVATION_EXPIRED');
    assert.equal(deps.broadcastCalls[5].payload.reservationId, 'res-1');
    assert.equal(deps.broadcastCalls[5].payload.plotId, 'plot-res-1');
    assert.equal(deps.broadcastCalls[5].payload.customerName, 'John Doe');
  });

  test('4. One failed broadcast does not prevent subsequent broadcasts', async () => {
    const deps = createMockDependencies();
    // Fail only the 'plots' channel broadcast
    deps.setBroadcastFailure('plots');
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    const result = await sweepService.runSweep();

    assert.equal(result.clearedPlotLocks, 1);
    assert.equal(result.clearedContentLocks, 1);
    assert.equal(result.expiredReservations, 1);

    // Broadcasts for 'block:royal', 'content', and 'reservations' must still have succeeded
    const successfulChannels = deps.broadcastCalls.map((c) => c.channel);
    assert.ok(successfulChannels.includes('block:royal'), 'Must still broadcast to block:royal');
    assert.ok(successfulChannels.includes('content'), 'Must still broadcast to content');
    assert.ok(successfulChannels.includes('reservations'), 'Must still broadcast to reservations');
  });

  test('5. Advisory-lock contention results in zero mutations and zero broadcasts', async () => {
    const deps = createMockDependencies();
    deps.setAdvisoryLock(false); // pg_try_advisory_xact_lock returns acquired: false
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    const result = await sweepService.runSweep();

    assert.deepEqual(result, {
      clearedPlotLocks: 0,
      clearedContentLocks: 0,
      expiredReservations: 0,
    });
    assert.equal(deps.broadcastCalls.length, 0, 'Zero broadcasts when advisory lock is busy');
    // Only the $queryRaw for advisory lock was run
    assert.equal(deps.dbOperations.length, 1);
    assert.equal(deps.dbOperations[0].op, '$queryRaw');
  });

  test('6. booking_request_pending locks remain protected and are never expired', async () => {
    const deps = createMockDependencies();
    let queryWhereClause: any = null;
    deps.mockTx.plot.findMany = async (args: any) => {
      queryWhereClause = args.where;
      return [];
    };
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    await sweepService.runSweep();

    assert.ok(queryWhereClause, 'plot.findMany was called');
    assert.deepEqual(queryWhereClause.OR, [
      { lockReason: null },
      { lockReason: { not: 'booking_request_pending' } },
    ]);
  });

  test('7. Reservation restoration safeguards remain intact (unbooked plots only)', async () => {
    const deps = createMockDependencies();
    // Simulate active booking on plot
    deps.mockTx.booking.count = async () => 1;
    let plotStatusUpdated = false;
    deps.mockTx.plot.updateMany = async () => {
      plotStatusUpdated = true;
      return { count: 1 };
    };

    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);
    await sweepService.runSweep();

    assert.equal(plotStatusUpdated, false, 'Plot status must not be restored if active booking exists');
    // Events should include PLOT_UNLOCKED (x2), CONTENT_UNLOCKED (x1), RESERVATION_EXPIRED (x1) = 4 events (NO PLOT_STATUS_CHANGED, NO PLOT_AVAILABLE)
    const eventNames = deps.broadcastCalls.map((c) => c.event);
    assert.ok(!eventNames.includes('PLOT_STATUS_CHANGED'), 'PLOT_STATUS_CHANGED must not be broadcast');
    assert.ok(!eventNames.includes('PLOT_AVAILABLE'), 'PLOT_AVAILABLE must not be broadcast');
    assert.ok(eventNames.includes('RESERVATION_EXPIRED'), 'RESERVATION_EXPIRED must still be broadcast');
  });

  test('8. isRunning guard is reset in finally block even after errors', async () => {
    const deps = createMockDependencies();
    deps.setRollback(true);
    const sweepService = new SweepService(deps.mockPrisma, deps.mockRealtime);

    try {
      await sweepService.runSweep();
    } catch {
      // expected
    }

    const status = sweepService.getStatus();
    assert.equal(status.isRunning, false, 'isRunning must be false after failed sweep');
  });
});

