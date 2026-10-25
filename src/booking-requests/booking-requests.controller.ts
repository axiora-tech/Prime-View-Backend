import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { BookingRequestsService } from './booking-requests.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { CurrentSession } from '../common/decorators/current-session.decorator';
import { CreateBookingRequestDto } from './dto/create-booking-request.dto';
import { RejectBookingRequestDto } from './dto/reject-booking-request.dto';
import { RequirePermission } from '../common/decorators/require-permission.decorator';

@Controller('booking-requests')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class BookingRequestsController {
  constructor(private readonly service: BookingRequestsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('can_book')
  async createRequest(
    @Body() dto: CreateBookingRequestDto,
    @CurrentSession() session: any,
  ) {
    return this.service.createRequest(dto, session);
  }

  @Get('my')
  @RequirePermission('can_view_my_booking_requests')
  async getMyRequests(
    @Query() query: { status?: string; page?: string; pageSize?: string },
    @CurrentSession() session: any,
  ) {
    return this.service.getMyRequests(session, query);
  }

  @Get()
  async getAllRequests(
    @Query() query: { status?: string; page?: string; pageSize?: string },
    @CurrentSession() session: any,
  ) {
    return this.service.getAllRequests(session, query);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('can_view_my_booking_requests')
  async cancelRequest(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.service.cancelRequest(id, session);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectRequest(
    @Param('id') id: string,
    @Body() dto: RejectBookingRequestDto,
    @CurrentSession() session: any,
  ) {
    return this.service.rejectRequest(id, dto, session);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approveRequest(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.service.approveRequest(id, session);
  }
}
