import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuthModule } from '../src/auth/auth.module';
import { BlocksModule } from '../src/blocks/blocks.module';
import { PlotsModule } from '../src/plots/plots.module';
import { ReservationsModule } from '../src/reservations/reservations.module';
import { CustomersModule } from '../src/customers/customers.module';
import { MeModule } from '../src/me/me.module';
import { AdminModule } from '../src/admin/admin.module';
import { ContentModule } from '../src/content/content.module';
import { ReceiptsModule } from '../src/receipts/receipts.module';
import { SweepModule } from '../src/sweep/sweep.module';
import { StorageModule } from '../src/storage/storage.module';
import { SalesModule } from '../src/sales/sales.module';
import { InventoryModule } from '../src/inventory/inventory.module';
import { HealthModule } from '../src/health/health.module';
import { JobsModule } from '../src/jobs/jobs.module';
import { InquiriesModule } from '../src/inquiries/inquiries.module';
import { BookingRequestsModule } from '../src/booking-requests/booking-requests.module';

describe('PrismaService Global Singleton Test Suite', () => {
  test('All NestJS feature modules resolve to the EXACT SAME PrismaService instance', async () => {
    process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:5433/primeview_staging?schema=public';
    process.env.DIRECT_URL = process.env.DATABASE_URL;
    process.env.JWT_SECRET = 'a_very_long_test_jwt_secret_with_sufficient_entropy_for_nest_auth_32char';
    process.env.RECEIPT_HMAC_SECRET_V1 = 'test_secret_hmac_v1_for_manual_receipts_99999';

    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });

    const modules = [
      { name: 'AppModule', cls: AppModule },
      { name: 'AuthModule', cls: AuthModule },
      { name: 'BlocksModule', cls: BlocksModule },
      { name: 'PlotsModule', cls: PlotsModule },
      { name: 'ReservationsModule', cls: ReservationsModule },
      { name: 'CustomersModule', cls: CustomersModule },
      { name: 'MeModule', cls: MeModule },
      { name: 'AdminModule', cls: AdminModule },
      { name: 'ContentModule', cls: ContentModule },
      { name: 'ReceiptsModule', cls: ReceiptsModule },
      { name: 'SweepModule', cls: SweepModule },
      { name: 'StorageModule', cls: StorageModule },
      { name: 'SalesModule', cls: SalesModule },
      { name: 'InventoryModule', cls: InventoryModule },
      { name: 'HealthModule', cls: HealthModule },
      { name: 'JobsModule', cls: JobsModule },
      { name: 'InquiriesModule', cls: InquiriesModule },
      { name: 'BookingRequestsModule', cls: BookingRequestsModule },
    ];

    const rootPrisma = app.get(PrismaService);
    assert.ok(rootPrisma, 'Root PrismaService must exist');

    for (const m of modules) {
      const modulePrisma = app.select(m.cls).get(PrismaService, { strict: false });
      assert.strictEqual(
        modulePrisma,
        rootPrisma,
        `Module [${m.name}] must resolve to the identical global PrismaService instance reference`
      );
    }

    await app.close();
  });
});
