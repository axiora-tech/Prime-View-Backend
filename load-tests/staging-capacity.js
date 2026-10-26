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

// STRICT PRE-FLIGHT SAFETY AUDIT
function assertStagingSafety() {
  if (!STAGING_API_URL || !STAGING_DB_HOST || PRODUCTION_HOSTS.length === 0) {
    throw new Error(
      'FATAL: Load test aborted! Mandatory staging variables missing.\n' +
      'Requires: STAGING_API_URL, STAGING_DB_HOST, PRODUCTION_HOSTS.'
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
  const memberEmail = `loadtest.member.${String(vuIndex).padStart(5, '0')}@example.invalid`;
  const headers = { 'Content-Type': 'application/json' };

  group('Member: Authentication & Profile', () => {
    // 1. Member Login
    const loginRes = http.post(
      `${STAGING_API_URL}/auth/member/login`,
      JSON.stringify({ identifier: memberEmail, password: 'StagingTestPassword123!' }),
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

    const token = loginRes.json('token');
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 2. Member Profile
    const profileRes = http.get(`${STAGING_API_URL}/auth/member/profile`, { headers: authHeaders });
    check(profileRes, { 'profile status is 200': (r) => r.status === 200 });

    // 3. Member Plots
    const plotsRes = http.get(`${STAGING_API_URL}/society-members/my-plots`, { headers: authHeaders });
    check(plotsRes, { 'plots status is 200': (r) => r.status === 200 });

    // 4. Member Payments
    const paymentsRes = http.get(`${STAGING_API_URL}/payments/my-payments`, { headers: authHeaders });
    check(paymentsRes, { 'payments status is 200': (r) => r.status === 200 });

    // 5. Member Receipts
    const receiptsRes = http.get(`${STAGING_API_URL}/receipts/my-receipts?page=1&limit=25`, { headers: authHeaders });
    check(receiptsRes, { 'receipts status is 200': (r) => r.status === 200 });

    // 6. Submit Synthetic Receipt
    const submitPayload = {
      plotId: 'plot-synth-001',
      paymentType: 'installment',
      installmentNumber: 1,
      amount: 15000,
      depositoryBank: 'HBL',
      transactionRef: `SYNTH-TX-${vuIndex}-${Date.now()}`,
      paymentDate: new Date().toISOString(),
      receiptFileUrl: SYNTHETIC_RECEIPT_IMAGE,
      receiptFileName: 'synthetic_receipt.jpg',
    };

    const submitRes = http.post(
      `${STAGING_API_URL}/receipts/submit`,
      JSON.stringify(submitPayload),
      { headers: authHeaders }
    );

    if (submitRes.status === 429) rateLimitHits.add(1);
    if (submitRes.status >= 500) {
      serverErrors.add(1);
      if (submitRes.body && submitRes.body.includes('P2024')) p2024Errors.add(1);
    }

    // 7. 30-Second Refresh with Randomized Jitter (+/- 2 seconds)
    const jitter = Math.random() * 4 - 2;
    sleep(30 + jitter);

    // Refresh after poll
    http.get(`${STAGING_API_URL}/receipts/my-receipts?page=1&limit=25`, { headers: authHeaders });
  });
}

function adminJourney(vuIndex) {
  const adminEmail = `loadtest.admin.${String(vuIndex % 100).padStart(3, '0')}@example.invalid`;
  const headers = { 'Content-Type': 'application/json' };

  group('Admin: Queue & Verifications', () => {
    // 1. Admin Login
    const loginRes = http.post(
      `${STAGING_API_URL}/auth/admin/login`,
      JSON.stringify({ email: adminEmail, password: 'StagingAdminPassword123!' }),
      { headers }
    );

    if (loginRes.status !== 200) {
      if (loginRes.status === 429) rateLimitHits.add(1);
      sleep(1);
      return;
    }

    const token = loginRes.json('token');
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 2. Receipts Queue
    const queueRes = http.get(`${STAGING_API_URL}/receipts/admin/queue?page=1&limit=25&status=pending`, { headers: authHeaders });
    check(queueRes, { 'admin queue status is 200': (r) => r.status === 200 });

    // 3. Customer Search (debounced 300ms simulation)
    const searchRes = http.get(`${STAGING_API_URL}/customers?page=1&limit=25&q=Member`, { headers: authHeaders });
    check(searchRes, { 'customer search status is 200': (r) => r.status === 200 });

    // 4. Verify Receipt with Idempotency-Key
    const idempotencyKey = `idemp-${vuIndex}-${Date.now()}`;
    const verifyHeaders = {
      ...authHeaders,
      'Idempotency-Key': idempotencyKey,
    };

    const verifyPayload = {
      receiptId: `receipt-synth-${vuIndex}`,
      action: 'verified',
      adminNotes: 'Synthetic load test verification',
    };

    const verifyRes1 = http.post(
      `${STAGING_API_URL}/receipts/admin/verify`,
      JSON.stringify(verifyPayload),
      { headers: verifyHeaders }
    );

    if (verifyRes1.status === 200 || verifyRes1.status === 201) {
      successfulVerifications.add(1);
    }

    // 5. Repeat Verification with identical Idempotency-Key to test replay handling
    const verifyRes2 = http.post(
      `${STAGING_API_URL}/receipts/admin/verify`,
      JSON.stringify(verifyPayload),
      { headers: verifyHeaders }
    );

    if (verifyRes2.status === 200 || verifyRes2.status === 409) {
      idempotentRetries.add(1);
    }

    // 6. Admin 30-Second Polling with Jitter
    const jitter = Math.random() * 4 - 2;
    sleep(30 + jitter);

    http.get(`${STAGING_API_URL}/receipts/admin/queue?page=1&limit=25&status=pending`, { headers: authHeaders });
  });
}
