import { Module } from '@nestjs/common';
import { BookingRequestsController } from './booking-requests.controller';
import { BookingRequestsService } from './booking-requests.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [RealtimeModule],
  controllers: [BookingRequestsController],
  providers: [BookingRequestsService, PrismaService],
  exports: [BookingRequestsService],
})
export class BookingRequestsModule {}
