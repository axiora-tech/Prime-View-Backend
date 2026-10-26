# Backend Performance, Rate-Limiting & Free-Tier Reliability Architecture

## 1. Free-Tier Operational Constraints
This deployment is designed to operate safely within the strict resource boundaries of free-tier hosting:
- **Backend Host:** Single instance on Railway Free plan (CPU and RAM constrained, process-local memory).
- **Database Host:** Supabase Free plan (PostgreSQL with transaction pooler via Supavisor / PgBouncer).
- **Storage & Auth:** Supabase Storage & stateless JWT authentication.
- **Strict Free-Tier Assumptions:**
  - No Redis instances.
  - No horizontal process replicas.
  - No database read replicas.
  - Limited database connection slots (maximum 60 pooler clients on Supabase Free).

---

## 2. Express Proxy Trust Configuration (`TRUST_PROXY_HOPS`)
Railway routes incoming HTTPS requests through an internal reverse proxy/load balancer layer before forwarding them to the application container:

$$\text{Client} \xrightarrow{\quad} \text{Railway Edge / Ingress Proxy (Hop 1)} \xrightarrow{\quad} \text{Express Application Container}$$

### Strict Hop Validation
Express proxy trust is configured via a strictly validated numeric environment variable:
```env
TRUST_PROXY_HOPS=1
```
- **Never Use:** `app.set("trust proxy", true)`. Trusting `true` blindly trusts all headers and allows clients to spoof arbitrary IP addresses via forged `X-Forwarded-For` headers.
- **Numeric Validation Rules (`parseTrustProxyHops`):**
  - Accepts strictly positive integers between 1 and 10.
  - Rejects non-numeric strings (`"true"`, `"false"`, `"all"`), negative values, and decimals.
  - Safely falls back to `1` (the single Railway edge hop) on any invalid or missing configuration.
- **Client IP Resolution:** Express resolves `req.ip` by inspecting the incoming `X-Forwarded-For` header exactly 1 hop from the right edge, guaranteeing that an attacker cannot spoof an upstream address. Requests without forwarding headers safely default to the direct TCP socket remote address.

---

## 3. Identity-Based Rate Limiting Architecture

The rate limiter replaces standard IP-only throttling with an identity-aware guard (`AppThrottlerGuard` extending `@nestjs/throttler`'s `ThrottlerGuard`).

### Tracking Key Resolution Rules
1. **Valid, Verified Member Session:**
   $$\text{tracker} = \text{user:}\langle \text{verified-customer-id} \rangle$$
2. **Valid, Verified Admin Session:**
   $$\text{tracker} = \text{user:}\langle \text{verified-admin-id} \rangle$$
3. **Missing, Expired, Malformed, Revoked, or Invalid Session:**
   $$\text{tracker} = \text{ip:}\langle \text{resolved-client-address} \rangle$$
4. **Login & Public Verification Endpoints (Strict Address Protection):**
   $$\text{tracker} = \text{ip:}\langle \text{resolved-client-address} \rangle$$
   *Even if a caller presents an `Authorization` header on `/auth/admin/login`, `/auth/member/login`, or `/receipts/verify/:slipNumber`, the rate limiter strictly binds them to `ip:<address>` to prevent distributed credential stuffing or verification evasion.*

### Security & Privacy Guarantees
- **No Unchecked JWTs:** Tokens are cryptographically verified against `JWT_SECRET`. An untrusted or fabricated token cannot select another user's bucket.
- **Account Enumeration Prevention:** Expired, forged, or non-existent account tokens silently fall back to the client IP bucket without revealing whether the user exists.
- **Zero Credential Leaks in Logs:** Sensitive headers (`Authorization`, cookies) and credentials are never logged by the rate limiter or error filters.
- **Database Conservation:** A process-local in-memory status cache (15s TTL) avoids hitting Supabase on every single HTTP request for admin/customer active status checks.

---

## 4. Route-Specific Rate Limits & Capacity Arithmetic

| Endpoint Category | Identity / Tracker | Window | Limit | Target Protection |
| :--- | :--- | :--- | :--- | :--- |
| **Unauthenticated General API** | `ip:<address>` | 60 sec | 120 requests | General scraping & denial of service |
| **Login Endpoints** (`/auth/*`) | `ip:<address>` | 60 sec | 10 attempts | Credential brute-forcing & dictionary attacks |
| **Public Receipt Verification** | `ip:<address>` | 60 sec | 10 requests | Enumeration of slip numbers & QR scraping |
| **Authenticated Member API** | `user:<customerId>` | 60 sec | 240 requests | Interactive portal usage & ledger viewing |
| **Authenticated Admin API** | `user:<adminId>` | 60 sec | 600 requests | Real-time map navigation & operations |
| **Receipt Submissions** | `user:<customerId>` | 15 min (900s) | 20 submissions | Duplicate slip spamming & storage abuse |
| **Admin Receipt Verification** | `user:<adminId>` | 60 sec | 120 verifications | High-throughput batch verification by clerks |

### Capacity Arithmetic

#### 1. Receipt Submissions Arithmetic
$$1,000 \text{ submissions} / 15 \text{ minutes} = 66.67 \text{ submissions per minute}$$
$$66.67 / 60 \text{ seconds} \approx 1.11 \text{ submissions per second}$$
Under free-tier constraints, sustained bursts above 1–2 multipart uploads per second will saturate Railway container CPU and Supabase storage upload bandwidth.

#### 2. Office IP Isolation (100 Admins Sharing One NAT Gateway)
When 100 sales officers and administrators share a single corporate Wi-Fi IP address (`203.0.113.100`), standard IP throttling would aggregate all 100 officers into a single 120-req/min bucket, causing instant lockouts.
With `AppThrottlerGuard`:
- Admin 1 is tracked as: `user:admin-1` (up to 600 req/min)
- Admin 2 is tracked as: `user:admin-2` (up to 600 req/min)
- Admin 100 is tracked as: `user:admin-100` (up to 600 req/min)
None of the 100 admins block or throttle each other. Unauthenticated requests from that IP address remain strictly capped at 120 req/min.

---

## 5. Prisma Connection Pool Configuration & Supabase Limits

### Free-Tier Sizing
- **Supabase Free Connection Ceiling:** 60 pooled connections maximum on port 6543 (transaction pooler).
- **Default Connection Limit:** Set to `5` (or `10`) connections per Railway instance via `DATABASE_URL`:
  ```
  postgresql://user:pass@host:6543/postgres?pgbouncer=true&connection_limit=5&pool_timeout=15
  ```
- **Why Increasing Pool Size Blindly Destabilizes the System:**
  Allocating 30+ connections to a single Railway container leaves zero connection headroom for Prisma migration scripts, health checks, background cron sweeps, or zero-downtime deployment rollovers (where two containers run concurrently for a few seconds).
- **Surfacing P2024 Errors:**
  When all 5 connections are busy and a query waits longer than `pool_timeout` (15s), Prisma throws code `P2024`. `TypedErrorFilter` intercepts `P2024`, logs a clear diagnostic alert without printing credentials or customer data, and returns HTTP 503 (`Service Unavailable`) to the client.

---

## 6. Concurrent Sessions vs. Requests Per Second (Why 10,000 Users Cannot Be Claimed)

### The Fallacy of "10,000 Users" on Free Hosting
Plan names alone (e.g. "Free tier supports 10k accounts in DB") do **not** equal 10,000 concurrent active requests:
1. **Polling Math:**
   If 10,000 users have the dashboard open and poll for updates every 30 seconds:
   $$\frac{10,000 \text{ users}}{30 \text{ seconds}} \approx 333.33 \text{ refresh events per second}$$
   If each refresh event fires 5 API calls (ledger, profile, plots, notifications, receipts):
   $$333.33 \times 5 \approx 1,666.67 \text{ requests per second}$$
2. **Free-Tier Reality:**
   A single Railway free instance (0.5 to 1 shared vCPU) with 5 database connections handles approximately **30 to 80 requests/second** before query queuing causes latency spikes and P2024 timeouts.
   Claiming 10,000 concurrent active users without a proven, isolated staging benchmark is mathematically false.

### Requirements for Future Scaling to 10,000 Concurrent Users:
1. Provisioning a dedicated Redis cluster for distributed rate limiting and token revocation.
2. Horizontal backend replicas (e.g., 4–8 Railway/AWS ECS containers behind an Application Load Balancer).
3. Upgraded database tier (dedicated PostgreSQL with 250+ connections and read replicas for list queries).
4. Webhook or WebSocket push architecture instead of polling to eliminate the 1,666 req/s baseline traffic.
