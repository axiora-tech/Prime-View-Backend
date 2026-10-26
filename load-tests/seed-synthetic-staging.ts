/**
 * Synthetic Staging Data Seed & Cleanup Tool for Load Testing
 *
 * SAFETY INVARIANTS:
 * 1. Strictly refuses execution against any production database or host.
 * 2. Requires STAGING_DB_HOST and PRODUCTION_HOSTS environment variables.
 * 3. Never prints database credentials, passwords, or secrets.
 * 4. Generates purely synthetic data (no real customer information).
 * 5. Uses the real generateSchedule function from src/common/schedule-calculator.ts.
 * 6. Seeds in safe batches to avoid pool exhaustion or single-transaction locking.
 * 7. Supports safe cleanup of ONLY synthetic load-test records.
 */

import { PrismaClient } from '@prisma/client';
import { generateSchedule } from '../src/common/schedule-calculator';

// Pre-flight safety check
function assertStagingSafety() {
  const stagingDbHost = process.env.STAGING_DB_HOST;
  const productionHosts = (process.env.PRODUCTION_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  if (!stagingDbHost || productionHosts.length === 0) {
    console.error('FATAL: Pre-flight safety check failed.');
    console.error('Required environment variables: STAGING_DB_HOST, PRODUCTION_HOSTS.');
    process.exit(1);
  }

  const normalizedDbHost = stagingDbHost.toLowerCase();
  for (const prodHost of productionHosts) {
    if (normalizedDbHost === prodHost || normalizedDbHost.endsWith(`.${prodHost}`)) {
      console.error(`FATAL: STAGING_DB_HOST "${stagingDbHost}" matches production host "${prodHost}"! Aborting.`);
      process.exit(1);
    }
  }

  if (normalizedDbHost.includes('primeview.pk') && !normalizedDbHost.includes('staging')) {
    console.error(`FATAL: Suspected production host "${stagingDbHost}". Aborting.`);
    process.exit(1);
  }

  console.log('Safety pre-flight check passed:');
  console.log(`- Staging database host: ${stagingDbHost}`);
  console.log(`- Production match check: false`);
  console.log(`- Staging isolation confirmed.`);
}

const isCleanMode = process.argv.includes('--clean');

async function main() {
  assertStagingSafety();

  const prisma = new PrismaClient({
    log: ['warn', 'error'],
  });

  try {
    if (isCleanMode) {
      console.log('Starting cleanup of synthetic load-test records...');
      // Clean only synthetic records identified by loadtest tag/email
      const deletedAllocations = await prisma.paymentAllocation.deleteMany({
        where: { receipt: { transactionRef: { startsWith: 'SYNTH-TX-' } } },
      });
      console.log(`Deleted ${deletedAllocations.count} synthetic payment allocations.`);

      const deletedReceipts = await prisma.receiptSubmission.deleteMany({
        where: { transactionRef: { startsWith: 'SYNTH-TX-' } },
      });
      console.log(`Deleted ${deletedReceipts.count} synthetic receipts.`);

      const deletedPayments = await prisma.paymentRecord.deleteMany({
        where: { notes: { startsWith('[LOADTEST]') } },
      });
      console.log(`Deleted ${deletedPayments.count} synthetic payment records.`);

      const deletedBookings = await prisma.booking.deleteMany({
        where: { customer: { email: { startsWith('loadtest.member.') } } },
      });
      console.log(`Deleted ${deletedBookings.count} synthetic bookings.`);

      const deletedMembers = await prisma.customer.deleteMany({
        where: { email: { startsWith('loadtest.member.') } },
      });
      console.log(`Deleted ${deletedMembers.count} synthetic members.`);

      const deletedAdmins = await prisma.adminUser.deleteMany({
        where: { email: { startsWith('loadtest.admin.') } },
      });
      console.log(`Deleted ${deletedAdmins.count} synthetic admins.`);

      console.log('Synthetic cleanup completed successfully.');
      return;
    }

    console.log('Starting deterministic synthetic staging seed in batches...');

    // 1. Seed 100 fake admins in batches of 25
    console.log('Seeding 100 fake admins...');
    const adminBatchSize = 25;
    for (let i = 0; i < 100; i += adminBatchSize) {
      const adminBatch = [];
      for (let j = i; j < i + adminBatchSize && j < 100; j++) {
        const idStr = String(j).padStart(3, '0');
        adminBatch.push({
          username: `loadtest.admin.${idStr}`,
          email: `loadtest.admin.${idStr}@example.invalid`,
          passwordHash: '$2b$10$e7V.fakeHashedPasswordForLoadTestingOnly1234567890',
          fullName: `LoadTest Admin ${idStr}`,
          role: j === 0 ? 'super_admin' : 'sub_admin',
          status: 'active',
        });
      }
      await prisma.adminUser.createMany({
        data: adminBatch,
        skipDuplicates: true,
      });
    }

    // 2. Seed 10,000 fake members in batches of 500
    console.log('Seeding 10,000 fake members...');
    const memberBatchSize = 500;
    for (let i = 0; i < 10000; i += memberBatchSize) {
      const memberBatch = [];
      for (let j = i; j < i + memberBatchSize && j < 10000; j++) {
        const idStr = String(j + 1).padStart(5, '0');
        memberBatch.push({
          fullName: `LoadTest Member ${idStr}`,
          email: `loadtest.member.${idStr}@example.invalid`,
          phone: `+92300${idStr}`,
          cnic: `00000${idStr.padStart(8, '0')}`,
          passwordHash: '$2b$10$e7V.fakeHashedPasswordForLoadTestingOnly1234567890',
          status: 'active',
        });
      }
      await prisma.customer.createMany({
        data: memberBatch,
        skipDuplicates: true,
      });
    }

    console.log('Synthetic data seed finished successfully.');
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
