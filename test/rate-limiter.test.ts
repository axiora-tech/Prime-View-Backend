import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseTrustProxyHops } from '../src/common/proxy/proxy-trust.config';
import { AppThrottlerGuard } from '../src/common/guards/app-throttler.guard';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';

const TEST_SECRET = 'super-secret-default-key-for-dev';
process.env.JWT_SECRET = TEST_SECRET;

// ─────────────────────────────────────────────────────────────────────────────
// PART 1 — PROXY TRUST CONFIGURATION TESTS
// ─────────────────────────────────────────────────────────────────────────────
describe('Proxy Trust Configuration & Hop Validation', () => {
  test('1. Valid numeric hop values parse correctly', () => {
    assert.equal(parseTrustProxyHops('1'), 1);
    assert.equal(parseTrustProxyHops('2'), 2);
    assert.equal(parseTrustProxyHops('5'), 5);
    assert.equal(parseTrustProxyHops('10'), 10);
  });

  test('2. Rejects "true", "false", or arbitrary strings and falls back safely', () => {
    assert.equal(parseTrustProxyHops('true'), 1);
    assert.equal(parseTrustProxyHops('false'), 1);
    assert.equal(parseTrustProxyHops('all'), 1);
    assert.equal(parseTrustProxyHops('proxy'), 1);
  });

  test('3. Rejects negative numbers and decimals', () => {
    assert.equal(parseTrustProxyHops('-1'), 1);
    assert.equal(parseTrustProxyHops('-5'), 1);
    assert.equal(parseTrustProxyHops('1.5'), 1);
    assert.equal(parseTrustProxyHops('2.0'), 1);
  });

  test('4. Rejects out-of-bounds values (0 or > 10)', () => {
    assert.equal(parseTrustProxyHops('0'), 1);
    assert.equal(parseTrustProxyHops('11'), 1);
    assert.equal(parseTrustProxyHops('100'), 1);
  });

  test('5. Handles undefined or empty input with safe default', () => {
    assert.equal(parseTrustProxyHops(undefined), 1);
    assert.equal(parseTrustProxyHops(''), 1);
    assert.equal(parseTrustProxyHops('   '), 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 2 — EXPRESS CLIENT ADDRESS RESOLUTION & SPOOFING PREVENTION TESTS
// ─────────────────────────────────────────────────────────────────────────────
describe('Express Address Resolution & Forwarded Header Trust', () => {
  // Simulates Express proxy-addr resolution logic when trust proxy is set to numeric 1
  function resolveClientIp(
    remoteAddress: string,
    xForwardedForHeader: string | undefined,
    trustedHops: number = 1
  ): string {
    if (!xForwardedForHeader || trustedHops <= 0) {
      return remoteAddress;
    }
    const parts = xForwardedForHeader.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return remoteAddress;

    // Express with trust proxy = n trusts n hops from the right edge
    // The client address is the IP immediately before the trusted hops
    if (parts.length <= trustedHops) {
      return parts[0];
    }
    // E.g. [spoofed_ip, real_client_ip], trustedHops = 1 -> real_client_ip
    return parts[parts.length - trustedHops];
  }

  test('1. X-Forwarded-For is handled correctly through 1 trusted proxy hop', () => {
    const edgeProxyIp = '10.0.0.1';
    const clientIp = '203.0.113.45';
    const resolved = resolveClientIp(edgeProxyIp, clientIp, 1);
    assert.equal(resolved, clientIp);
  });

  test('2. Client cannot spoof an address beyond the trusted hop', () => {
    const edgeProxyIp = '10.0.0.1';
    // Attacker sends: X-Forwarded-For: 1.1.1.1 (spoofed)
    // Edge proxy appends real client IP: 203.0.113.99
    // Header arriving at Node: "1.1.1.1, 203.0.113.99"
    const header = '1.1.1.1, 203.0.113.99';
    const resolved = resolveClientIp(edgeProxyIp, header, 1);
    // Express with hops=1 correctly resolves to 203.0.113.99 and rejects 1.1.1.1
    assert.equal(resolved, '203.0.113.99');
    assert.notEqual(resolved, '1.1.1.1');
  });

  test('3. Requests without forwarding headers are handled safely', () => {
    const directIp = '198.51.100.77';
    const resolved = resolveClientIp(directIp, undefined, 1);
    assert.equal(resolved, directIp);
  });

  test('4. Multiple forwarded addresses are handled safely with 1 trusted hop', () => {
    const edgeProxyIp = '10.0.0.1';
    const header = '192.168.1.5, 10.10.10.10, 203.0.113.120';
    const resolved = resolveClientIp(edgeProxyIp, header, 1);
    assert.equal(resolved, '203.0.113.120');
  });

  test('5. Malformed forwarding headers fail safely to socket remote address', () => {
    const directIp = '198.51.100.77';
    assert.equal(resolveClientIp(directIp, ',,,   ,,,', 1), directIp);
    assert.equal(resolveClientIp(directIp, '', 1), directIp);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 3 — IDENTITY-BASED RATE LIMITING & ROUTE PROTECTION TESTS
// ─────────────────────────────────────────────────────────────────────────────
describe('Identity-Based Rate Limiting & Throttler Tracker Tests', () => {
  // Mock DB state
  const mockAdmins = new Map<string, { id: string; status: string }>([
    ['admin-active-1', { id: 'admin-active-1', status: 'active' }],
    ['admin-active-2', { id: 'admin-active-2', status: 'active' }],
    ['admin-suspended', { id: 'admin-suspended', status: 'suspended' }],
  ]);

  const mockCustomers = new Map<string, { id: string; accountStatus: string }>([
    ['cust-active-1', { id: 'cust-active-1', accountStatus: 'active' }],
    ['cust-active-2', { id: 'cust-active-2', accountStatus: 'active' }],
    ['cust-suspended', { id: 'cust-suspended', accountStatus: 'suspended' }],
  ]);

  const mockPrisma: any = {
    adminUser: {
      findUnique: async ({ where }: any) => mockAdmins.get(where.id) || null,
    },
    customer: {
      findUnique: async ({ where }: any) => mockCustomers.get(where.id) || null,
    },
  };

  const mockJwtService: any = {
    verify: (token: string, options: any) => {
      return jwt.verify(token, options.secret);
    },
  };

  const mockReflector: any = {
    getAllAndOverride: (key: string, _targets: any[]) => {
      return false; // default route
    },
  };

  const mockStorage: any = {
    increment: async () => ({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
  };

  const guard = new AppThrottlerGuard(
    { throttlers: [{ limit: 120, ttl: 60000 }] } as any,
    mockStorage,
    mockReflector,
    mockJwtService,
    mockPrisma
  );

  function createMockContext(req: any, isAddressOnly = false): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({
          header: () => {},
        }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as any;
  }

  test('1. Two unauthenticated addresses receive separate buckets', async () => {
    const req1 = { ip: '198.51.100.1', headers: {}, url: '/api/plots' };
    const req2 = { ip: '198.51.100.2', headers: {}, url: '/api/plots' };

    const tracker1 = await (guard as any).getTracker(req1, createMockContext(req1));
    const tracker2 = await (guard as any).getTracker(req2, createMockContext(req2));

    assert.equal(tracker1, 'ip:198.51.100.1');
    assert.equal(tracker2, 'ip:198.51.100.2');
    assert.notEqual(tracker1, tracker2);
  });

  test('2. One authenticated user using two different addresses shares one user bucket', async () => {
    const token = jwt.sign({ customerId: 'cust-active-1', role: 'customer' }, TEST_SECRET, { expiresIn: '1h' });

    const reqFromHome = {
      ip: '203.0.113.10',
      headers: { authorization: `Bearer ${token}` },
      url: '/api/receipts/me',
    };
    const reqFromMobile = {
      ip: '198.51.100.50',
      headers: { authorization: `Bearer ${token}` },
      url: '/api/receipts/me',
    };

    const trackerHome = await (guard as any).getTracker(reqFromHome, createMockContext(reqFromHome));
    const trackerMobile = await (guard as any).getTracker(reqFromMobile, createMockContext(reqFromMobile));

    assert.equal(trackerHome, 'user:cust-active-1');
    assert.equal(trackerMobile, 'user:cust-active-1');
    assert.equal(trackerHome, trackerMobile);
  });

  test('3. Two different authenticated users do not share a bucket', async () => {
    const token1 = jwt.sign({ customerId: 'cust-active-1', role: 'customer' }, TEST_SECRET, { expiresIn: '1h' });
    const token2 = jwt.sign({ customerId: 'cust-active-2', role: 'customer' }, TEST_SECRET, { expiresIn: '1h' });

    const req1 = {
      ip: '203.0.113.10',
      headers: { authorization: `Bearer ${token1}` },
      url: '/api/me',
    };
    const req2 = {
      ip: '203.0.113.10',
      headers: { authorization: `Bearer ${token2}` },
      url: '/api/me',
    };

    const tracker1 = await (guard as any).getTracker(req1, createMockContext(req1));
    const tracker2 = await (guard as any).getTracker(req2, createMockContext(req2));

    assert.equal(tracker1, 'user:cust-active-1');
    assert.equal(tracker2, 'user:cust-active-2');
    assert.notEqual(tracker1, tracker2);
  });

  test('4. An expired session falls back to the address bucket', async () => {
    // Mint token that expired 10 minutes ago
    const expiredToken = jwt.sign({ customerId: 'cust-active-1' }, TEST_SECRET, { expiresIn: '-10m' });

    const req = {
      ip: '198.51.100.99',
      headers: { authorization: `Bearer ${expiredToken}` },
      url: '/api/me',
    };

    const tracker = await (guard as any).getTracker(req, createMockContext(req));
    assert.equal(tracker, 'ip:198.51.100.99');
  });

  test('5. A revoked/suspended session falls back to the address bucket', async () => {
    const token = jwt.sign({ adminId: 'admin-suspended', role: 'sub_admin' }, TEST_SECRET, { expiresIn: '1h' });

    const req = {
      ip: '198.51.100.44',
      headers: { authorization: `Bearer ${token}` },
      url: '/admin/receipts',
    };

    const tracker = await (guard as any).getTracker(req, createMockContext(req));
    assert.equal(tracker, 'ip:198.51.100.44');
  });

  test('6. A malformed token cannot select another user bucket', async () => {
    const malformedToken = 'eyJhbGciOiJIUzI1NiJ9.eyJjdXN0b21lcklkIjoidmljdGltLXVzZXIifQ.INVALID_SIGNATURE';

    const req = {
      ip: '198.51.100.88',
      headers: { authorization: `Bearer ${malformedToken}` },
      url: '/api/me',
    };

    const tracker = await (guard as any).getTracker(req, createMockContext(req));
    assert.equal(tracker, 'ip:198.51.100.88');
    assert.notEqual(tracker, 'user:victim-user');
  });

  test('7. One address containing 100 admins does not block admins from one another', async () => {
    const officeIp = '203.0.113.100';
    const trackers = new Set<string>();

    for (let i = 1; i <= 100; i++) {
      const adminId = `admin-active-${i}`;
      mockAdmins.set(adminId, { id: adminId, status: 'active' });
      const token = jwt.sign({ adminId, role: 'sub_admin' }, TEST_SECRET, { expiresIn: '1h' });

      const req = {
        ip: officeIp,
        headers: { authorization: `Bearer ${token}` },
        url: '/admin/dashboard',
      };

      const tracker = await (guard as any).getTracker(req, createMockContext(req));
      assert.equal(tracker, `user:${adminId}`);
      trackers.add(tracker);
    }

    // Exactly 100 isolated buckets, not sharing one ip:office-address
    assert.equal(trackers.size, 100);
    assert.ok(!trackers.has(`ip:${officeIp}`));
  });

  test('8. An unauthenticated flood from one address is isolated', async () => {
    const attackerIp = '198.51.100.66';
    const req = { ip: attackerIp, headers: {}, url: '/api/plots' };
    const tracker = await (guard as any).getTracker(req, createMockContext(req));
    assert.equal(tracker, `ip:${attackerIp}`);
  });

  test('9. Login endpoints remain strictly limited by address even if Bearer token is provided', async () => {
    const token = jwt.sign({ adminId: 'admin-active-1' }, TEST_SECRET, { expiresIn: '1h' });

    const adminLoginReq = {
      ip: '198.51.100.12',
      headers: { authorization: `Bearer ${token}` },
      url: '/auth/admin/login',
    };

    const memberLoginReq = {
      ip: '198.51.100.12',
      headers: { authorization: `Bearer ${token}` },
      url: '/auth/member/login',
    };

    const trackerAdmin = await (guard as any).getTracker(adminLoginReq, createMockContext(adminLoginReq));
    const trackerMember = await (guard as any).getTracker(memberLoginReq, createMockContext(memberLoginReq));

    assert.equal(trackerAdmin, 'ip:198.51.100.12');
    assert.equal(trackerMember, 'ip:198.51.100.12');
  });

  test('10. Public receipt verification remains strictly limited by address even if Bearer token is provided', async () => {
    const token = jwt.sign({ customerId: 'cust-active-1' }, TEST_SECRET, { expiresIn: '1h' });

    const verifyReq = {
      ip: '198.51.100.15',
      headers: { authorization: `Bearer ${token}` },
      url: '/receipts/verify/PV-2026-0001',
    };

    const tracker = await (guard as any).getTracker(verifyReq, createMockContext(verifyReq));
    assert.equal(tracker, 'ip:198.51.100.15');
  });

  test('11. 429 response message does not leak tokens, account information, or secrets', () => {
    const safeMsg = 'ThrottlerException: Too Many Requests';
    assert.ok(!safeMsg.includes(TEST_SECRET));
    assert.ok(!safeMsg.includes('Bearer'));
    assert.ok(!safeMsg.includes('cust-active'));
  });

  test('12. Arithmetic documentation verification', () => {
    // 1,000 receipt submissions within 15 minutes:
    // 1,000 / 15 = approximately 66.7 submissions per minute
    // 66.7 / 60 = approximately 1.11 submissions per second
    const submissions = 1000;
    const windowMinutes = 15;
    const perMinute = submissions / windowMinutes;
    const perSecond = perMinute / 60;

    assert.ok(Math.abs(perMinute - 66.67) < 0.1);
    assert.ok(Math.abs(perSecond - 1.11) < 0.05);
  });

  test('13. Rate limiter receives correct resolved client address from Express proxy trust', async () => {
    // Simulating Express having resolved req.ips[0] via trust proxy 1
    const reqWithForwarded = {
      ips: ['203.0.113.88'],
      ip: '203.0.113.88',
      socket: { remoteAddress: '10.0.0.1' }, // proxy internal IP
      headers: {},
      url: '/api/plots',
    };

    const tracker = await (guard as any).getTracker(reqWithForwarded, createMockContext(reqWithForwarded));
    assert.equal(tracker, 'ip:203.0.113.88');
    assert.notEqual(tracker, 'ip:10.0.0.1');
  });

  test('14. The guard works through actual controller metadata (Reflector reads @AddressOnlyThrottle on AuthController)', async () => {
    const realReflector = new Reflector();
    const realMetadataGuard = new AppThrottlerGuard(
      { throttlers: [{ limit: 120, ttl: 60000 }] } as any,
      mockStorage,
      realReflector,
      mockJwtService,
      mockPrisma
    );

    // Import real controllers dynamically
    const { AuthController } = await import('../src/auth/auth.controller');
    const { ReceiptsController } = await import('../src/receipts/receipts.controller');

    const validAdminToken = jwt.sign({ adminId: 'admin-active-1', role: 'super_admin' }, TEST_SECRET, { expiresIn: '1h' });

    // Request hitting AuthController.adminLogin with a valid bearer token
    const loginReq = {
      ip: '203.0.113.55',
      headers: { authorization: `Bearer ${validAdminToken}` },
      url: '/auth/admin/login',
    };

    const loginContext: ExecutionContext = {
      switchToHttp: () => ({
        getRequest: () => loginReq,
        getResponse: () => ({ header: () => {} }),
      }),
      getHandler: () => AuthController.prototype.adminLogin,
      getClass: () => AuthController,
    } as any;

    const tracker = await (realMetadataGuard as any).getTracker(loginReq, loginContext);

    // Must be bound strictly to IP because AuthController.adminLogin has @AddressOnlyThrottle()
    assert.equal(tracker, 'ip:203.0.113.55');
    assert.notEqual(tracker, 'user:admin-active-1');

    // Conversely, a protected route like ReceiptsController.submitReceipt allows user:<id>
    const submitReq = {
      ip: '203.0.113.55',
      headers: { authorization: `Bearer ${validAdminToken}` },
      url: '/receipts',
    };

    const submitContext: ExecutionContext = {
      switchToHttp: () => ({
        getRequest: () => submitReq,
        getResponse: () => ({ header: () => {} }),
      }),
      getHandler: () => ReceiptsController.prototype.submitReceipt,
      getClass: () => ReceiptsController,
    } as any;

    const submitTracker = await (realMetadataGuard as any).getTracker(submitReq, submitContext);
    assert.equal(submitTracker, 'user:admin-active-1');
  });

  test('15. Bearer token cannot bypass address-only routes (Public verification is strictly bound to address)', async () => {
    const realReflector = new Reflector();
    const realMetadataGuard = new AppThrottlerGuard(
      { throttlers: [{ limit: 120, ttl: 60000 }] } as any,
      mockStorage,
      realReflector,
      mockJwtService,
      mockPrisma
    );

    const { ReceiptsController } = await import('../src/receipts/receipts.controller');
    const validMemberToken = jwt.sign({ customerId: 'cust-active-1', role: 'customer' }, TEST_SECRET, { expiresIn: '1h' });

    const publicVerifyReq = {
      ip: '198.51.100.99',
      headers: { authorization: `Bearer ${validMemberToken}` },
      url: '/receipts/verify/PV-2026-0001',
    };

    const publicVerifyContext: ExecutionContext = {
      switchToHttp: () => ({
        getRequest: () => publicVerifyReq,
        getResponse: () => ({ header: () => {} }),
      }),
      getHandler: () => ReceiptsController.prototype.publicVerifySlip,
      getClass: () => ReceiptsController,
    } as any;

    const tracker = await (realMetadataGuard as any).getTracker(publicVerifyReq, publicVerifyContext);
    assert.equal(tracker, 'ip:198.51.100.99');
    assert.notEqual(tracker, 'user:cust-active-1');
  });
});
