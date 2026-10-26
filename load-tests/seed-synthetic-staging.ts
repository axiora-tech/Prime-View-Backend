/**
 * Synthetic Staging Data Seed & Cleanup Tool for Load Testing
 *
 * SAFETY INVARIANTS:
 * 1. Strictly refuses execution against any production database or host.
 * 2. Requires STAGING_API_URL, STAGING_DB_HOST, and PRODUCTION_HOSTS environment variables.
 * 3. Never prints database credentials, passwords, or secrets.
 * 4. Generates purely synthetic data (no real customer information).
 * 5. Uses the real generateSchedule function from src/common/schedule-calculator.ts.
 * 6. Seeds in safe streaming batches to avoid heap memory or pool connection exhaustion.
 * 7. Supports safe cleanup of ONLY synthetic load-test records via --clean.
 */

import {
  PrismaClient,
  AdminRole,
  PlotCategory,
  PlotStatus,
  PaymentType,
  PaymentKind,
  PaymentStatus,
  AccountStatus,
  RegistrationStatus,
  ReceiptStatus,
} from '@prisma/client';
import { generateSchedule } from '../src/common/schedule-calculator';
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';

// Automatic zero-dependency .env.staging loader
function loadStagingEnv() {
  const stagingEnvPath = path.resolve(process.cwd(), '.env.staging');
  if (fs.existsSync(stagingEnvPath)) {
    const content = fs.readFileSync(stagingEnvPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      process.env[key] = val;
    }
  }
}

loadStagingEnv();

// Pre-flight safety check
function assertStagingSafety() {
  const stagingApiUrl = process.env.STAGING_API_URL;
  const stagingDbHost = process.env.STAGING_DB_HOST;
  const productionHosts = (process.env.PRODUCTION_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const adminPassword = process.env.LOADTEST_ADMIN_PASSWORD;
  const memberPassword = process.env.LOADTEST_MEMBER_PASSWORD;
  const dbUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;

  if (!stagingApiUrl || !stagingDbHost || productionHosts.length === 0) {
    console.error('FATAL: Pre-flight safety check failed.');
    console.error('Required environment variables: STAGING_API_URL, STAGING_DB_HOST, PRODUCTION_HOSTS.');
    console.error('Example:');
    console.error('  STAGING_API_URL=https://prime-view-backend-staging.onrender.com');
    console.error('  STAGING_DB_HOST=db.znanszbbasjfulcdipeo.supabase.co');
    console.error('  PRODUCTION_HOSTS=api.primeview.pk,db.primeview.pk,primeview.pk');
    process.exit(1);
  }

  if (!process.argv.includes('--clean')) {
    if (!adminPassword || !memberPassword) {
      console.error('FATAL: LOADTEST_ADMIN_PASSWORD and LOADTEST_MEMBER_PASSWORD environment variables are required.');
      process.exit(1);
    }
  }

  if (!dbUrl) {
    console.error('FATAL: DATABASE_URL or DIRECT_URL is required to connect to staging DB.');
    process.exit(1);
  }

  let dbHostFromUrl = '';
  let dbUserFromUrl = '';
  try {
    const parsed = new URL(dbUrl);
    dbHostFromUrl = parsed.hostname.toLowerCase();
    dbUserFromUrl = decodeURIComponent(parsed.username || '').toLowerCase();
  } catch {
    console.error('FATAL: Invalid DATABASE_URL format.');
    process.exit(1);
  }

  const normalizedApiUrl = stagingApiUrl.toLowerCase();
  const normalizedDbHost = stagingDbHost.toLowerCase();

  for (const prodHost of productionHosts) {
    if (
      normalizedDbHost === prodHost ||
      normalizedDbHost.endsWith(`.${prodHost}`) ||
      normalizedApiUrl.includes(prodHost) ||
      dbHostFromUrl === prodHost ||
      dbHostFromUrl.endsWith(`.${prodHost}`) ||
      dbHostFromUrl.includes('northeast') ||
      dbHostFromUrl.includes('nnuyccntmxhrkbbsnmwn') ||
      dbUserFromUrl.includes('nnuyccntmxhrkbbsnmwn')
    ) {
      console.error(`FATAL: Target matches production host "${prodHost}"! Aborting.`);
      process.exit(1);
    }
  }

  const isStagingApi =
    normalizedApiUrl.includes('prime-view-backend-staging.onrender.com') ||
    normalizedApiUrl.includes('staging') ||
    normalizedApiUrl.includes('localhost') ||
    normalizedApiUrl.includes('127.0.0.1') ||
    normalizedApiUrl.includes('test');
  const isStagingDb =
    normalizedDbHost.includes('znanszbbasjfulcdipeo') ||
    normalizedDbHost.includes('staging') ||
    normalizedDbHost.includes('localhost') ||
    normalizedDbHost.includes('127.0.0.1') ||
    normalizedDbHost.includes('test');
  const isDbUrlStaging =
    dbHostFromUrl.includes('znanszbbasjfulcdipeo') ||
    dbUserFromUrl.includes('znanszbbasjfulcdipeo') ||
    (dbHostFromUrl.includes('ap-southeast-1.pooler.supabase.com') && dbUserFromUrl.includes('znanszbbasjfulcdipeo')) ||
    dbHostFromUrl.includes('staging') ||
    dbHostFromUrl.includes('localhost') ||
    dbHostFromUrl.includes('127.0.0.1') ||
    dbHostFromUrl.includes('test');

  if (!isStagingApi) {
    console.error(`FATAL: STAGING_API_URL "${stagingApiUrl}" is not recognized as staging! Aborting.`);
    process.exit(1);
  }

  if (!isStagingDb) {
    console.error(`FATAL: STAGING_DB_HOST "${stagingDbHost}" is not recognized as staging! Aborting.`);
    process.exit(1);
  }

  if (!isDbUrlStaging) {
    console.error(`FATAL: DATABASE_URL target is not recognized as staging project znanszbbasjfulcdipeo! Aborting.`);
    process.exit(1);
  }

  if (normalizedDbHost.includes('primeview.pk') && !normalizedDbHost.includes('staging')) {
    console.error(`FATAL: Suspected production host "${stagingDbHost}". Aborting.`);
    process.exit(1);
  }

  let apiHostOnly = '';
  try {
    const parsed = new URL(stagingApiUrl);
    apiHostOnly = parsed.hostname;
  } catch {
    apiHostOnly = stagingApiUrl;
  }

  console.log(`Staging API host: ${apiHostOnly}`);
  console.log(`Staging database host: ${stagingDbHost}`);
  console.log(`Production match: false`);
  console.log(`Safety check: passed`);
}

const isCleanMode = process.argv.includes('--clean');
const isQuickMode = process.argv.includes('--quick'); // For quick validation of script logic

const SYNTHETIC_BLOCKS = [
  { id: 'synth-block-1', name: 'Synthetic Alpha Block', description: 'Synthetic staging block 1', totalPlots: 2000 },
  { id: 'synth-block-2', name: 'Synthetic Beta Block', description: 'Synthetic staging block 2', totalPlots: 2000 },
  { id: 'synth-block-3', name: 'Synthetic Gamma Block', description: 'Synthetic staging block 3', totalPlots: 2000 },
  { id: 'synth-block-4', name: 'Synthetic Delta Block', description: 'Synthetic staging block 4', totalPlots: 2000 },
  { id: 'synth-block-5', name: 'Synthetic Epsilon Block', description: 'Synthetic staging block 5', totalPlots: 2000 },
  { id: 'synth-block-6', name: 'Synthetic Zeta Block', description: 'Synthetic staging block 6', totalPlots: 2000 },
  { id: 'synth-block-7', name: 'Synthetic Eta Block', description: 'Synthetic staging block 7', totalPlots: 2000 },
];

async function main() {
  assertStagingSafety();

  const dbUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
  const prisma = new PrismaClient({
    datasources: dbUrl ? { db: { url: dbUrl } } : undefined,
    log: ['warn', 'error'],
  });

  try {
    // Elevate connection session to super_admin for RLS-protected tables (AdminUser, Plot, etc.)
    try {
      await prisma.$executeRawUnsafe(
        "SELECT set_config('app.current_role', 'super_admin', false), set_config('app.current_admin_id', 'synth-admin-001', false)"
      );
    } catch {
      // Ignored if target DB does not use custom RLS settings
    }
    if (isCleanMode) {
      console.log('Starting cleanup of synthetic load-test records...');

      const deletedAllocations = await prisma.paymentAllocation.deleteMany({
        where: { receipt: { transactionRef: { startsWith: 'SYNTH-TX-' } } },
      });
      console.log(`Deleted ${deletedAllocations.count} synthetic payment allocations.`);

      const deletedReceipts = await prisma.receiptSubmission.deleteMany({
        where: { transactionRef: { startsWith: 'SYNTH-TX-' } },
      });
      console.log(`Deleted ${deletedReceipts.count} synthetic receipts.`);

      const deletedPayments = await prisma.paymentRecord.deleteMany({
        where: { booking: { id: { startsWith: 'synth-bk-' } } },
      });
      console.log(`Deleted ${deletedPayments.count} synthetic payment records.`);

      const deletedBookings = await prisma.booking.deleteMany({
        where: { id: { startsWith: 'synth-bk-' } },
      });
      console.log(`Deleted ${deletedBookings.count} synthetic bookings.`);

      const deletedPlots = await prisma.plot.deleteMany({
        where: { id: { startsWith: 'synth-plot-' } },
      });
      console.log(`Deleted ${deletedPlots.count} synthetic plots.`);

      const deletedBlocks = await prisma.block.deleteMany({
        where: { id: { startsWith: 'synth-block-' } },
      });
      console.log(`Deleted ${deletedBlocks.count} synthetic blocks.`);

      const deletedMembers = await prisma.customer.deleteMany({
        where: { email: { startsWith: 'loadtest.member.' } },
      });
      console.log(`Deleted ${deletedMembers.count} synthetic members.`);

      const deletedAdmins = await prisma.adminUser.deleteMany({
        where: { email: { startsWith: 'loadtest.admin.' } },
      });
      console.log(`Deleted ${deletedAdmins.count} synthetic admins.`);

      console.log('Synthetic cleanup completed successfully.');
      return;
    }

    const totalAdmins = isQuickMode ? 10 : 100;
    const totalMembers = isQuickMode ? 100 : 10000;
    const totalBookings = isQuickMode ? 104 : 10417; // 10,417 * 48 rows = 500,016 payment rows
    const totalPendingReceipts = isQuickMode ? 30 : 3000;

    console.log(`Starting deterministic synthetic staging seed...`);
    console.log(`Scale: ${totalAdmins} admins, ${totalMembers} members, 7 blocks, ${totalBookings} bookings, ~${totalBookings * 48} payments, ${totalPendingReceipts} receipts.`);

    const adminPasswordHash = process.env.LOADTEST_ADMIN_PASSWORD
      ? bcrypt.hashSync(process.env.LOADTEST_ADMIN_PASSWORD, 10)
      : '';
    const memberPasswordHash = process.env.LOADTEST_MEMBER_PASSWORD
      ? bcrypt.hashSync(process.env.LOADTEST_MEMBER_PASSWORD, 10)
      : '';

    // 1. Seed 7 Blocks
    console.log('Seeding 7 synthetic blocks...');
    for (const block of SYNTHETIC_BLOCKS) {
      await prisma.block.upsert({
        where: { id: block.id },
        update: { name: block.name, description: block.description, totalPlots: block.totalPlots },
        create: block,
      });
    }

    // 2. Seed Fake Admins (1 super_admin, 99 sub_admins)
    console.log(`Seeding ${totalAdmins} fake admins...`);
    const adminBatchSize = 50;
    for (let i = 0; i < totalAdmins; i += adminBatchSize) {
      const adminBatch = [];
      for (let j = i; j < i + adminBatchSize && j < totalAdmins; j++) {
        const idStr = String(j + 1).padStart(3, '0');
        adminBatch.push({
          id: `synth-admin-${idStr}`,
          username: `loadtest.admin.${idStr}`,
          email: `loadtest.admin.${idStr}@example.invalid`,
          passwordHash: adminPasswordHash,
          fullName: `LoadTest Admin ${idStr}`,
          role: j === 0 ? ('super_admin' as AdminRole) : ('sub_admin' as AdminRole),
          status: 'active',
          permissions: {
            can_reserve: true,
            can_book: true,
            can_create_customer: true,
            can_edit_content: true,
            can_verify_receipts: true,
            can_view_customers: true,
          },
        });
      }
      await prisma.adminUser.createMany({
        data: adminBatch,
        skipDuplicates: true,
      });
    }

    // 3. Seed Fake Members
    console.log(`Seeding ${totalMembers} fake members...`);
    const memberBatchSize = 1000;
    for (let i = 0; i < totalMembers; i += memberBatchSize) {
      const memberBatch = [];
      for (let j = i; j < i + memberBatchSize && j < totalMembers; j++) {
        const idStr = String(j + 1).padStart(5, '0');
        memberBatch.push({
          id: `synth-cust-${idStr}`,
          fullName: `LoadTest Member ${idStr}`,
          email: `loadtest.member.${idStr}@example.invalid`,
          phone: `+92300${idStr}`,
          cnic: `99999${idStr.padStart(8, '0')}`,
          membershipNo: `PV-M-${idStr}`,
          registrationStatus: 'complete' as RegistrationStatus,
          accountStatus: 'active' as AccountStatus,
          passwordHash: memberPasswordHash,
          credentialsPending: false,
          termsAccepted: true,
        });
      }
      await prisma.customer.createMany({
        data: memberBatch,
        skipDuplicates: true,
      });
    }

    // 4. Seed Synthetic Plots
    console.log(`Seeding ${totalBookings} synthetic plots...`);
    const plotBatchSize = 1000;
    for (let i = 0; i < totalBookings; i += plotBatchSize) {
      const plotBatch = [];
      for (let j = i; j < i + plotBatchSize && j < totalBookings; j++) {
        const idStr = String(j + 1).padStart(5, '0');
        const blockId = SYNTHETIC_BLOCKS[j % SYNTHETIC_BLOCKS.length].id;
        const custId = `synth-cust-${String((j % totalMembers) + 1).padStart(5, '0')}`;
        plotBatch.push({
          id: `synth-plot-${idStr}`,
          blockId: blockId,
          plotNumber: `SP-${idStr}`,
          plotType: '10_marla',
          category: 'residential' as PlotCategory,
          size: '10 Marla',
          price: 5000000,
          status: 'booked' as PlotStatus,
          currentOwnerId: custId,
        });
      }
      await prisma.plot.createMany({
        data: plotBatch,
        skipDuplicates: true,
      });
    }

    // 5. Seed Synthetic Bookings
    console.log(`Seeding ${totalBookings} synthetic bookings...`);
    const bookingBatchSize = 1000;
    for (let i = 0; i < totalBookings; i += bookingBatchSize) {
      const bookingBatch = [];
      for (let j = i; j < i + bookingBatchSize && j < totalBookings; j++) {
        const idStr = String(j + 1).padStart(5, '0');
        const custId = `synth-cust-${String((j % totalMembers) + 1).padStart(5, '0')}`;
        const adminId = `synth-admin-${String((j % totalAdmins) + 1).padStart(3, '0')}`;
        bookingBatch.push({
          id: `synth-bk-${idStr}`,
          customerId: custId,
          plotId: `synth-plot-${idStr}`,
          paymentType: 'installment' as PaymentType,
          status: 'active',
          registrationStatus: 'complete' as RegistrationStatus,
          bookingDate: new Date('2025-01-01T12:00:00.000Z'),
          confirmationDate: new Date('2025-01-05T12:00:00.000Z'),
          installmentPlan: {
            totalPayment: 5000000,
            downpayment: 1250000,
            planYears: 4,
            paidAfterEveryMonths: 1,
            numberOfInstallments: 48,
          },
          createdByAdminId: adminId,
        });
      }
      await prisma.booking.createMany({
        data: bookingBatch,
        skipDuplicates: true,
      });
    }

    // 6. Generate Installment Schedules & Seed ~500,000 Payment Records
    console.log(`Generating installment schedules via real generateSchedule() and inserting payment rows...`);
    // Pre-calculate canonical 4-year schedule rows using real schedule calculator
    const canonicalSchedule = generateSchedule({
      plotPriceRupees: 5000000,
      planYears: 4,
      bookingDate: new Date('2025-01-01T12:00:00.000Z'),
      scheduleVersion: 2,
    });

    async function executeWithRetry<T>(fn: () => Promise<T>, retries = 5, delayMs = 1500): Promise<T> {
      let lastErr: any;
      for (let attempt = 1; attempt <= retries; attempt++) {
        try {
          return await fn();
        } catch (err: any) {
          lastErr = err;
          const isTransient =
            err?.message?.includes('closed the connection') ||
            err?.message?.includes('ConnectionReset') ||
            err?.message?.includes('10054') ||
            err?.message?.includes('P1001') ||
            err?.message?.includes('P2024') ||
            err?.message?.includes('timeout') ||
            err?.code === 'P1001' ||
            err?.code === 'P2024';
          if (isTransient && attempt < retries) {
            await new Promise((res) => setTimeout(res, delayMs * attempt));
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    }

    const paymentChunkBookings = 20; // 20 bookings * 48 rows = 960 payment records per batch (safe for pooler)
    let totalPaymentsCreated = 0;

    for (let i = 0; i < totalBookings; i += paymentChunkBookings) {
      const paymentBatch = [];
      const endBookingIndex = Math.min(i + paymentChunkBookings, totalBookings);

      for (let j = i; j < endBookingIndex; j++) {
        const bkIdStr = String(j + 1).padStart(5, '0');
        const bkId = `synth-bk-${bkIdStr}`;

        for (const row of canonicalSchedule.rows) {
          const isPaid = row.seq <= 2;
          paymentBatch.push({
            id: `synth-pmt-${bkIdStr}-${row.seq}`,
            bookingId: bkId,
            feeType: row.feeType,
            installmentNumber: row.installmentNumber,
            dueDate: row.dueDate,
            amount: row.amount,
            paidAmount: isPaid ? row.amount : 0,
            paidDate: isPaid ? new Date('2025-01-10T12:00:00.000Z') : null,
            transactionRef: isPaid ? `SYNTH-PAY-${bkIdStr}-${row.seq}` : null,
            status: isPaid ? ('paid' as PaymentStatus) : ('pending' as PaymentStatus),
          });
        }
      }

      await executeWithRetry(() =>
        prisma.paymentRecord.createMany({
          data: paymentBatch,
          skipDuplicates: true,
        })
      );

      totalPaymentsCreated += paymentBatch.length;
      if (totalPaymentsCreated % 25000 === 0 || totalPaymentsCreated === totalBookings * 48) {
        console.log(`Inserted ${totalPaymentsCreated} / ${totalBookings * 48} synthetic payment rows...`);
      }
    }

    // 7. Seed 3,000 Synthetic Pending Receipts (with metadata and synthetic test image URLs)
    console.log(`Seeding ${totalPendingReceipts} synthetic pending receipts...`);
    const banks = ['HBL', 'Meezan Bank', 'Allied Bank', 'MCB Bank', 'Bank Alfalah'];
    const receiptBatchSize = 500;

    for (let i = 0; i < totalPendingReceipts; i += receiptBatchSize) {
      const receiptBatch = [];
      for (let j = i; j < i + receiptBatchSize && j < totalPendingReceipts; j++) {
        const slipId = String(j + 1).padStart(6, '0');
        const bkIndex = j % totalBookings;
        const memberIndex = j % totalMembers;
        const bkIdStr = String(bkIndex + 1).padStart(5, '0');
        const custIdStr = String(memberIndex + 1).padStart(5, '0');

        receiptBatch.push({
          id: `synth-rcpt-${slipId}`,
          customerId: `synth-cust-${custIdStr}`,
          bookingId: `synth-bk-${bkIdStr}`,
          paymentRecordId: `synth-pmt-${bkIdStr}-3`, // 3rd installment (pending)
          depositoryBank: banks[j % banks.length],
          transactionRef: `SYNTH-TX-${slipId}`,
          slipNumber: `SYNTH-SLIP-${slipId}`,
          paymentDate: new Date('2026-03-01T10:00:00.000Z'),
          amount: 104166.67,
          paymentKind: 'regular' as PaymentKind,
          status: 'pending' as ReceiptStatus,
          receiptFileUrl: 'https://staging-storage.primeview.invalid/synthetic-receipts/synth-receipt-test-image.jpg',
          previewData: {
            synthetic: true,
            loadTestBatch: 'phase-12',
            notes: 'Synthetic pending receipt for staging load test',
            metadataVersion: 1,
            generatedAt: new Date().toISOString(),
          },
          uploadedAt: new Date('2026-03-01T10:00:00.000Z'),
        });
      }

      await executeWithRetry(() =>
        prisma.receiptSubmission.createMany({
          data: receiptBatch,
          skipDuplicates: true,
        })
      );
    }

    console.log('Synthetic staging seed completed successfully!');
    console.log(`Summary of seeded data:`);
    console.log(`- Blocks: 7`);
    console.log(`- Admins: ${totalAdmins}`);
    console.log(`- Members: ${totalMembers}`);
    console.log(`- Plots: ${totalBookings}`);
    console.log(`- Bookings: ${totalBookings}`);
    console.log(`- Payments: ${totalPaymentsCreated}`);
    console.log(`- Pending Receipts: ${totalPendingReceipts}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Seed tool error:', err.message);
    process.exit(1);
  });
}
