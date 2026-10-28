# Prime View Pro Production Migration Guide
### Vercel Pro (Frontend) + Railway Pro (Backend) + Supabase Pro (Database & Storage)

This document provides a step-by-step production runbook and complete environment variable specification for migrating the Prime View platform to **Vercel Pro**, **Railway Pro**, and **Supabase Pro**.

---

## 1. High-Level Architecture Overview

```
                                      ┌────────────────────────────────────────────────────────┐
                                      │                      END USERS                         │
                                      │         (Web Browsers / Mobile Clients)               │
                                      └──────────────────────────┬─────────────────────────────┘
                                                                 │
                                    HTTPS Traffic                │  API Calls / WebSocket / S3 Direct
                                    (Custom Domain)              │
                                                                 ▼
               ┌─────────────────────────────────────────────────┴─────────────────────────────────────────────────┐
               │                                                                                                   │
               ▼                                                                                                   ▼
 ┌───────────────────────────┐                                                                   ┌───────────────────────────────────┐
 │        VERCEL PRO         │                                                                   │            RAILWAY PRO            │
 │   (Next.js 15 Frontend)   │                                                                   │         (NestJS Backend)          │
 │                           │ ─── Client API Calls (with JWT & Idempotency-Key Headers) ──────► │                                   │
 │ • Edge CDN & SSR          │                                                                   │ • Global Prisma Singleton Client  │
 │ • Official A4 Slips & QR  │ ◄── Response Payloads & Presigned Upload S3 URLs ──────────────── │ • Single Scoped Transactions (RLS)│
 │ • Realtime Subscriptions  │                                                                   │ • Autonomous 30s Sweeper Daemon   │
 └─────────────┬─────────────┘                                                                   └─────────────────┬─────────────────┘
               │                                                                                                   │
               │ Supabase Realtime Channel                                                                         │ Database Traffic
               │ (postgres_changes via WebSockets)                                                                 │ (Port 6543 Pooler)
               ▼                                                                                                   ▼
 ┌───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
 │                                                           SUPABASE PRO                                                            │
 │                                                                                                                                   │
 │  ┌─────────────────────────────────────────────────┐                 ┌─────────────────────────────────────────────────────────┐  │
 │  │              PostgreSQL 15 / 16                 │                 │                     Supabase Storage                    │  │
 │  │                                                 │                 │                   (S3-Compatible Buckets)               │  │
 │  │ • Port 6543: Supavisor Transaction Pooler       │                 │ • customer-documents (Private, 5MB max)                 │  │
 │  │ • Port 5432: Direct Session Connection          │                 │ • receipts           (Private, 5MB max)                 │  │
 │  │ • Partial Sweep Indexes (lockedBy & validUntil) │                 │ • member-documents   (Private, 5MB max)                 │  │
 │  │ • Row Level Security (RLS) Policies             │                 │ • content-cms        (Public, 10MB max)                 │  │
 │  └─────────────────────────────────────────────────┘                 │ • public-media       (Public, 10MB max)                 │  │
 │                                                                      └─────────────────────────────────────────────────────────┘  │
 └───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Supabase Pro Provisioning & Database Setup

### 2.1 Project Creation & Region Selection
1. Create a new organization and project on [Supabase Pro](https://supabase.com/dashboard).
2. **Region**: Select the region closest to your Railway deployment (e.g., `ap-southeast-1` Singapore or `eu-central-1` Frankfurt) to minimize latency.
3. Save your **Database Password** in a secure password manager.

### 2.2 Connection String Retrieval
Navigate to **Project Settings** $\rightarrow$ **Database** $\rightarrow$ **Connection Pooling**:
* **Transaction Pooler (Port 6543)**: Mode: `Transaction`. Used for runtime queries (`DATABASE_URL`).
  ```text
  postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true&connection_limit=10
  ```
* **Direct Connection (Port 5432)**: Session mode. Used for Prisma migrations only (`DIRECT_URL`).
  ```text
  postgresql://postgres:[PASSWORD]@db.[PROJECT-REF].supabase.co:5432/postgres
  ```

### 2.3 Run Migrations & Apply Production Partial Indexes
From your local terminal with backend dependencies installed:
```bash
# 1. Run all Prisma migrations against the new Supabase Pro database
DIRECT_URL="postgresql://postgres:[PASSWORD]@db.[PROJECT-REF].supabase.co:5432/postgres" \
DATABASE_URL="postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true" \
npx prisma migrate deploy

# 2. Run the production concurrent sweep indexes in Supabase SQL Editor
# File: scripts/production_concurrent_sweep_indexes.sql
```

The script in [`scripts/production_concurrent_sweep_indexes.sql`](file:///e:/Prime%20View/Prime%20view%20backend/scripts/production_concurrent_sweep_indexes.sql) builds the partial indexes:
```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_plot_locked_active
ON "Plot" ("lockedBy", "lockedAt")
WHERE "lockedBy" IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reservation_active_expiry
ON "Reservation" ("validUntil")
WHERE "status" = 'active';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_content_block_locked_active
ON "ContentBlock" ("lockedBy", "lockedAt")
WHERE "lockedBy" IS NOT NULL;
```

### 2.4 Apply RLS Policies
In the Supabase SQL Editor, execute [`prisma/rls.sql`](file:///e:/Prime%20View/Prime%20view%20backend/prisma/rls.sql) to apply the database security boundaries on `Plot`, `Booking`, `Customer`, `Reservation`, `PaymentRecord`, and `ReceiptSubmission`.

### 2.5 Storage Buckets Setup
Navigate to **Storage** in Supabase and create the following 5 buckets:

| Bucket Name | Access Level | Max File Size | Allowed MIME Types |
| :--- | :---: | :---: | :--- |
| `receipts` | **Private** | 5 MB | `image/jpeg`, `image/png`, `application/pdf` |
| `customer-documents` | **Private** | 5 MB | `image/jpeg`, `image/png`, `application/pdf` |
| `member-documents` | **Private** | 5 MB | `image/jpeg`, `image/png`, `application/pdf` |
| `content-cms` | **Public** | 10 MB | `image/jpeg`, `image/png`, `image/webp`, `application/pdf` |
| `public-media` | **Public** | 10 MB | `image/jpeg`, `image/png`, `image/webp`, `application/pdf` |

---

## 3. Railway Pro (Backend) Configuration

### 3.1 Service Deployment Settings
1. On [Railway](https://railway.app), create a new **Project** and select **Deploy from GitHub repo** (`HassanAliMashwani/Prime-View-Backend`).
2. In **Service Settings**:
   * **Root Directory**: `/`
   * **Build Command**:
     ```bash
     npx prisma generate && npm run build
     ```
   * **Start Command**:
     ```bash
     node dist/main.js
     ```
   * **Healthcheck Path**: `/health` (Process liveness probe; responds with `200 OK` in 1ms without touching the database).
   * **Restart Policy**: `On failure` (Max retries: 5).

### 3.2 Railway Environment Variables Catalog

| Variable Name | Required | Example / Recommended Value | Description |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | **YES** | `production` | Enables production security guards (enforces strict JWT secret length and disallows dev defaults). |
| `PORT` | **YES** | `3001` *(or Railway default)* | Listening port. Railway automatically assigns `PORT`, which NestJS binds to. |
| `DATABASE_URL` | **YES** | `postgresql://postgres.[REF]:[PW]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true&connection_limit=10` | Supabase **Transaction Pooler** URL (Port 6543). Enables high-throughput connection pooling. |
| `DIRECT_URL` | **YES** | `postgresql://postgres:[PW]@db.[REF].supabase.co:5432/postgres` | Supabase **Direct** URL (Port 5432). Used for running database migrations. |
| `DATABASE_CONNECTION_LIMIT` | **YES** | `10` | Max active connections allocated by this instance in the pool. |
| `DATABASE_POOL_TIMEOUT` | **YES** | `10` | Pool acquisition timeout in seconds before throwing a descriptive timeout error. |
| `JWT_SECRET` | **YES** | `$(openssl rand -hex 32)` *(Min 64 hex chars)* | Cryptographic key used to sign and verify member/admin JWT bearer tokens. **Must be $\ge 32$ characters**. |
| `RECEIPT_HMAC_SECRET_V1` | **YES** | `$(openssl rand -hex 32)` *(Min 64 hex chars)* | Cryptographic HMAC secret for tamper-proof digital fingerprinting of official receipts. |
| `RECEIPT_NUMBER_FORMAT_VERSION` | **YES** | `2` | Official receipt format version: `2` activates the standardized `PV-YYYY-XXXXX` format. |
| `FRONTEND_URL` | **YES** | `https://primeview.pk` | Production frontend domain. Used to whitelist CORS origins strictly. |
| `PUBLIC_RECEIPT_VERIFY_ORIGIN` | **YES** | `https://primeview.pk` | Base public URL encoded into receipt QR codes for member verification. |
| `TRUST_PROXY_HOPS` | **YES** | `1` | Reverse proxy hop count. Railway edge proxy = `1`. Enforces correct IP resolution for rate limiting. |
| `SUPABASE_URL` | **YES** | `https://[PROJECT-REF].supabase.co` | Your Supabase project URL. |
| `SUPABASE_ANON_KEY` | **YES** | `eyJhbGciOi...` | Supabase Public Anonymous API key. |
| `SUPABASE_SERVICE_ROLE_KEY` | **YES** | `eyJhbGciOi...` | Supabase Service Role secret key. Required for server-side S3 presigned upload generation. |
| `AWS_ACCESS_KEY_ID` | **YES** | `[SUPABASE_S3_ACCESS_KEY]` | Storage Access Key ID for S3-compatible presigned URL generation. |
| `AWS_SECRET_ACCESS_KEY` | **YES** | `[SUPABASE_S3_SECRET_KEY]` | Storage Secret Access Key for S3-compatible presigned URL generation. |
| `SWEEP_INTERVAL_MS` | Optional | `30000` | Background sweeper tick interval. Default is 30,000 ms (30 seconds). |
| `CRON_SECRET` | Optional | `$(openssl rand -hex 24)` | Secret token to authenticate remote cron triggers or maintenance webhooks. |
| `THROTTLE_ANON_LIMIT` | Optional | `60` | Max requests per minute for unauthenticated visitors. |
| `THROTTLE_MEMBER_LIMIT` | Optional | `120` | Max requests per minute for authenticated members. |
| `THROTTLE_ADMIN_LIMIT` | Optional | `300` | Max requests per minute for society desk admin users. |

---

## 4. Vercel Pro (Frontend) Configuration

### 4.1 Project Setup Settings
1. On [Vercel](https://vercel.com), import the frontend repository (`HassanAliMashwani/Prime-View-Frontend`).
2. **Framework Preset**: `Next.js`
3. **Root Directory**: `Prime View frontend` *(if deploying from root of monorepo, set Root Directory accordingly; otherwise `./`)*.
4. **Build Command**: `next build`
5. **Output Directory**: `.next`
6. **Install Command**: `pnpm install` or `npm install`

### 4.2 Vercel Environment Variables Catalog

| Variable Name | Environment | Example / Value | Description |
| :--- | :---: | :--- | :--- |
| `NEXT_PUBLIC_API_URL` | Production, Preview | `https://api.primeview.pk` *(or your Railway backend URL)* | Public base URL of the backend API. All fetch calls and mutations route here. |
| `NEXT_PUBLIC_APP_URL` | Production, Preview | `https://primeview.pk` *(or your Vercel URL)* | Canonical URL of the frontend application. Used for metadata and OpenGraph. |
| `NEXT_PUBLIC_SUPABASE_URL` | Production, Preview | `https://[PROJECT-REF].supabase.co` | Supabase project URL for realtime WebSocket subscriptions. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Production, Preview | `eyJhbGciOi...` | Supabase public anon key for subscribing to plot and receipt realtime channels. |
| `ADMIN_ACCESS_SECRET` | Production | `$(openssl rand -hex 24)` | Administrative route barrier secret for protecting internal society admin paths. |
| `NODE_ENV` | System Managed | `production` | Automatically set by Vercel. |

---

## 5. Domain, DNS & SSL Configuration

Configure your DNS records on your registrar (e.g. Cloudflare, Namecheap, GoDaddy):

```
Type    Name    Value                                      Purpose
─────────────────────────────────────────────────────────────────────────────────────────────
CNAME   @       cname.vercel-dns.com                       Vercel Root Domain (primeview.pk)
CNAME   www     cname.vercel-dns.com                       Vercel WWW Subdomain
CNAME   api     [YOUR-APP].up.railway.app                  Railway Backend (api.primeview.pk)
```

> [!IMPORTANT]
> If you are using **Cloudflare DNS**, set the `api` record to **DNS Only (Gray Cloud)** initially so SSL certificates can be provisioned by Railway without edge certificate conflicts.

---

## 6. Secrets Generation Cheat Sheet

Run these commands in your local terminal to generate strong cryptographic secrets:

```bash
# 1. JWT Secret (Backend auth token signing - 64 hex characters)
openssl rand -hex 32

# 2. Receipt HMAC Secret (Receipt digital integrity & QR verification)
openssl rand -hex 32

# 3. Cron Secret (Background maintenance jobs authentication)
openssl rand -hex 24

# 4. Admin Access Secret (Frontend admin portal barrier)
openssl rand -hex 24
```

---

## 7. Post-Migration Verification Runbook

After deploying both services, run through this verification checklist:

### 1. Backend Liveness & Readiness Checks
* **Liveness**:
  ```bash
  curl -i https://api.primeview.pk/health
  # Expected: HTTP 200 OK {"ok":true,"status":"healthy","uptime":...} in ~1-5ms (0 DB queries)
  ```
* **Readiness**:
  ```bash
  curl -i https://api.primeview.pk/ready
  # Expected: HTTP 200 OK {"ok":true,"status":"ready","cached":false,"checks":{"database":"pass",...}}
  ```
  Run `/ready` again within 15 seconds: `cached` should be `true`.

### 2. CORS & Proxy Headers Check
```bash
curl -i -X OPTIONS https://api.primeview.pk/health \
  -H "Origin: https://primeview.pk" \
  -H "Access-Control-Request-Method: GET"
# Expected: HTTP 204 No Content with Access-Control-Allow-Origin: https://primeview.pk
```

### 3. Rate Limiter Validation
Send rapid requests to confirm client IP is properly extracted through Railway's reverse proxy:
```bash
for i in {1..5}; do curl -s -o /dev/null -w "%{http_code}\n" https://api.primeview.pk/health; done
# Expected: All return 200 without being rate limited.
```

### 4. Background Sweeper Advisory Lock
Check Railway container logs for:
```text
[SweepService] Autonomous SweepService scheduled every 30000ms
```
Verify that when multiple instances are started, only one acquires `pg_try_advisory_xact_lock(882910)` while the others log:
```text
[SWEEP] Another backend instance is currently executing sweep (advisory xact lock busy). Skipping.
```
