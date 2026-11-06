import * as fs from 'fs';
import * as path from 'path';

// Load .env automatically if present
const envPath = path.resolve(__dirname, '../.env');
if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  }
}

import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger, BadRequestException } from '@nestjs/common';
import { ValidationError } from 'class-validator';
import { correlationMiddleware } from './common/middleware/correlation.middleware';
import { AppModule } from './app.module';
import { TypedErrorFilter } from './common/filters/typed-error.filter';
import { parseTrustProxyHops } from './common/proxy/proxy-trust.config';

async function bootstrap() {
  const bootstrapLogger = new Logger('Bootstrap');
  // Production JWT secret verification - refuse to boot on missing or known placeholder secrets
  const isProd = process.env.NODE_ENV === 'production';
  const jwtSecret = process.env.JWT_SECRET;
  const knownPlaceholders = [
    'super-secret-default-key-for-dev',
    'secret',
    'changeme',
    'your-secret-key',
    'placeholder',
    'jwt-secret',
    'default',
  ];

  if (isProd) {
    if (!jwtSecret || knownPlaceholders.includes(jwtSecret.toLowerCase()) || jwtSecret.length < 32) {
      throw new Error(
        '[FATAL SECURITY ERROR] Production refuses to boot: JWT_SECRET is missing, insecure, or a known placeholder.',
      );
    }
    if (process.env.ENABLE_DB_RLS_ROLE_SWITCH !== 'true') {
      throw new Error(
        '[FATAL SECURITY ERROR] Production refuses to boot: ENABLE_DB_RLS_ROLE_SWITCH must be set to "true" in production to enforce database Row-Level Security.',
      );
    }
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Configure Express proxy trust with strictly validated numeric hop count (e.g. Railway edge proxy hop = 1)
  // Client -> Railway / Edge Reverse Proxy (Hop 1) -> Express Application Container
  const proxyHops = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS, 1);
  app.set('trust proxy', proxyHops);
  bootstrapLogger.log(`[ProxyConfig] Express trust proxy configured with hop count: ${proxyHops}`);

  app.useBodyParser('json', { limit: '15mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '15mb' });

  // Whitelist known origins strictly - no wildcard (*) allowed
  const rawFrontendUrl = process.env.FRONTEND_URL ? process.env.FRONTEND_URL.trim().replace(/\/$/, '') : undefined;
  const allowedOrigins = [
    'https://prime-view-livid.vercel.app',
    'https://primeview.pk',
    'https://www.primeview.pk',
    rawFrontendUrl,
    !isProd ? 'http://localhost:3000' : undefined,
  ].filter(Boolean) as string[];

  // Answer OPTIONS with 204 and CORS headers; allow POST and Content-Type
  app.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.some((o) => o === origin || o === origin.replace(/\/$/, ''))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Origin, X-Requested-With, Idempotency-Key');
      res.setHeader('Access-Control-Expose-Headers', 'Server-Timing');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.some((o) => o === origin || o === origin.replace(/\/$/, ''))) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'Origin', 'X-Requested-With', 'Idempotency-Key', 'X-Correlation-ID', 'X-Request-ID'],
    exposedHeaders: ['Server-Timing', 'X-Correlation-ID'],
    credentials: true,
    optionsSuccessStatus: 204,
  });

  app.use(correlationMiddleware);

  // Global Security Headers & HSTS on API
  app.use((req: any, res: any, next: any) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Global DTO whitelisting to eliminate mass-assignment vulnerabilities

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: false,
      exceptionFactory: (errors: ValidationError[]) => {
        const fieldErrors: Record<string, string> = {};
        function extractErrors(errs: ValidationError[], prefix = '') {
          for (const err of errs) {
            const field = prefix ? `${prefix}.${err.property}` : err.property;
            if (err.constraints) {
              const firstConstraintKey = Object.keys(err.constraints)[0];
              fieldErrors[field] = err.constraints[firstConstraintKey];
            }
            if (err.children && err.children.length > 0) {
              extractErrors(err.children, field);
            }
          }
        }
        extractErrors(errors);
        return new BadRequestException({
          error: 'VALIDATION_FAILED',
          message: 'Please correct the highlighted fields.',
          fieldErrors,
        });
      },
    }),
  );

  app.useGlobalFilters(new TypedErrorFilter());
  await app.listen(process.env.PORT ?? 3001);
}
bootstrap();
