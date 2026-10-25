import { PrismaClient } from '@prisma/client';
import { eliteSeedPlots } from '../../prisma/data/eliteSeedPlots';

const prisma = new PrismaClient({
  datasources: { db: { url: 'postgresql://postgres:mashwani@localhost:5432/primeview_local_test' } }
});

async function seed() {
  console.log('Seeding elite block and plots into primeview_local_test...');

  // Ensure block exists
  await prisma.block.upsert({
    where: { id: 'elite' },
    update: {},
    create: {
      id: 'elite',
      name: 'Elite Block',
      description: 'Exclusive sector designed for serenity and privacy.',
      totalPlots: 256,
    }
  });

  // Ensure taifoor admin exists
  await prisma.adminUser.upsert({
    where: { id: 'sub-admin-taifoor' },
    update: {},
    create: {
      id: 'sub-admin-taifoor',
      username: 'taifoor',
      email: 'taifoor@primeview.pk',
      passwordHash: 'dummy',
      fullName: 'Taifoor SubAdmin',
      role: 'sub_admin',
      status: 'active',
      permissions: { can_book: true, can_view_my_booking_requests: true }
    }
  });

  // Seed plots
  for (const sp of eliteSeedPlots) {
    await prisma.plot.upsert({
      where: { id: sp.id },
      update: {},
      create: {
        id: sp.id,
        block: { connect: { id: 'elite' } },
        plotNumber: sp.plotNumber,
        plotType: sp.plotType || 'standard',
        category: sp.category as any,
        size: sp.size,
        price: sp.price || 0,
        status: sp.status as any,
        amenityName: sp.amenityName,
      }
    });
  }

  // Set plot-el-152 lock state to booking_request_pending
  await prisma.plot.update({
    where: { id: 'plot-el-152' },
    data: {
      lockedBy: 'sub-admin-taifoor',
      lockedByName: 'Taifoor SubAdmin',
      lockedAt: new Date(Date.now() - 25 * 60 * 1000), // 25 mins ago
      lockReason: 'booking_request_pending',
    }
  });

  // Create real BookingRequest row
  await prisma.bookingRequest.upsert({
    where: { id: 'req-pending-152' },
    update: {},
    create: {
      id: 'req-pending-152',
      plotId: 'plot-el-152',
      blockId: 'elite',
      requestedByAdminId: 'sub-admin-taifoor',
      applicantName: 'Kamran Abbasi',
      cnic: '1310112345671',
      phone: '03001234567',
      city: 'Abbottabad',
      paymentReference: 'PR-152',
      price: 2800000,
      status: 'pending',
      createdAt: new Date(Date.now() - 25 * 60 * 1000),
    }
  });

  console.log('✓ Successfully seeded elite plots and set plot-el-152 to real pending booking request!');
}

seed().catch(console.error).finally(() => prisma.$disconnect());
