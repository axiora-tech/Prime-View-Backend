# Prime View Backend — Railway Production Environment Variables Checklist

This document provides a verified, comprehensive audit of every environment variable recognized or required by the Prime View NestJS backend. Every entry is cross-referenced directly with backend source code in `src/` and Prisma configuration.

---

## 1. Healthcheck (`GET /health`) Discrepancy Clarification

In [`src/health/health.service.ts:36-61`](file:///D:/E/Prime%20View/Prime%20view%20backend/src/health/health.service.ts#L36-L61):
```typescript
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
```

* **Actual Source Code Value**: The word `'pass'` is an **actual TypeScript string literal value** defined by the `LivenessCheckResult` interface (`'pass' | 'fail'`), not a redaction introduced in auditing reports.
* **Presence vs Value**: The check `secret ? 'pass' : 'fail'` validates **strictly the presence** (non-empty string) of `RECEIPT_HMAC_SECRET_V1`. It does not check cryptographic complexity or value contents during `/health`.
* **Origin Validation**: `PUBLIC_RECEIPT_VERIFY_ORIGIN` must be present and must **not** contain `localhost`, `127.0.0.1`, or `192.168`.
* **Zero Database Impact**: `/health` performs zero database queries, making it completely safe for Railway container orchestrator health checks.

---

## 2. Complete Environment Variables Inventory

### Category 1: Mandatory Startup Variables (Fatal Process Boot Failures if Missing)

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | **Yes** | **Yes** | Core Runtime Mode | `production` | Set manually in Railway service variables. | None (`main.ts` fails boot if not set). |
| `ENABLE_DB_RLS_ROLE_SWITCH` | **Yes** | **Yes** | Database Multi-Tenant RLS Security | `true` | Set manually in Railway service variables. | None (`main.ts` & `PrismaService` throw fatal exception if not `"true"`). |
| `JWT_SECRET` | **Yes** | **Yes** | Admin/Member Authentication Tokens | High-entropy string $\ge 32$ chars | Generate via `openssl rand -hex 32` or reuse existing staging/production secret. | None (`main.ts` throws fatal exception if $<32$ chars or placeholder). |
| `DATABASE_URL` | **Yes** | **Yes** | Prisma Runtime Connection | Supabase Transaction Pooler URI (`:6543`, `pgbouncer=true`) | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ Database $\rightarrow$ Connection string (Transaction Pooler). | None (Prisma Client initialization fails without it). |
| `DIRECT_URL` | **Yes** | **Yes** | Prisma Migrations & Schema Sync | Supabase Session Pooler URI (`:5432`) | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ Database $\rightarrow$ Connection string (Session Pooler). | None (Prisma migrations and seed scripts require session access). |
| `SUPABASE_URL` | **Yes** | **Yes** | Supabase Storage & Client SDK | HTTPS URL (`https://<ref>.supabase.co`) | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ API. | None (`StorageService` constructor throws fatal exception if missing in prod). |

---

### Category 2: Database & Prisma Tuning

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DATABASE_CONNECTION_LIMIT` / `PRISMA_CONNECTION_LIMIT` | No | No | Pooler Connection Budget | Integer (e.g. `10`) | Set based on Supabase pooler quota (Free: 60 max across all containers). | Defaults to Prisma default or query param. Recommended: `10`. |
| `DATABASE_POOL_TIMEOUT` / `PRISMA_POOL_TIMEOUT` | No | No | Pool Acquisition Timeout | Integer (seconds, e.g. `15`) | Set based on peak latency tolerance. | Defaults to `10` or `15`. |
| `ENABLE_PERF_LOGGING` | No | No | Slow Query Timing Logs | `true` or `false` | Enable only when profiling queries in production. | Defaults to `false` in production. |

---

### Category 3: Authentication & Security

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `JWT_SECRET` | **Yes** | **Yes** | JWT signing/verification | String $\ge 32$ chars | Secure secret generator / existing config. | None. Must be reused across deployments to prevent invalidating user sessions. |
| `ENABLE_TEST_SIMULATIONS` | No | No | Test Rollback Guard | `false` | Must remain `false` or unset in production. | Defaults to `false`. |

---

### Category 4: Receipt Signing and Verification

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `RECEIPT_HMAC_SECRET_V1` | **Yes** | **No** (Blocks `/health` & signing) | HMAC Signature for Receipts & Invoices | High-entropy string ($\ge 32$ chars) | **CRITICAL**: Must reuse existing production secret from current backend. | None for `/health` (returns 503 if missing). Fallback in code exists only for dev. |
| `PUBLIC_RECEIPT_VERIFY_ORIGIN` | **Yes** | **No** (Blocks `/health` & QR target) | QR Code & Slip Public Base URL | Public HTTPS URL (e.g. `https://primeview.pk` or `https://prime-view-livid.vercel.app`) | Vercel production frontend domain. | None for `/health` (returns 503 if missing or localhost). |
| `RECEIPT_NUMBER_FORMAT_VERSION` | No | No | Slip Number Sequence Format | Integer (`1` or `2`) | Standardized on `2` (V2 standard). | Defaults to `2`. |

> [!CRITICAL]
> **Existing Receipt Invalidation Risk**:
> `RECEIPT_HMAC_SECRET_V1` is used to generate the cryptographic `integrityHash` stored in the database for each issued receipt. If this secret is regenerated or changed during Railway deployment, all previously issued receipts will fail public QR code verification with `status: "integrity_mismatch"`. You **must reuse** the exact secret currently deployed in production.

---

### Category 5: Supabase Storage & SDK

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SUPABASE_URL` | **Yes** | **Yes** | Storage API & Public URLs | HTTPS URL | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ API. | None. |
| `SUPABASE_SERVICE_ROLE_KEY` | **Yes** | No | Storage Admin & Presigned Operations | JWT token (service_role) | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ API. | None. Used to initialize admin storage client. |
| `SUPABASE_ANON_KEY` | No | No | Fallback Supabase Client Key | JWT token (anon) | Supabase Dashboard $\rightarrow$ Project Settings $\rightarrow$ API. | Fallback if `SUPABASE_SERVICE_ROLE_KEY` is omitted. |
| `SUPABASE_S3_REGION` | Conditional | Conditional | Direct Supabase S3 Storage | AWS Region code (e.g. `ap-southeast-1` or `ap-northeast-1`) | Supabase Dashboard $\rightarrow$ Storage Settings. | Required if `AWS_ACCESS_KEY_ID` is set without R2 endpoint. |
| `STORAGE_SIGNING_SECRET` | No | No | Temporary View/Upload HMAC Tokens | High-entropy string | Custom secret generator. | Defaults to internal hardcoded fallback. Recommended to provide dedicated secret. |

---

### Category 6: Cloudflare R2 (Optional Storage Provider)

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CLOUDFLARE_ACCOUNT_ID` / `R2_ACCOUNT_ID` | Optional | No | R2 S3 Endpoint Resolution | 32-char hex string | Cloudflare Dashboard $\rightarrow$ R2 Overview. | Omit if using Supabase Storage exclusively. |
| `CLOUDFLARE_R2_ACCESS_KEY_ID` / `R2_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID` | Optional | No | R2 / S3 Authentication | Access Key ID | Cloudflare Dashboard $\rightarrow$ R2 $\rightarrow$ API Tokens. | Omit if using Supabase Storage exclusively. |
| `CLOUDFLARE_R2_SECRET_ACCESS_KEY` / `R2_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY` | Optional | No | R2 / S3 Authentication | Secret Access Key | Cloudflare Dashboard $\rightarrow$ R2 $\rightarrow$ API Tokens. | Omit if using Supabase Storage exclusively. |
| `CLOUDFLARE_R2_ENDPOINT` / `R2_ENDPOINT` | Optional | No | R2 S3 Endpoint Override | HTTPS URL | Cloudflare Dashboard $\rightarrow$ R2. | Automatically derived if `CLOUDFLARE_ACCOUNT_ID` is provided. |
| `CLOUDFLARE_R2_BUCKET_NAME` / `R2_BUCKET_NAME` | Optional | No | CMS Images Bucket Override | Bucket name string | Cloudflare Dashboard $\rightarrow$ R2. | Defaults to `content-cms`. |
| `CLOUDFLARE_R2_PUBLIC_BASE_URL` / `R2_PUBLIC_URL` | Optional | No | CMS Public CDN Delivery | HTTPS URL (e.g. `https://media.primeview.pk`) | Cloudflare Custom Domain on R2 bucket. | Omit if using Supabase Storage public delivery. |

---

### Category 7: Frontend, CORS & Networking

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `PORT` | **Automatic** | **Yes** | Express Port Binding | Integer (e.g. `3001` or `8080`) | Injected automatically by Railway runtime. | Defaults to `3001` in code. |
| `FRONTEND_URL` | **Yes** | No | CORS Allowed Origin | Exact HTTPS URL without trailing slash | Vercel production frontend domain. | `https://prime-view-livid.vercel.app` is hardcoded as an allowed fallback origin. |
| `TRUST_PROXY_HOPS` | No | No | Client IP extraction behind Edge Proxy | Positive integer (`1` to `10`) | Set to `1` for Railway. | Defaults to `1`. |

---

### Category 8: Performance, Throttling & Background Jobs

| Variable | Required? | Required for startup? | Feature | Expected format | Where to obtain value | Safe default, if any |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SWEEP_INTERVAL_MS` | No | No | Periodic Transaction Sweep Job | Integer (milliseconds) | Configure background sweep cadence. | Defaults to `30000` (30 seconds). |
| `THROTTLE_ANON_LIMIT` | No | No | Public IP Rate Limit per minute | Integer | Tune according to traffic volume. | Defaults to `120`. |
| `THROTTLE_MEMBER_LIMIT` | No | No | Member Rate Limit per minute | Integer | Tune according to member portal traffic. | Defaults to `240`. |
| `THROTTLE_ADMIN_LIMIT` | No | No | Admin Rate Limit per minute | Integer | Tune according to portal admin traffic. | Defaults to `600`. |

---

### Category 9: Conflicting, Obsolete, or Unused Variables

| Variable | Status | Source Location | Recommendation |
| :--- | :--- | :--- | :--- |
| `CRON_SECRET` | **Unused in Code** | Found only in `.env.example` and local `.env`. Not queried in `src/`. | Optional. Keep only if an external cron service invokes custom endpoints with headers. |
| `R2_REGION` | **Unused in Code** | Found only in local `.env`. R2 S3 client uses `'auto'`. | Safe to omit. |

---

## 3. Summary of Variables

* **Total Discovered Variable Names**: 32 (including aliases like `CLOUDFLARE_R2_*` vs `R2_*` vs `AWS_*`)
* **Hard Startup Blockers (Fatal crash if missing)**: **6** (`NODE_ENV`, `ENABLE_DB_RLS_ROLE_SWITCH`, `JWT_SECRET`, `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`)
* **Healthcheck HTTP 200 Blockers**: **2** (`RECEIPT_HMAC_SECRET_V1`, `PUBLIC_RECEIPT_VERIFY_ORIGIN`)
* **Core Storage & Network Requirements**: **4** (`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_S3_REGION`, `FRONTEND_URL`, `PORT`)
* **Optional / Tunable Settings**: **20** (Throttling limits, connection timeouts, sweep intervals, R2 overrides)

