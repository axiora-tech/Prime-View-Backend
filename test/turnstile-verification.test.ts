import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { TurnstileService } from '../src/auth/turnstile.service';
import { AuthController } from '../src/auth/auth.controller';
import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';

// Setup environment for testing
process.env.TURNSTILE_SECRET_KEY = '0x4AAAAAAF5lBLdkNoPcWGIsDEFGct79PxI';

describe('Cloudflare Turnstile Verification & Member Authentication Protection Suite', () => {
  const originalFetch = globalThis.fetch;
  const originalEnforce = process.env.TURNSTILE_ENFORCE;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env.TURNSTILE_ENFORCE = originalEnforce;
    process.env.NODE_ENV = originalNodeEnv;
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Core API Verification Unit Tests (TurnstileService.verifyToken)
  // ──────────────────────────────────────────────────────────────────────────

  test('1. TurnstileService: Rejects missing or whitespace-only token without calling Cloudflare', async () => {
    const service = new TurnstileService();
    await assert.rejects(
      async () => service.verifyToken(''),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /token is required/i);
        return true;
      },
    );

    await assert.rejects(
      async () => service.verifyToken('   '),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /token is required/i);
        return true;
      },
    );
  });

  test('2. TurnstileService: Successfully validates token with valid Cloudflare response', async () => {
    const service = new TurnstileService();
    let interceptedBody = '';
    globalThis.fetch = async (url: any, init: any) => {
      interceptedBody = init?.body || '';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          challenge_ts: new Date().toISOString(),
          hostname: 'localhost',
        }),
      } as any;
    };

    const res = await service.verifyToken('valid-token-123', '203.0.113.195');
    assert.equal(res.success, true);
    assert(interceptedBody.includes('response=valid-token-123'));
    assert(interceptedBody.includes('remoteip=203.0.113.195'));
    assert(interceptedBody.includes('secret=0x4AAAAAAF5lBLdkNoPcWGIsDEFGct79PxI'));
  });

  test('3. TurnstileService: Omits remoteip when client IP is not provided or empty', async () => {
    const service = new TurnstileService();
    let interceptedBody = '';
    globalThis.fetch = async (url: any, init: any) => {
      interceptedBody = init?.body || '';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          challenge_ts: new Date().toISOString(),
          hostname: 'localhost',
        }),
      } as any;
    };

    const res = await service.verifyToken('valid-token-123');
    assert.equal(res.success, true);
    assert(!interceptedBody.includes('remoteip='));
  });

  test('4. TurnstileService: Rejects invalid Turnstile token', async () => {
    const service = new TurnstileService();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        'error-codes': ['invalid-input-response'],
      }),
    } as any);

    await assert.rejects(
      async () => service.verifyToken('bad-token'),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /Invalid security verification token/i);
        return true;
      },
    );
  });

  test('5. TurnstileService: Rejects expired or already-used token', async () => {
    const service = new TurnstileService();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        'error-codes': ['timeout-or-duplicate'],
      }),
    } as any);

    await assert.rejects(
      async () => service.verifyToken('used-token'),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /expired or was already used/i);
        return true;
      },
    );
  });

  test('6. TurnstileService: Handles Cloudflare API timeout safely with 503', async () => {
    const service = new TurnstileService();
    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };

    await assert.rejects(
      async () => service.verifyToken('timeout-token'),
      (err: any) => {
        assert(err instanceof HttpException);
        assert.equal(err.getStatus(), HttpStatus.SERVICE_UNAVAILABLE);
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
  });

  test('7. TurnstileService: Handles Cloudflare 500/502 network outage safely with 503', async () => {
    const service = new TurnstileService();
    globalThis.fetch = async () => ({
      ok: false,
      status: 502,
      json: async () => ({}),
    } as any);

    await assert.rejects(
      async () => service.verifyToken('server-err-token'),
      (err: any) => {
        assert(err instanceof HttpException);
        assert.equal(err.getStatus(), HttpStatus.SERVICE_UNAVAILABLE);
        assert.match(err.message, /temporarily unavailable/i);
        return true;
      },
    );
  });

  test('8. TurnstileService: Enforces production hostname whitelist strictly (primeview.pk, www.primeview.pk)', async () => {
    const service = new TurnstileService();
    process.env.NODE_ENV = 'production';

    // 8a. Disallowed hostname in production
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        challenge_ts: new Date().toISOString(),
        hostname: 'attacker-site.com',
      }),
    } as any);

    await assert.rejects(
      async () => service.verifyToken('token-prod-attacker'),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /origin mismatch/i);
        return true;
      },
    );

    // 8b. Approved domain: primeview.pk
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        challenge_ts: new Date().toISOString(),
        hostname: 'primeview.pk',
      }),
    } as any);

    const res1 = await service.verifyToken('token-prod-primeview');
    assert.equal(res1.success, true);

    // 8c. Approved domain: www.primeview.pk
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        challenge_ts: new Date().toISOString(),
        hostname: 'www.primeview.pk',
      }),
    } as any);

    const res2 = await service.verifyToken('token-prod-www');
    assert.equal(res2.success, true);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. TURNSTILE_ENFORCE Safety Switch Unit Tests
  // ──────────────────────────────────────────────────────────────────────────

  test('9. Safety Switch Defaults: TURNSTILE_ENFORCE defaults to false when absent, empty, or false', () => {
    const service = new TurnstileService();

    delete process.env.TURNSTILE_ENFORCE;
    assert.equal(service.isEnforced(), false, 'Should default to false when unset');

    process.env.TURNSTILE_ENFORCE = '';
    assert.equal(service.isEnforced(), false, 'Should default to false when empty string');

    process.env.TURNSTILE_ENFORCE = 'false';
    assert.equal(service.isEnforced(), false, 'Should be false when set to "false"');

    process.env.TURNSTILE_ENFORCE = '0';
    assert.equal(service.isEnforced(), false, 'Should be false when set to "0"');

    process.env.TURNSTILE_ENFORCE = 'true';
    assert.equal(service.isEnforced(), true, 'Should be true when set to "true"');

    process.env.TURNSTILE_ENFORCE = ' TRUE ';
    assert.equal(service.isEnforced(), true, 'Should be true when set to " TRUE "');
  });

  test('10. Safety Switch OFF (TURNSTILE_ENFORCE=false): Missing token does not throw and allows login', async () => {
    process.env.TURNSTILE_ENFORCE = 'false';
    const service = new TurnstileService();

    const res1 = await service.validateMemberLogin(undefined);
    assert.deepEqual(res1, { verified: false, enforced: false });

    const res2 = await service.validateMemberLogin('');
    assert.deepEqual(res2, { verified: false, enforced: false });
  });

  test('11. Safety Switch OFF (TURNSTILE_ENFORCE=false): Invalid or failed token does not throw and allows login', async () => {
    process.env.TURNSTILE_ENFORCE = 'false';
    const service = new TurnstileService();

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        'error-codes': ['invalid-input-response'],
      }),
    } as any);

    const res = await service.validateMemberLogin('invalid-token');
    assert.deepEqual(res, { verified: false, enforced: false });
  });

  test('12. Safety Switch OFF (TURNSTILE_ENFORCE=false): Cloudflare timeout/outage does not throw and allows login', async () => {
    process.env.TURNSTILE_ENFORCE = 'false';
    const service = new TurnstileService();

    globalThis.fetch = async () => {
      const err = new Error('Timeout');
      err.name = 'AbortError';
      throw err;
    };

    const res = await service.validateMemberLogin('timeout-token');
    assert.deepEqual(res, { verified: false, enforced: false });
  });

  test('13. Safety Switch OFF (TURNSTILE_ENFORCE=false): Valid token returns verified=true without throwing', async () => {
    process.env.TURNSTILE_ENFORCE = 'false';
    const service = new TurnstileService();

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        challenge_ts: new Date().toISOString(),
        hostname: 'localhost',
      }),
    } as any);

    const res = await service.validateMemberLogin('good-token', '192.0.2.1');
    assert.deepEqual(res, { verified: true, enforced: false });
  });

  test('14. Safety Switch ON (TURNSTILE_ENFORCE=true): Missing token throws BadRequestException', async () => {
    process.env.TURNSTILE_ENFORCE = 'true';
    const service = new TurnstileService();

    await assert.rejects(
      async () => service.validateMemberLogin(undefined),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /token is required/i);
        return true;
      },
    );

    await assert.rejects(
      async () => service.validateMemberLogin('   '),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /token is required/i);
        return true;
      },
    );
  });

  test('15. Safety Switch ON (TURNSTILE_ENFORCE=true): Invalid token throws BadRequestException and blocks login', async () => {
    process.env.TURNSTILE_ENFORCE = 'true';
    const service = new TurnstileService();

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        'error-codes': ['invalid-input-response'],
      }),
    } as any);

    await assert.rejects(
      async () => service.validateMemberLogin('bad-token'),
      (err: any) => {
        assert(err instanceof BadRequestException);
        assert.match(err.message, /Invalid security verification token/i);
        return true;
      },
    );
  });

  test('16. Safety Switch ON (TURNSTILE_ENFORCE=true): Valid token succeeds and returns verified=true, enforced=true', async () => {
    process.env.TURNSTILE_ENFORCE = 'true';
    const service = new TurnstileService();

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        challenge_ts: new Date().toISOString(),
        hostname: 'localhost',
      }),
    } as any);

    const res = await service.validateMemberLogin('valid-token', '192.0.2.1');
    assert.deepEqual(res, { verified: true, enforced: true });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. AuthController Integration Tests (Enforced vs Non-Enforced)
  // ──────────────────────────────────────────────────────────────────────────

  test('17. AuthController (ENFORCE=OFF): Missing or invalid token still logs in member normally', async () => {
    let memberLoginCalls = 0;
    const cookieCalls: Array<[string, any, any]> = [];

    const mockAuthService: any = {
      memberLogin: async (membershipNo: string, pass: string) => {
        memberLoginCalls++;
        return { access_token: 'member-jwt-pass' };
      },
    };

    const mockTurnstileService: any = {
      validateMemberLogin: async () => ({ verified: false, enforced: false }),
    };

    const controller = new AuthController(mockAuthService, mockTurnstileService);

    const mockReq: Partial<Request> = { ip: '198.51.100.1' };
    const mockRes: Partial<Response> = {
      cookie: (name: string, val: any, opts: any) => {
        cookieCalls.push([name, val, opts]);
        return mockRes as Response;
      },
    };

    const result = await controller.memberLogin(
      { membershipNo: 'PV-1001', password: 'Password123' },
      mockReq as Request,
      mockRes as Response,
    );

    assert.equal(result.access_token, 'member-jwt-pass');
    assert.equal(memberLoginCalls, 1);
    assert.equal(cookieCalls.length, 2);
  });

  test('18. AuthController (ENFORCE=ON): Failed verification strictly halts execution without DB access or cookies', async () => {
    let authServiceCalled = false;
    let cookieCalls: Array<[string, any, any]> = [];

    const mockAuthService: any = {
      memberLogin: async () => {
        authServiceCalled = true;
        return { access_token: 'fake-token' };
      },
    };

    const mockTurnstileService: any = {
      validateMemberLogin: async () => {
        throw new BadRequestException('Security verification failed.');
      },
    };

    const controller = new AuthController(mockAuthService, mockTurnstileService);

    const mockReq: Partial<Request> = { ip: '198.51.100.5' };
    const mockRes: Partial<Response> = {
      cookie: (name: string, val: any, opts: any) => {
        cookieCalls.push([name, val, opts]);
        return mockRes as Response;
      },
    };

    await assert.rejects(
      async () =>
        controller.memberLogin(
          { membershipNo: 'PV-TEST', password: 'secret', turnstileToken: 'bad-token' },
          mockReq as Request,
          mockRes as Response,
        ),
      BadRequestException,
    );

    assert.equal(authServiceCalled, false, 'AuthService.memberLogin MUST NOT be called if Turnstile fails');
    assert.equal(cookieCalls.length, 0, 'No authentication cookies MUST be set when Turnstile fails');
  });

  test('19. AuthController (ENFORCE=ON): Successful verification proceeds with memberLogin and sets cookies', async () => {
    let memberLoginArgs: string[] = [];
    let cookieCalls: Array<[string, any, any]> = [];

    const mockAuthService: any = {
      memberLogin: async (membershipNo: string, pass: string) => {
        memberLoginArgs = [membershipNo, pass];
        return { access_token: 'mock-jwt-token-xyz' };
      },
    };

    const mockTurnstileService: any = {
      validateMemberLogin: async () => ({ verified: true, enforced: true }),
    };

    const controller = new AuthController(mockAuthService, mockTurnstileService);

    const mockReq: Partial<Request> = { ip: '198.51.100.5' };
    const mockRes: Partial<Response> = {
      cookie: (name: string, val: any, opts: any) => {
        cookieCalls.push([name, val, opts]);
        return mockRes as Response;
      },
    };

    const result = await controller.memberLogin(
      { membershipNo: 'PV-1001', password: 'CorrectPassword!', turnstileToken: 'valid-token' },
      mockReq as Request,
      mockRes as Response,
    );

    assert.equal(result.access_token, 'mock-jwt-token-xyz');
    assert.deepEqual(memberLoginArgs, ['PV-1001', 'CorrectPassword!']);
    assert.equal(cookieCalls.length, 2);
    assert.equal(cookieCalls[0][0], 'pv_member_token');
    assert.equal(cookieCalls[0][1], 'mock-jwt-token-xyz');
    assert.equal(cookieCalls[1][0], 'pv_member_session');
    assert.equal(cookieCalls[1][1], 'PV-1001');
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Invariant Tests: Admin & Sub-Admin Isolation
  // ──────────────────────────────────────────────────────────────────────────

  test('20. Invariant: Admin and sub-admin login remains unchanged and independent of Turnstile', async () => {
    let adminLoginArgs: string[] = [];
    let cookieCalls: Array<[string, any, any]> = [];

    const mockAuthService: any = {
      adminLogin: async (user: string, pass: string) => {
        adminLoginArgs = [user, pass];
        return { access_token: 'admin-jwt-token-abc' };
      },
    };

    const mockTurnstileService: any = {
      validateMemberLogin: async () => {
        throw new Error('Turnstile must NEVER be invoked for admin login');
      },
      verifyToken: async () => {
        throw new Error('Turnstile must NEVER be invoked for admin login');
      },
    };

    const controller = new AuthController(mockAuthService, mockTurnstileService);

    const mockRes: Partial<Response> = {
      cookie: (name: string, val: any, opts: any) => {
        cookieCalls.push([name, val, opts]);
        return mockRes as Response;
      },
    };

    const result = await controller.adminLogin(
      { username: 'superadmin', password: 'AdminPassword123' },
      mockRes as Response,
    );

    assert.equal(result.access_token, 'admin-jwt-token-abc');
    assert.deepEqual(adminLoginArgs, ['superadmin', 'AdminPassword123']);
    assert.equal(cookieCalls.length, 1);
    assert.equal(cookieCalls[0][0], 'pv_admin_session');
  });
});
