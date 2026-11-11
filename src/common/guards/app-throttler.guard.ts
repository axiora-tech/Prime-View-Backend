import { Injectable, ExecutionContext, Logger } from '@nestjs/common';
import {
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerStorage,
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerRequest,
} from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { ADDRESS_ONLY_THROTTLE_KEY } from '../decorators/address-only-throttle.decorator';

interface CachedUserStatus {
  active: boolean;
  role: 'admin' | 'customer';
  expiresAt: number;
}

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly appLogger = new Logger(AppThrottlerGuard.name);

  // Process-local cache for user verification status (15-second TTL)
  // Protects Supabase free-tier database connections from repetitive auth lookups
  private readonly userStatusCache = new Map<string, CachedUserStatus>();

  constructor(
    @InjectThrottlerOptions() protected readonly options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() protected readonly storageService: ThrottlerStorage,
    protected readonly reflector: Reflector,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {
    super(options, storageService, reflector);
  }

  /**
   * Resolves the rate-limiting identity tracker.
   *
   * Rules:
   * 1. Login & public verification endpoints -> strictly "ip:<resolved-client-address>"
   * 2. Verified active member session -> "user:<verified-user-id>"
   * 3. Verified active admin session -> "user:<verified-admin-id>"
   * 4. Missing, expired, malformed, revoked, or invalid session -> "ip:<resolved-client-address>"
   *
   * Security constraints:
   * - Never uses unchecked JWT payload (verifies cryptographic signature and expiry).
   * - Never leaks account existence or secrets in logs.
   */
  protected async getTracker(req: Record<string, any>, context?: ExecutionContext): Promise<string> {
    const rawIp = req.ips?.length ? req.ips[0] : req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const clientAddress = String(rawIp).trim();

    // Check if route or controller requires strict address-based rate limiting
    if (context) {
      const isAddressOnly = this.reflector.getAllAndOverride<boolean>(ADDRESS_ONLY_THROTTLE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);

      if (isAddressOnly) {
        return `ip:${clientAddress}`;
      }

      // Hardcoded safety paths for login and public verification
      const url = req.originalUrl || req.url || '';
      if (
        url.includes('/auth/admin/login') ||
        url.includes('/auth/member/login') ||
        url.includes('/receipts/verify/')
      ) {
        return `ip:${clientAddress}`;
      }
    }

    // Attempt to extract Bearer token from Authorization header or member cookie
    const authHeader = req.headers?.authorization;
    let token: string | null = null;

    if (typeof authHeader === 'string') {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match && match[1]) {
        token = match[1].trim();
      }
    }

    if (!token && req.cookies?.pv_member_token) {
      token = String(req.cookies.pv_member_token).trim();
    }

    if (!token) {
      return `ip:${clientAddress}`;
    }

    try {
      const secret = process.env.JWT_SECRET || 'super-secret-default-key-for-dev';
      // Real cryptographic verification — checks signature and expiration
      const payload: any = this.jwtService.verify(token, { secret });

      if (!payload || typeof payload !== 'object') {
        return `ip:${clientAddress}`;
      }

      const now = Date.now();
      const runSystemAuthLookup = <T>(fn: (client: any) => Promise<T>): Promise<T> =>
        typeof (this.prisma as any).withScopedSession === 'function'
          ? this.prisma.withScopedSession({ role: 'system_auth', source: 'auth_internal' }, fn)
          : fn(this.prisma);

      // Check Admin identity
      if (payload.adminId) {
        const cacheKey = `admin:${payload.adminId}`;
        const cached = this.userStatusCache.get(cacheKey);

        if (cached && cached.expiresAt > now) {
          return cached.active ? `user:${payload.adminId}` : `ip:${clientAddress}`;
        }

        try {
          const admin = await runSystemAuthLookup<{ id: string; status: string } | null>((tx) =>
            tx.adminUser.findUnique({
              where: { id: payload.adminId },
              select: { id: true, status: true },
            }),
          );

          const isActive = !!admin && admin.status === 'active';
          this.userStatusCache.set(cacheKey, {
            active: isActive,
            role: 'admin',
            expiresAt: now + 15000, // 15s cache
          });

          return isActive ? `user:${payload.adminId}` : `ip:${clientAddress}`;
        } catch {
          // If database check is temporarily degraded, do not fail open or leak status
          return `ip:${clientAddress}`;
        }
      }

      // Check Member identity
      if (payload.customerId) {
        const cacheKey = `customer:${payload.customerId}`;
        const cached = this.userStatusCache.get(cacheKey);

        if (cached && cached.expiresAt > now) {
          return cached.active ? `user:${payload.customerId}` : `ip:${clientAddress}`;
        }

        try {
          const customer = await runSystemAuthLookup<{ id: string; accountStatus: string } | null>((tx) =>
            tx.customer.findUnique({
              where: { id: payload.customerId },
              select: { id: true, accountStatus: true },
            }),
          );

          const isActive = !!customer && customer.accountStatus !== 'suspended';
          this.userStatusCache.set(cacheKey, {
            active: isActive,
            role: 'customer',
            expiresAt: now + 15000, // 15s cache
          });

          return isActive ? `user:${payload.customerId}` : `ip:${clientAddress}`;
        } catch {
          return `ip:${clientAddress}`;
        }
      }

      return `ip:${clientAddress}`;
    } catch {
      // Signature invalid, expired, or malformed -> fallback strictly to address bucket
      return `ip:${clientAddress}`;
    }
  }

  /**
   * Dispatches request throttling with configurable route-specific limits.
   *
   * Starting limits:
   * - Unauthenticated general API: 120 req/min per address
   * - Authenticated member general API: 240 req/min per verified user
   * - Authenticated admin general API: 600 req/min per verified user
   * - Route-specific decorators (@Throttle) take precedence for login, receipt submission, etc.
   */
  protected async handleRequest(requestProps: ThrottlerRequest): Promise<boolean> {
    const { context, limit, ttl, throttler, blockDuration, generateKey } = requestProps;
    const { req } = this.getRequestResponse(context);

    const tracker = await this.getTracker(req, context);

    // Check if the route has an explicit route-level @Throttle limit decorator
    const handler = context.getHandler();
    const classRef = context.getClass();
    const routeLimit = this.reflector.getAllAndOverride<number>(`THROTTLER:LIMIT${throttler.name}`, [handler, classRef]);
    const routeTtl = this.reflector.getAllAndOverride<number>(`THROTTLER:TTL${throttler.name}`, [handler, classRef]);

    let effectiveLimit = limit;
    let effectiveTtl = ttl;

    if (routeLimit !== undefined && routeLimit !== null) {
      effectiveLimit = routeLimit;
    } else {
      // Dynamic tier limits based on verified identity
      if (tracker.startsWith('user:')) {
        const cacheEntry =
          this.userStatusCache.get(`admin:${tracker.replace('user:', '')}`) ||
          this.userStatusCache.get(`customer:${tracker.replace('user:', '')}`);

        if (cacheEntry?.role === 'admin') {
          effectiveLimit = parseInt(process.env.THROTTLE_ADMIN_LIMIT || '600', 10);
        } else {
          effectiveLimit = parseInt(process.env.THROTTLE_MEMBER_LIMIT || '240', 10);
        }
      } else {
        effectiveLimit = parseInt(process.env.THROTTLE_ANON_LIMIT || '120', 10);
      }
    }

    if (routeTtl !== undefined && routeTtl !== null) {
      effectiveTtl = routeTtl;
    }

    return super.handleRequest({
      ...requestProps,
      limit: effectiveLimit,
      ttl: effectiveTtl,
      getTracker: async () => tracker,
    });
  }
}
