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
const PRODUCTION_HOSTS = (__ENV.PRODUCTION_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const LOADTEST_ADMIN_PASSWORD = __ENV.LOADTEST_ADMIN_PASSWORD;
const LOADTEST_MEMBER_PASSWORD = __ENV.LOADTEST_MEMBER_PASSWORD;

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

  const urlPattern = /^https?:\/\/([^\/:]+)/i;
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

// Run assertion immediately at script initialization
assertStagingSafety();

export const options = {
  scenarios: {
    // Stage 1: Baseline (50 members, 100 admins)
    baseline: {
      executor: 'constant-vus',
      vus: 150,
      duration: '3m',
      startTime: '0s',
      tags: { scenario: 'baseline' },
    },
    // Stage 2: 100 members, 100 admins
    stage_200: {
      executor: 'constant-vus',
      vus: 200,
      duration: '3m',
      startTime: '3m',
      tags: { scenario: 'stage_200' },
    },
    // Stage 3: 200 members, 100 admins
    stage_300: {
      executor: 'constant-vus',
      vus: 300,
      duration: '3m',
      startTime: '6m',
      tags: { scenario: 'stage_300' },
    },
    // Stage 4: Spike (0 to 300 members in 2 minutes)
    spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2m', target: 300 },
        { duration: '2m', target: 300 },
        { duration: '1m', target: 0 },
      ],
      startTime: '9m',
      tags: { scenario: 'spike' },
    },
    // Stage 5: Soak (150 members for 30 minutes)
    soak: {
      executor: 'constant-vus',
      vus: 150,
      duration: '30m',
      startTime: '14m',
      tags: { scenario: 'soak' },
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<1500'], // 95% under 1500ms
    http_req_failed: ['rate<0.01'],    // Under 1% errors
    prisma_p2024_errors: ['count==0'], // Zero connection pool timeouts
  },
};

// Synthetic 300KB Base64 JPEG Payload
const SYNTHETIC_RECEIPT_IMAGE = 'data:image/jpeg;base64,' + 'A'.repeat(400000);

export default function () {
  const isMember = __VU % 2 === 0;
  const userIndex = __VU;

  if (isMember) {
    memberJourney(userIndex);
  } else {
    adminJourney(userIndex);
  }
}

function memberJourney(vuIndex) {
  const memberIndex = ((vuIndex - 1) % 10000) + 1;
  const membershipNo = `PV-M-${String(memberIndex).padStart(5, '0')}`;
  const headers = { 'Content-Type': 'application/json' };

  group('Member: Authentication & Portal', () => {
    // 1. Member Login
    const loginRes = http.post(
      `${STAGING_API_URL}/auth/member/login`,
      JSON.stringify({ membershipNo, password: LOADTEST_MEMBER_PASSWORD }),
      { headers }
    );

    check(loginRes, {
      'login status is 200 or 401': (r) => r.status === 200 || r.status === 401,
    });

    if (loginRes.status === 429) rateLimitHits.add(1);
    if (loginRes.status >= 500) serverErrors.add(1);

    if (loginRes.status !== 200) {
      sleep(1);
      return;
    }

    const token = loginRes.json('access_token');
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 2. Member Plots
    const plotsRes = http.get(`${STAGING_API_URL}/me/plots`, { headers: authHeaders });
    check(plotsRes, { 'plots status is 200': (r) => r.status === 200 });

    // 3. Member Payments
    const paymentsRes = http.get(`${STAGING_API_URL}/me/payments`, { headers: authHeaders });
    check(paymentsRes, { 'payments status is 200': (r) => r.status === 200 });

    // 4. Member Receipts
    const receiptsRes = http.get(`${STAGING_API_URL}/receipts/me`, { headers: authHeaders });
    check(receiptsRes, { 'receipts status is 200': (r) => r.status === 200 });

    // 5. Submit Synthetic Receipt
    const plotId = `synth-plot-${String(((vuIndex - 1) % 10417) + 1).padStart(5, '0')}`;
    const submitPayload = {
      plotId,
      paymentType: 'installment',
      paymentKind: 'regular',
      installmentNumber: 3,
      amount: 104167,
      depositoryBank: 'HBL',
      transactionRef: `SYNTH-TX-${vuIndex}-${Date.now()}`,
      paymentDate: new Date().toISOString(),
      receiptFileUrl: 'https://staging-storage.primeview.invalid/synthetic-receipts/synth-receipt-test-image.jpg',
      receiptFileName: 'synthetic_receipt.jpg',
    };

    const submitRes = http.post(
      `${STAGING_API_URL}/receipts`,
      JSON.stringify(submitPayload),
      { headers: authHeaders }
    );

    if (submitRes.status === 429) rateLimitHits.add(1);
    if (submitRes.status >= 500) {
      serverErrors.add(1);
      if (submitRes.body && submitRes.body.includes('P2024')) p2024Errors.add(1);
    }

    // 6. 30-Second Refresh with Randomized Jitter (+/- 2 seconds)
    const jitter = Math.random() * 4 - 2;
    sleep(30 + jitter);

    // Refresh after poll
    http.get(`${STAGING_API_URL}/receipts/me`, { headers: authHeaders });
  });
}

function adminJourney(vuIndex) {
  const adminIndex = ((vuIndex - 1) % 100) + 1;
  const username = `loadtest.admin.${String(adminIndex).padStart(3, '0')}`;
  const headers = { 'Content-Type': 'application/json' };

  group('Admin: Queue & Verifications', () => {
    // 1. Admin Login
    const loginRes = http.post(
      `${STAGING_API_URL}/auth/admin/login`,
      JSON.stringify({ username, password: LOADTEST_ADMIN_PASSWORD }),
      { headers }
    );

    if (loginRes.status !== 200) {
      if (loginRes.status === 429) rateLimitHits.add(1);
      sleep(1);
      return;
    }

    const token = loginRes.json('access_token');
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 2. Receipts Queue
    const queueRes = http.get(`${STAGING_API_URL}/receipts?status=pending&page=1&pageSize=25`, { headers: authHeaders });
    check(queueRes, { 'admin queue status is 200': (r) => r.status === 200 });

    // 3. Customer Search (debounced 300ms simulation)
    const searchRes = http.get(`${STAGING_API_URL}/customers?page=1&pageSize=25&search=Member`, { headers: authHeaders });
    check(searchRes, { 'customer search status is 200': (r) => r.status === 200 });

    // 4. Verify Receipt with Idempotency-Key
    const idempotencyKey = `idemp-${vuIndex}-${Date.now()}`;
    const verifyHeaders = {
      ...authHeaders,
      'Idempotency-Key': idempotencyKey,
    };

    const receiptIndex = ((vuIndex - 1) % 3000) + 1;
    const receiptId = `synth-rcpt-${String(receiptIndex).padStart(6, '0')}`;

    const verifyPayload = {
      notes: 'Synthetic load test verification',
    };

    const verifyRes1 = http.post(
      `${STAGING_API_URL}/receipts/${receiptId}/verify`,
      JSON.stringify(verifyPayload),
      { headers: verifyHeaders }
    );

    if (verifyRes1.status === 200 || verifyRes1.status === 201) {
      successfulVerifications.add(1);
    }

    // 5. Repeat Verification with identical Idempotency-Key to test replay handling
    const verifyRes2 = http.post(
      `${STAGING_API_URL}/receipts/${receiptId}/verify`,
      JSON.stringify(verifyPayload),
      { headers: verifyHeaders }
    );

    if (verifyRes2.status === 200 || verifyRes2.status === 409) {
      idempotentRetries.add(1);
    }

    // 6. Admin 30-Second Polling with Jitter
    const jitter = Math.random() * 4 - 2;
    sleep(30 + jitter);

    http.get(`${STAGING_API_URL}/receipts?status=pending&page=1&pageSize=25`, { headers: authHeaders });
  });
}

