/**
 * Prime View Staging Capacity and Resilience Load Test (k6)
 *
 * SAFETY INVARIANTS:
 * 1. Strictly refuses execution if STAGING_API_URL, STAGING_DB_HOST, or PRODUCTION_HOSTS are missing.
 * 2. Strictly refuses execution if STAGING_API_URL or STAGING_DB_HOST matches any known production host.
 * 3. Never prints credentials, tokens, or authorization headers.
 * 4. Only targets dedicated staging infrastructure.
 */

import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// Custom Metrics
const p2024Errors = new Counter('prisma_p2024_errors');
const rateLimitHits = new Counter('rate_limit_429_hits');
const serverErrors = new Counter('server_5xx_errors');
const successfulVerifications = new Counter('successful_verifications');
const idempotentRetries = new Counter('idempotent_retries');

// Configuration from Environment
const STAGING_API_URL = __ENV.STAGING_API_URL;
const STAGING_DB_HOST = __ENV.STAGING_DB_HOST;
const PRODUCTION_HOSTS = (__ENV.PRODUCTION_HOSTS || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const LOADTEST_ADMIN_PASSWORD = __ENV.LOADTEST_ADMIN_PASSWORD;
const LOADTEST_MEMBER_PASSWORD = __ENV.LOADTEST_MEMBER_PASSWORD;
const STAGE = (__ENV.STAGE || 'A').toUpperCase();
const DURATION = __ENV.DURATION || '5m';

// STRICT PRE-FLIGHT SAFETY AUDIT
function assertStagingSafety() {
  if (
    !STAGING_API_URL ||
    !STAGING_DB_HOST ||
    PRODUCTION_HOSTS.length === 0 ||
    !LOADTEST_ADMIN_PASSWORD ||
    !LOADTEST_MEMBER_PASSWORD
  ) {
    throw new Error(
      'FATAL: Load test aborted! Mandatory staging variables missing.\n' +
      'Requires: STAGING_API_URL, STAGING_DB_HOST, PRODUCTION_HOSTS, LOADTEST_ADMIN_PASSWORD, LOADTEST_MEMBER_PASSWORD.'
    );
  }

  const urlPattern = /^https?:\/\/([^/:]+)/i;
  const match = STAGING_API_URL.match(urlPattern);
  if (!match) {
    throw new Error(`FATAL: Invalid STAGING_API_URL format: ${STAGING_API_URL}`);
  }

  const stagingHost = match[1].toLowerCase();
  const dbHost = STAGING_DB_HOST.toLowerCase();

  for (const prodHost of PRODUCTION_HOSTS) {
    if (stagingHost === prodHost || stagingHost.endsWith(`.${prodHost}`)) {
      throw new Error(`FATAL: STAGING_API_URL matches production host: ${stagingHost}`);
    }
    if (dbHost === prodHost || dbHost.endsWith(`.${prodHost}`)) {
      throw new Error(`FATAL: STAGING_DB_HOST matches production host: ${dbHost}`);
    }
  }

  const isStagingApi =
    stagingHost.includes('prime-view-backend-staging.onrender.com') ||
    stagingHost.includes('staging') ||
    stagingHost.includes('localhost') ||
    stagingHost.includes('127.0.0.1');

  const isStagingDb =
    dbHost.includes('znanszbbasjfulcdipeo') ||
    dbHost.includes('staging') ||
    dbHost.includes('localhost') ||
    dbHost.includes('127.0.0.1');

  if (!isStagingApi) {
    throw new Error(`FATAL: Refusing execution against non-staging host: ${stagingHost}`);
  }

  if (!isStagingDb) {
    throw new Error(`FATAL: Refusing execution against non-staging database host: ${dbHost}`);
  }

  if (stagingHost.includes('primeview.pk') && !stagingHost.includes('staging')) {
    throw new Error(`FATAL: Refusing execution against suspected production host: ${stagingHost}`);
  }
}

assertStagingSafety();

// Load pre-authenticated session tokens
let tokenPool = { members: {}, admins: {} };
try {
  tokenPool = JSON.parse(open('./tokens.json'));
} catch (e) {
  // tokens.json loaded if available
}

const memberTokenKeys = Object.keys(tokenPool.members || {});
const adminTokenKeys = Object.keys(tokenPool.admins || {});

// Build scenarios dynamically based on STAGE
function getScenarios() {
  if (STAGE === 'E' || STAGE === 'SPIKE') {
    return {
      members: {
        executor: 'ramping-vus',
        startVUs: 0,
        stages: [
          { duration: '2m', target: 300 },
          { duration: '2m', target: 300 },
          { duration: '1m', target: 0 },
        ],
        exec: 'memberWorkflow',
        tags: { role: 'member' },
      },
      admins: {
        executor: 'constant-vus',
        vus: 100,
        duration: '5m',
        exec: 'adminWorkflow',
        tags: { role: 'admin' },
      },
    };
  }

  if (STAGE === 'F' || STAGE === 'SOAK') {
    return {
      members: {
        executor: 'constant-vus',
        vus: 150,
        duration: __ENV.DURATION || '30m',
        exec: 'memberWorkflow',
        tags: { role: 'member' },
      },
      admins: {
        executor: 'constant-vus',
        vus: 100,
        duration: __ENV.DURATION || '30m',
        exec: 'adminWorkflow',
        tags: { role: 'admin' },
      },
    };
  }

  const memberCounts = {
    A: 50,
    B: 100,
    C: 200,
    D: 300,
    G: 500,
    H: 1000,
    I: 2500,
    J: 5000,
    K: 10000,
  };

  const memberVUs = memberCounts[STAGE] || 50;
  const adminVUs = 100;

  return {
    members: {
      executor: 'constant-vus',
      vus: memberVUs,
      duration: DURATION,
      exec: 'memberWorkflow',
      tags: { role: 'member', stage: STAGE },
    },
    admins: {
      executor: 'constant-vus',
      vus: adminVUs,
      duration: DURATION,
      exec: 'adminWorkflow',
      tags: { role: 'admin', stage: STAGE },
    },
  };
}

export const options = {
  scenarios: getScenarios(),
  thresholds: {
    http_req_duration: ['p(95)<1500'], // 95% under 1500ms
    http_req_failed: ['rate<0.01'],    // Under 1% errors
    prisma_p2024_errors: ['count==0'], // Zero connection pool timeouts
  },
};

// Valid JPEG header + base64 data URL for ~300KB
// FF D8 FF E0
const JPEG_HEADER = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const SYNTHETIC_300KB_DATA_URL = 'data:image/jpeg;base64,' + JPEG_HEADER.substring(0, 30) + 'A'.repeat(400000);

export default function () {
  // Dispatched by scenario exec
}

// -------------------------------------------------------------
// MEMBER WORKFLOW (PART 5)
// -------------------------------------------------------------
export function memberWorkflow() {
  const vu = __VU;
  const memberKey = memberTokenKeys.length > 0
    ? memberTokenKeys[(vu - 1) % memberTokenKeys.length]
    : `PV-M-${String(3000 + ((vu - 1) % 7000) + 1).padStart(5, '0')}`;
  
  const memberIndex = parseInt(memberKey.replace('PV-M-', ''), 10) || 3001;
  const plotId = `synth-plot-${String(memberIndex).padStart(5, '0')}`;
  const clientIp = `198.51.100.${((vu - 1) % 250) + 1}`;

  const token = tokenPool.members ? tokenPool.members[memberKey] : null;
  if (!token) {
    sleep(2);
    return;
  }

  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Forwarded-For': clientIp,
    Authorization: `Bearer ${token}`,
  };

  group('Member Workflow', () => {
    // 1. Load Plots
    const plotsRes = http.get(`${STAGING_API_URL}/me/plots`, { headers: authHeaders });
    check(plotsRes, { 'member plots status is 200': (r) => r.status === 200 });
    if (plotsRes.status >= 500) serverErrors.add(1);

    // 2. Load Payments
    const paymentsRes = http.get(`${STAGING_API_URL}/me/payments`, { headers: authHeaders });
    check(paymentsRes, { 'member payments status is 200': (r) => r.status === 200 });
    if (paymentsRes.status >= 500) serverErrors.add(1);

    // 3. Load Receipts
    const receiptsRes = http.get(`${STAGING_API_URL}/receipts/me`, { headers: authHeaders });
    check(receiptsRes, { 'member receipts status is 200': (r) => r.status === 200 });
    if (receiptsRes.status >= 500) serverErrors.add(1);

    // 4. Apply Payment Filter
    const filterRes = http.get(`${STAGING_API_URL}/me/payments?status=pending`, { headers: authHeaders });
    check(filterRes, { 'payments filter status is 200': (r) => r.status === 200 });
    if (filterRes.status >= 500) serverErrors.add(1);

    // 5. Submit Synthetic 300KB Receipt (Target member's own plot)
    const submitPayload = {
      plotId,
      paymentType: 'installment',
      paymentKind: 'balloon',
      amount: 50000,
      depositoryBank: 'HBL',
      transactionRef: `SYNTH-TX-${vu}-${Date.now()}`,
      paymentDate: new Date().toISOString(),
      receiptFileUrl: SYNTHETIC_300KB_DATA_URL,
      receiptFileName: 'synthetic_receipt_300k.jpg',
    };

    const submitRes = http.post(
      `${STAGING_API_URL}/receipts`,
      JSON.stringify(submitPayload),
      {
        headers: authHeaders,
        responseCallback: http.expectedStatuses(200, 201, 409),
      }
    );

    check(submitRes, {
      'receipt submission accepted': (r) => r.status === 201 || r.status === 200 || r.status === 409,
    });

    if (submitRes.status === 429) rateLimitHits.add(1);
    if (submitRes.status >= 500) {
      serverErrors.add(1);
      if (submitRes.body && submitRes.body.includes('P2024')) p2024Errors.add(1);
    }

    // 6. Reopen receipts page
    const refreshRes = http.get(`${STAGING_API_URL}/receipts/me`, { headers: authHeaders });
    check(refreshRes, { 'receipts reload status is 200': (r) => r.status === 200 });
    if (refreshRes.status >= 500) serverErrors.add(1);

    // 7. Background think time with jitter (8s - 12s)
    const jitter = Math.random() * 4 - 2;
    sleep(10 + jitter);
  });
}

// -------------------------------------------------------------
// ADMIN WORKFLOW (PART 6)
// -------------------------------------------------------------
export function adminWorkflow() {
  const vu = __VU;
  const adminKey = adminTokenKeys.length > 0
    ? adminTokenKeys[(vu - 1) % adminTokenKeys.length]
    : `loadtest.admin.${String(((vu - 1) % 100) + 1).padStart(3, '0')}`;
  
  const clientIp = `203.0.113.${((vu - 1) % 250) + 1}`;
  const token = tokenPool.admins ? tokenPool.admins[adminKey] : null;

  if (!token) {
    sleep(2);
    return;
  }

  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Forwarded-For': clientIp,
    Authorization: `Bearer ${token}`,
  };

  const adminNum = parseInt(adminKey.replace('loadtest.admin.', ''), 10) || 1;
  // Partition 28 distinct pending receipts per admin to prevent row lock contention
  const receiptNum = (adminNum - 1) * 28 + (__ITER % 28) + 1;
  const receiptId = `synth-rcpt-${String(receiptNum).padStart(6, '0')}`;

  group('Admin Workflow', () => {
    // 1. Receipts Queue Page 1
    const q1Res = http.get(`${STAGING_API_URL}/receipts?status=pending&page=1&pageSize=25`, { headers: authHeaders });
    check(q1Res, { 'admin queue p1 status is 200': (r) => r.status === 200 });
    if (q1Res.status >= 500) serverErrors.add(1);

    // 2. Receipts Queue Page 2
    const q2Res = http.get(`${STAGING_API_URL}/receipts?status=pending&page=2&pageSize=25`, { headers: authHeaders });
    check(q2Res, { 'admin queue p2 status is 200': (r) => r.status === 200 });
    if (q2Res.status >= 500) serverErrors.add(1);

    // 3. Customer Search
    const searchRes = http.get(`${STAGING_API_URL}/customers?page=1&pageSize=25&search=Member`, { headers: authHeaders });
    check(searchRes, { 'customer search status is 200': (r) => r.status === 200 });
    if (searchRes.status >= 500) serverErrors.add(1);

    // 4. Customer Pagination Page 2
    const custPage2Res = http.get(`${STAGING_API_URL}/customers?page=2&pageSize=25`, { headers: authHeaders });
    check(custPage2Res, { 'customer page 2 status is 200': (r) => r.status === 200 });
    if (custPage2Res.status >= 500) serverErrors.add(1);

    // 5. Reservations List
    const resvRes = http.get(`${STAGING_API_URL}/reservations?page=1&pageSize=25`, { headers: authHeaders });
    check(resvRes, { 'reservations status is 200': (r) => r.status === 200 });
    if (resvRes.status >= 500) serverErrors.add(1);

    // 6. Verify Receipt with Idempotency-Key
    const idempotencyKey = `idemp-${vu}-${receiptNum}-${__ITER}`;
    const verifyHeaders = {
      ...authHeaders,
      'Idempotency-Key': idempotencyKey,
    };

    const verifyPayload = JSON.stringify({ notes: 'Load test verification' });

    const verifyRes1 = http.post(
      `${STAGING_API_URL}/receipts/${receiptId}/verify`,
      verifyPayload,
      {
        headers: verifyHeaders,
        responseCallback: http.expectedStatuses(200, 201, 409),
      }
    );

    check(verifyRes1, {
      'receipt verify status is 200/409': (r) => r.status === 200 || r.status === 201 || r.status === 409,
    });

    if (verifyRes1.status === 200 || verifyRes1.status === 201) {
      successfulVerifications.add(1);
    }
    if (verifyRes1.status >= 500) serverErrors.add(1);

    // 7. Replay with identical Idempotency-Key (Idempotency test)
    const verifyRes2 = http.post(
      `${STAGING_API_URL}/receipts/${receiptId}/verify`,
      verifyPayload,
      {
        headers: verifyHeaders,
        responseCallback: http.expectedStatuses(200, 201, 409),
      }
    );

    check(verifyRes2, {
      'receipt replay status is 200/409': (r) => r.status === 200 || r.status === 201 || r.status === 409,
    });

    if (verifyRes2.status === 200 || verifyRes2.status === 201 || verifyRes2.status === 409) {
      idempotentRetries.add(1);
    }
    if (verifyRes2.status >= 500) serverErrors.add(1);

    // 8. Think time with jitter (8s - 12s)
    const jitter = Math.random() * 4 - 2;
    sleep(10 + jitter);
  });
}

export function handleSummary(data) {
  return {
    [`load-tests/results/stage_${STAGE}_summary.json`]: JSON.stringify(data, null, 2),
    stdout: textSummary(data),
  };
}

function textSummary(data) {
  const m = data.metrics;
  const reqDuration = m.http_req_duration ? m.http_req_duration.values : {};
  const reqTotal = m.http_reqs ? m.http_reqs.values.count : 0;
  const reqRate = m.http_reqs ? m.http_reqs.values.rate.toFixed(2) : '0';
  const failedRate = m.http_req_failed ? (m.http_req_failed.values.rate * 100).toFixed(2) : '0';

  return `
==================================================
K6 STAGE ${STAGE} EXECUTION SUMMARY
==================================================
Total Requests: ${reqTotal} (${reqRate} req/s)
Failed Request Rate: ${failedRate}%
Latency (p50): ${reqDuration['p(50)'] ? reqDuration['p(50)'].toFixed(2) + 'ms' : 'N/A'}
Latency (p95): ${reqDuration['p(95)'] ? reqDuration['p(95)'].toFixed(2) + 'ms' : 'N/A'}
Latency (p99): ${reqDuration['p(99)'] ? reqDuration['p(99)'].toFixed(2) + 'ms' : 'N/A'}
Max Latency: ${reqDuration.max ? reqDuration.max.toFixed(2) + 'ms' : 'N/A'}
Rate Limit (429) Hits: ${m.rate_limit_429_hits ? m.rate_limit_429_hits.values.count : 0}
Server Errors (5xx): ${m.server_5xx_errors ? m.server_5xx_errors.values.count : 0}
Prisma P2024 Errors: ${m.prisma_p2024_errors ? m.prisma_p2024_errors.values.count : 0}
Successful Verifications: ${m.successful_verifications ? m.successful_verifications.values.count : 0}
Idempotent Retries: ${m.idempotent_retries ? m.idempotent_retries.values.count : 0}
==================================================
`;
}
