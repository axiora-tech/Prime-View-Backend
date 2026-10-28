import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface LivenessCheckResult {
  ok: boolean;
  status: 'healthy' | 'degraded';
  uptime: number;
  checks: {
    signingSecret: 'pass' | 'fail';
    verifyOrigin: 'pass' | 'fail';
  };
}

export interface ReadinessCheckResult {
  ok: boolean;
  status: 'ready' | 'not_ready';
  cached: boolean;
  checks: {
    database: 'pass' | 'fail';
    signingSecret: 'pass' | 'fail';
    verifyOrigin: 'pass' | 'fail';
  };
}

@Injectable()
export class HealthService {
  private lastDbCheckTime = 0;
  private lastDbCheckResult: 'pass' | 'fail' = 'fail';
  private readonly DB_CACHE_TTL_MS = 15000; // 15 seconds

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Liveness probe: pure in-memory process health. Zero database queries.
   */
  checkLiveness(): LivenessCheckResult {
    const secret = process.env.RECEIPT_HMAC_SECRET_V1?.trim();
    const signingSecret: 'pass' | 'fail' = secret ? 'pass' : 'fail';

    const rawOrigin = process.env.PUBLIC_RECEIPT_VERIFY_ORIGIN?.trim();
    let verifyOrigin: 'pass' | 'fail' = 'pass';
    if (
      !rawOrigin ||
      rawOrigin.includes('localhost') ||
      rawOrigin.includes('127.0.0.1') ||
      rawOrigin.includes('192.168')
    ) {
      verifyOrigin = 'fail';
    }

    const ok = signingSecret === 'pass' && verifyOrigin === 'pass';
    return {
      ok,
      status: ok ? 'healthy' : 'degraded',
      uptime: process.uptime(),
      checks: {
        signingSecret,
        verifyOrigin,
      },
    };
  }

  /**
   * Readiness probe: checks database connectivity, cached for 15 seconds.
   */
  async checkReadiness(): Promise<ReadinessCheckResult> {
    const now = Date.now();
    let wasCached = true;

    if (now - this.lastDbCheckTime >= this.DB_CACHE_TTL_MS) {
      wasCached = false;
      try {
        await this.prisma.$queryRaw`SELECT 1`;
        this.lastDbCheckResult = 'pass';
      } catch {
        this.lastDbCheckResult = 'fail';
      }
      this.lastDbCheckTime = now;
    }

    const liveness = this.checkLiveness();
    const ok = this.lastDbCheckResult === 'pass' && liveness.ok;

    return {
      ok,
      status: ok ? 'ready' : 'not_ready',
      cached: wasCached,
      checks: {
        database: this.lastDbCheckResult,
        signingSecret: liveness.checks.signingSecret,
        verifyOrigin: liveness.checks.verifyOrigin,
      },
    };
  }

  /**
   * Backward-compatibility wrapper for existing callers
   */
  async checkHealth() {
    return this.checkReadiness();
  }
}

