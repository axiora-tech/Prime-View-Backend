import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { HealthService } from '../src/health/health.service';

test('HealthService Liveness and Readiness Caching', async (t) => {
  let select1Calls = 0;
  const mockPrisma: any = {
    $queryRaw: async () => {
      select1Calls++;
      return [{ '?column?': 1 }];
    },
  };

  const service = new HealthService(mockPrisma);

  await t.test('1. checkLiveness makes 0 database queries', () => {
    select1Calls = 0;
    const live = service.checkLiveness();
    assert.strictEqual(select1Calls, 0, 'Liveness probe must execute 0 DB queries');
    assert.strictEqual(typeof live.uptime, 'number');
    assert.ok(live.status === 'healthy' || live.status === 'degraded');
  });

  await t.test('2. checkReadiness executes SELECT 1 and caches result for 15s', async () => {
    select1Calls = 0;
    const r1 = await service.checkReadiness();
    assert.strictEqual(select1Calls, 1, 'First readiness check should query database');
    assert.strictEqual(r1.cached, false);
    assert.strictEqual(r1.checks.database, 'pass');

    // Immediate second call should be served from cache
    const r2 = await service.checkReadiness();
    assert.strictEqual(select1Calls, 1, 'Second check within 15s must NOT execute query');
    assert.strictEqual(r2.cached, true);
    assert.strictEqual(r2.checks.database, 'pass');

    // Third call should also be cached
    const r3 = await service.checkReadiness();
    assert.strictEqual(select1Calls, 1, 'Third check within 15s must NOT execute query');
    assert.strictEqual(r3.cached, true);
  });
});
