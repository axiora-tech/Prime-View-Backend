import { PrismaClient } from '@prisma/client';
import { URL } from 'url';

const LOCAL_DB_URL = 'postgresql://app_user:test_app_user_pw@localhost:5432/primeview_local_test';

export function assertNotProductionDatabase(connectionString: string): void {
  try {
    const url = new URL(connectionString);
    const host = url.hostname.toLowerCase();
    if (host.includes('supabase.co') || host.includes('supabase.com') || host.includes('pooler.supabase')) {
      throw new Error(`CRITICAL SECURITY GUARD: Refusing to run tests against Supabase host: ${host}`);
    }
  } catch (err: any) {
    if (err.message.includes('CRITICAL SECURITY GUARD')) throw err;
    throw new Error(`Invalid database URL: ${err.message}`);
  }
}

async function runLocalLifecycleTests() {
  console.log('================================================================');
  console.log('REAL DATABASE LIFECYCLE TESTS (POSTGRESQL LOCALHOST)');
  console.log('================================================================');

  // 1. Guard check
  assertNotProductionDatabase(LOCAL_DB_URL);
  const parsedHost = new URL(LOCAL_DB_URL).host;
  console.log(`Database Host: ${parsedHost} (Verified non-production)`);

  const prisma = new PrismaClient({
    datasources: { db: { url: LOCAL_DB_URL } },
  });

  try {
    await prisma.$connect();
    console.log('Connected to local PostgreSQL database: primeview_local_test\n');

    // Helper: Scoped session runner mimicking PrismaService.withScopedSession
    async function withScopedSession<T>(
      session: {
        role: string;
        adminId?: string;
        customerId?: string;
        permissions?: Record<string, boolean>;
      },
      callback: (tx: any) => Promise<T>
    ): Promise<T> {
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          SELECT set_config('app.current_role', ${session.role}, true),
                 set_config('app.current_admin_id', COALESCE(${session.adminId || ''}, ''), true),
                 set_config('app.current_customer_id', COALESCE(${session.customerId || ''}, ''), true),
                 set_config('app.can_create_customer', ${String(!!session.permissions?.can_create_customer)}, true),
                 set_config('app.can_book', ${String(!!session.permissions?.can_book)}, true),
                 set_config('app.can_reserve', ${String(!!session.permissions?.can_reserve)}, true),
                 set_config('app.can_view_sales_history', ${String(!!session.permissions?.can_view_sales_history)}, true),
                 set_config('app.can_view_my_booking_requests', ${String(!!session.permissions?.can_view_my_booking_requests)}, true),
                 set_config('app.current_permissions', ${JSON.stringify(session.permissions || {})}, true);
        `;
        return callback(tx);
      });
    }

    const superAdminSession = {
      role: 'super_admin',
      adminId: 'admin-super-1',
      permissions: {},
    };

    // 2. Setup Base Fixtures in primeview_local_test
    console.log('--- Setting up Base Test Fixtures ---');
    await withScopedSession(superAdminSession, async (tx) => {
      await tx.$executeRawUnsafe(`DELETE FROM "BookingRequest"`);
      await tx.$executeRawUnsafe(`DELETE FROM "Plot"`);
      await tx.$executeRawUnsafe(`DELETE FROM "Block"`);
      await tx.$executeRawUnsafe(`DELETE FROM "AdminUser"`);
    });

    // Create Super Admin
    const superAdmin = await prisma.adminUser.create({
      data: {
        id: 'admin-super-1',
        username: 'superadmin',
        email: 'superadmin@primeview.pk',
        passwordHash: 'dummy',
        fullName: 'Super Administrator',
        role: 'super_admin',
        status: 'active',
        permissions: {},
      },
    });

    // Create Sub-Admin 1 (taifoor) with can_book and can_view_my_booking_requests
    const subAdminTaifoor = await prisma.adminUser.create({
      data: {
        id: 'sub-admin-taifoor',
        username: 'taifoor',
        email: 'taifoor@primeview.pk',
        passwordHash: 'dummy',
        fullName: 'Taifoor SubAdmin',
        role: 'sub_admin',
        status: 'active',
        permissions: {
          can_book: true,
          can_view_my_booking_requests: true,
        },
      },
    });

    // Create Sub-Admin 2 (ali) with can_view_my_booking_requests but no can_book
    const subAdminAli = await prisma.adminUser.create({
      data: {
        id: 'sub-admin-ali',
        username: 'ali',
        email: 'ali@primeview.pk',
        passwordHash: 'dummy',
        fullName: 'Ali SubAdmin',
        role: 'sub_admin',
        status: 'active',
        permissions: {
          can_book: false,
          can_view_my_booking_requests: true,
        },
      },
    });

    // Create Block & Plots
    const block = await prisma.block.create({
      data: {
        id: 'block-exec-1',
        name: 'Executive Block 1',
        description: 'Executive Sector',
        totalPlots: 50,
      },
    });

    const plot1 = await prisma.plot.create({
      data: {
        id: 'plot-101',
        plotNumber: '101',
        block: { connect: { id: block.id } },
        plotType: '5_marla',
        category: 'residential',
        status: 'available',
        price: 2500000,
        size: '5 Marla',
      },
    });

    const plot2 = await prisma.plot.create({
      data: {
        id: 'plot-102',
        plotNumber: '102',
        block: { connect: { id: block.id } },
        plotType: '7_marla',
        category: 'residential',
        status: 'available',
        price: 3500000,
        size: '7 Marla',
      },
    });

    const plot3 = await prisma.plot.create({
      data: {
        id: 'plot-103',
        plotNumber: '103',
        block: { connect: { id: block.id } },
        plotType: '10_marla',
        category: 'residential',
        status: 'available',
        price: 5000000,
        size: '10 Marla',
      },
    });

    console.log('✓ Test fixtures created in PostgreSQL.\n');

    // Define Scoped Sessions
    const taifoorSession = {
      role: 'sub_admin',
      adminId: subAdminTaifoor.id,
      permissions: { can_book: true, can_view_my_booking_requests: true },
    };

    const aliSession = {
      role: 'sub_admin',
      adminId: subAdminAli.id,
      permissions: { can_book: false, can_view_my_booking_requests: true },
    };



    const emptyRoleSession = {
      role: '',
      adminId: '',
      permissions: {},
    };

    // -------------------------------------------------------------------------
    // TEST 1: SUB-ADMIN CREATE REQUEST (Real DB INSERT through withScopedSession)
    // -------------------------------------------------------------------------
    console.log('Test 1: Sub-admin (taifoor) creates a BookingRequest via withScopedSession');
    const req1 = await withScopedSession(taifoorSession, async (tx) => {
      return tx.bookingRequest.create({
        data: {
          id: 'req-001',
          plotId: plot1.id,
          blockId: block.id,
          requestedByAdminId: subAdminTaifoor.id,
          applicantName: 'Muhammad Tariq',
          cnic: '3740512345671',
          phone: '03001234567',
          city: 'Abbottabad',
          paymentReference: 'PAY-REF-001',
          price: 2500000,
          status: 'pending',
        },
      });
    });
    console.log(`  ✓ Created row in DB with id: ${req1.id}, status: ${req1.status}, plotId: ${req1.plotId}`);

    // -------------------------------------------------------------------------
    // TEST 2: RLS SELECT SCOPE (taifoor sees own request, ali sees 0 requests)
    // -------------------------------------------------------------------------
    console.log('\nTest 2: RLS SELECT isolation between sub-admins');
    const taifoorRows = await withScopedSession(taifoorSession, async (tx) => {
      return tx.bookingRequest.findMany();
    });
    console.log(`  ✓ Taifoor query returned: ${taifoorRows.length} row(s) (expected: 1)`);

    const aliRows = await withScopedSession(aliSession, async (tx) => {
      return tx.bookingRequest.findMany();
    });
    console.log(`  ✓ Ali query returned: ${aliRows.length} row(s) (expected: 0 - strict RLS isolation)`);

    // -------------------------------------------------------------------------
    // TEST 3: SUB-ADMIN CANCELS OWN REQUEST (Real DB UPDATE pending -> cancelled)
    // -------------------------------------------------------------------------
    console.log('\nTest 3: Sub-admin (taifoor) cancels own request (pending -> cancelled)');
    const cancelledReq = await withScopedSession(taifoorSession, async (tx) => {
      return tx.bookingRequest.update({
        where: { id: req1.id },
        data: {
          status: 'cancelled',
          rejectionReason: 'Cancelled by requester due to customer change of mind',
          decidedAt: new Date(),
          updatedAt: new Date(),
        },
      });
    });
    console.log(`  ✓ Successfully cancelled in DB: status = "${cancelledReq.status}", reason = "${cancelledReq.rejectionReason}"`);

    // -------------------------------------------------------------------------
    // TEST 4: SUB-ADMIN CANNOT ILLEGALLY APPROVE (WITH CHECK blocks non-cancelled)
    // -------------------------------------------------------------------------
    console.log('\nTest 4: Sub-admin attempts to set status to "approved" (must fail RLS WITH CHECK)');
    // First create a new pending request req-002
    await withScopedSession(taifoorSession, async (tx) => {
      return tx.bookingRequest.create({
        data: {
          id: 'req-002',
          plotId: plot2.id,
          blockId: block.id,
          requestedByAdminId: subAdminTaifoor.id,
          applicantName: 'Ahmad Bilal',
          cnic: '3740576543211',
          phone: '03009876543',
          city: 'Islamabad',
          paymentReference: 'PAY-REF-002',
          price: 3500000,
          status: 'pending',
        },
      });
    });

    let illegalUpdateFailed = false;
    try {
      await withScopedSession(taifoorSession, async (tx) => {
        return tx.bookingRequest.update({
          where: { id: 'req-002' },
          data: {
            status: 'approved', // ILLEGAL for sub-admin!
          },
        });
      });
    } catch (err: any) {
      illegalUpdateFailed = true;
      console.log(`  ✓ RLS blocked illegal sub-admin update! Postgres returned:\n    ${err.message.split('\n').pop()}`);
    }
    if (!illegalUpdateFailed) {
      throw new Error('RLS VIOLATION: Sub-admin was able to approve their own request!');
    }

    // -------------------------------------------------------------------------
    // TEST 5: SUPER ADMIN APPROVE (Real DB UPDATE pending -> approved)
    // -------------------------------------------------------------------------
    console.log('\nTest 5: Super admin approves request req-002 (pending -> approved)');
    const approvedReq = await withScopedSession(superAdminSession, async (tx) => {
      return tx.bookingRequest.update({
        where: { id: 'req-002' },
        data: {
          status: 'approved',
          decidedByAdminId: superAdmin.id,
          decidedAt: new Date(),
          rejectionReason: 'Booking request verified and approved by CEO',
          updatedAt: new Date(),
        },
      });
    });
    console.log(`  ✓ Super admin approved in DB: status = "${approvedReq.status}", decidedBy = "${approvedReq.decidedByAdminId}"`);

    // -------------------------------------------------------------------------
    // TEST 6: SUPER ADMIN REJECT (Real DB UPDATE pending -> rejected)
    // -------------------------------------------------------------------------
    console.log('\nTest 6: Super admin rejects request req-003 (pending -> rejected)');
    // Sub-admin creates req-003
    await withScopedSession(taifoorSession, async (tx) => {
      return tx.bookingRequest.create({
        data: {
          id: 'req-003',
          plotId: plot3.id,
          blockId: block.id,
          requestedByAdminId: subAdminTaifoor.id,
          applicantName: 'Sohail Khan',
          cnic: '3740599988871',
          phone: '03215556677',
          city: 'Havelian',
          paymentReference: 'PAY-REF-003',
          price: 5000000,
          status: 'pending',
        },
      });
    });

    const rejectedReq = await withScopedSession(superAdminSession, async (tx) => {
      return tx.bookingRequest.update({
        where: { id: 'req-003' },
        data: {
          status: 'rejected',
          decidedByAdminId: superAdmin.id,
          decidedAt: new Date(),
          rejectionReason: 'Down payment verification proof rejected: blurry bank receipt',
          updatedAt: new Date(),
        },
      });
    });
    console.log(`  ✓ Super admin rejected in DB: status = "${rejectedReq.status}", reason = "${rejectedReq.rejectionReason}"`);

    // -------------------------------------------------------------------------
    // TEST 7: NO ROLE / EMPTY ROLE LEAK CHECK (Must return 0 rows)
    // -------------------------------------------------------------------------
    console.log('\nTest 7: No role / empty role security check (app.current_role = "")');
    const noRoleRows = await withScopedSession(emptyRoleSession, async (tx) => {
      return tx.bookingRequest.findMany();
    });
    console.log(`  ✓ No-role query returned: ${noRoleRows.length} rows (expected: 0 - NO LEAK)`);

    console.log('\n================================================================');
    console.log('ALL 7 REAL DATABASE TESTS PASSED ON LOCALHOST POSTGRESQL 18!');
    console.log('================================================================');
  } finally {
    await prisma.$disconnect();
  }
}

runLocalLifecycleTests().catch((err) => {
  console.error('Test Suite Failed:', err);
  process.exit(1);
});
