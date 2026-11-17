import { Injectable, OnModuleInit, OnModuleDestroy, ForbiddenException, Optional } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';

export interface ScopedSession {
  role: string;
  adminId?: string;
  customerId?: string;
  permissions?: Record<string, boolean>;
  source?: string;
}

/**
 * PrismaService manages database connectivity for the NestJS application.
 *
 * Connection Pool & Free-Tier Configuration:
 * - Runtime DATABASE_URL connects via Supabase transaction pooler (port 6543, pgbouncer/Supavisor).
 * - Supabase Free Tier allows a maximum of 60 client connections to the pooler.
 * - Railway Free Instance: Default connection_limit should be set to 5-10 per instance
 *   (e.g., DATABASE_URL="postgresql://...?connection_limit=5&pool_timeout=15").
 * - Setting connection_limit too high (> 20) exhausts pool slots during deployment rollovers or background sweeps.
 * - P2024 timeouts occur when all connections are busy longer than pool_timeout; these are intercepted
 *   by TypedErrorFilter and reported safely without leaking database URLs or credentials.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private static instanceCount = 0;
  public readonly instanceId: number;

  constructor(@Optional() options?: Prisma.PrismaClientOptions) {
    PrismaService.instanceCount++;
    const currentInstance = PrismaService.instanceCount;

    // Read connection_limit and pool_timeout from environment
    let datasourceUrl = process.env.DATABASE_URL;
    const connLimit = process.env.DATABASE_CONNECTION_LIMIT || process.env.PRISMA_CONNECTION_LIMIT;
    const poolTimeout = process.env.DATABASE_POOL_TIMEOUT || process.env.PRISMA_POOL_TIMEOUT;

    if (datasourceUrl && (connLimit || poolTimeout)) {
      try {
        const u = new URL(datasourceUrl);
        if (connLimit && !u.searchParams.has('connection_limit')) {
          u.searchParams.set('connection_limit', connLimit);
        }
        if (poolTimeout && !u.searchParams.has('pool_timeout')) {
          u.searchParams.set('pool_timeout', poolTimeout);
        }
        datasourceUrl = u.toString();
      } catch (err) {
        // Leave datasourceUrl as-is if parsing fails
      }
    }

    const isDev = process.env.NODE_ENV !== 'production' || process.env.ENABLE_PERF_LOGGING === 'true';

    super({
      datasources: datasourceUrl ? { db: { url: datasourceUrl } } : undefined,
      log: isDev
        ? [
            { emit: 'stdout', level: 'warn' },
            { emit: 'stdout', level: 'error' },
          ]
        : [{ emit: 'stdout', level: 'error' }],
      ...(options || {}),
    });

    if (isDev) {
      this.$use(async (params, next) => {
        const start = performance.now();
        try {
          return await next(params);
        } finally {
          const duration = performance.now() - start;
          RequestContext.recordQuery(duration);
        }
      });
    }

    this.instanceId = currentInstance;
    console.log(`[PrismaService] Initialized instance #${this.instanceId} (Total active: ${PrismaService.instanceCount})`);
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_DB_RLS_ROLE_SWITCH !== 'true') {
      throw new Error(
        '[FATAL SECURITY ERROR] PrismaService refuses to initialize in production without ENABLE_DB_RLS_ROLE_SWITCH="true".',
      );
    }
    let attempts = 0;
    const maxAttempts = 3;
    while (attempts < maxAttempts) {
      try {
        await this.$connect();
        break;
      } catch (err) {
        attempts++;
        console.warn(`[PrismaService] Connection attempt ${attempts} failed. Retrying in 2s...`);
        if (attempts >= maxAttempts) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  async withScopedSession<T>(
    session: ScopedSession,
    callback: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    // P2-03: Security Guard — reject internal-only roles unless invoked from trusted source
    if (session.role === 'system_sweep' && session.source !== 'sweep') {
      throw new ForbiddenException({
        error: 'UNAUTHORIZED_SYSTEM_ROLE',
        message: 'system_sweep role can only be invoked by internal daemon worker',
      });
    }
    if (session.role === 'system_auth' && session.source !== 'auth_internal') {
      throw new ForbiddenException({
        error: 'UNAUTHORIZED_SYSTEM_ROLE',
        message: 'system_auth role can only be invoked by internal authentication handlers',
      });
    }

    return this.$transaction(
      async (tx) => {
        if (process.env.ENABLE_DB_RLS_ROLE_SWITCH === 'true') {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE app_user;`);
        }
        await tx.$executeRaw`
          SELECT set_config('app.current_role', ${session.role}, true),
                 set_config('app.current_admin_id', COALESCE(${session.adminId}, ''), true),
                 set_config('app.current_customer_id', COALESCE(${session.customerId}, ''), true),
                 set_config('app.can_create_customer', ${String(!!session.permissions?.can_create_customer)}, true),
                 set_config('app.can_book', ${String(!!session.permissions?.can_book)}, true),
                 set_config('app.can_reserve', ${String(!!session.permissions?.can_reserve)}, true),
                 set_config('app.can_view_sales_history', ${String(!!session.permissions?.can_view_sales_history)}, true),
                 set_config('app.can_view_my_booking_requests', ${String(!!(session.permissions?.can_view_my_booking_requests || (session.permissions?.can_reserve && session.permissions?.can_book) || session.role === 'super_admin'))}, true),
                 set_config('app.current_permissions', ${JSON.stringify(session.permissions || {})}, true);
        `;
        return callback(tx);
      },
      {
        maxWait: 15000,
        timeout: 30000,
      }
    );
  }
}
