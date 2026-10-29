import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { PrismaModule } from './prisma/prisma.module';
import { CacheModule } from './common/cache/cache.module';
import { AuthModule } from './auth/auth.module';
import { BlocksModule } from './blocks/blocks.module';
import { PlotsModule } from './plots/plots.module';
import { CustomersModule } from './customers/customers.module';
import { MeModule } from './me/me.module';
import { RealtimeModule } from './realtime/realtime.module';
import { ReservationsModule } from './reservations/reservations.module';
import { AdminModule } from './admin/admin.module';
import { ContentModule } from './content/content.module';
import { ReceiptsModule } from './receipts/receipts.module';
import { SweepModule } from './sweep/sweep.module';
import { StorageModule } from './storage/storage.module';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/guards/app-throttler.guard';
import { ServerTimingInterceptor } from './common/interceptors/server-timing.interceptor';
import { SalesModule } from './sales/sales.module';
import { InventoryModule } from './inventory/inventory.module';
import { HealthModule } from './health/health.module';
import { JobsModule } from './jobs/jobs.module';
import { InquiriesModule } from './inquiries/inquiries.module';
import { BookingRequestsModule } from './booking-requests/booking-requests.module';

@Module({
  imports: [
    ThrottlerModule.forRoot([{
      ttl: 60000,
      limit: 120,
    }]),
    PrismaModule,
    CacheModule,
    RealtimeModule,
    AuthModule,
    BlocksModule,
    PlotsModule,
    ReservationsModule,
    CustomersModule,
    MeModule,
    AdminModule,
    ContentModule,
    ReceiptsModule,
    SweepModule,
    StorageModule,
    SalesModule,
    InventoryModule,
    HealthModule,
    JobsModule,
    InquiriesModule,
    BookingRequestsModule,
  ],
  controllers: [],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ServerTimingInterceptor,
    },
  ],
})
export class AppModule {}
