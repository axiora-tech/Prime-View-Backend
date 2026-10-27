import { Module } from '@nestjs/common';
import { SweepService } from './sweep.service';
import { SweepController } from './sweep.controller';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [RealtimeModule],
  controllers: [SweepController],
  providers: [SweepService],
  exports: [SweepService],
})
export class SweepModule {}
