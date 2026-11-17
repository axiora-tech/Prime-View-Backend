import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Query,
  Param,
  Body,
  UseGuards,
  HttpCode,
  HttpStatus,
  ForbiddenException,
} from '@nestjs/common';
import { PlotsService } from './plots.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { CurrentSession } from '../common/decorators/current-session.decorator';
import { ReservePlotDto } from './dto/reserve-plot.dto';
import { BookPlotDto } from './dto/book-plot.dto';
import { TogglePlotAdjustmentDto } from './dto/toggle-adjustment.dto';
import { ApplyPlotDisputeDto } from './dto/apply-plot-dispute.dto';
import { ResolvePlotDisputeDto } from './dto/resolve-plot-dispute.dto';
import { UpdatePlotPriceDto } from './dto/update-plot-price.dto';

import { AcquireLockDto } from './dto/acquire-lock.dto';
import { RequirePermission } from '../common/decorators/require-permission.decorator';

@Controller('plots')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class PlotsController {
  constructor(private readonly plotsService: PlotsService) {}

  @Get()
  async findAll(@Query('blockId') blockId: string, @Query('search') search: string, @CurrentSession() session: any) {
    if (session.role !== 'super_admin') {
      const hasMasterPlanOrBookingAccess = Boolean(
        session.permissions?.can_view_master_plan ||
        (session.permissions?.can_reserve && session.permissions?.can_book),
      );
      const hasCustomerBookingAccess = Boolean(
        !blockId &&
        typeof search === 'string' &&
        search.trim().length > 0 &&
        session.permissions?.can_create_customer &&
        session.permissions?.can_view_customers,
      );
      if (!hasMasterPlanOrBookingAccess && !hasCustomerBookingAccess) {
        throw new ForbiddenException({
          reason: 'PERMISSION_DENIED',
          message: 'You do not have permission to view the master plan',
        });
      }
    }
    return this.plotsService.findAll(blockId, session, search);
  }

  @Get('sync/locks')
  @RequirePermission('can_view_master_plan')
  async getBlockLocks(@Query('blockId') blockId: string, @CurrentSession() session: any) {
    return this.plotsService.getBlockLocks(blockId, session);
  }

  @Get(':id')
  @RequirePermission('can_view_master_plan')
  async findOne(@Param('id') id: string, @CurrentSession() session: any) {
    return this.plotsService.findOne(id, session);
  }

  @Post(':id/lock')
  @HttpCode(HttpStatus.OK)
  async acquireLock(
    @Param('id') id: string,
    @Body() dto: AcquireLockDto,
    @CurrentSession() session: any,
  ) {
    if (session.role !== 'super_admin') {
      const reason = dto?.reason || 'book';
      const hasPermission =
        reason === 'reserve'
          ? Boolean(session.permissions?.can_reserve)
          : reason === 'book'
          ? Boolean(session.permissions?.can_book)
          : Boolean(session.permissions?.can_reserve || session.permissions?.can_book);
      if (!hasPermission) {
        throw new ForbiddenException({
          reason: 'PERMISSION_DENIED',
          message: 'You do not have permission to lock plots for reservation or booking.',
        });
      }
    }
    return this.plotsService.acquireLock(id, dto, session);
  }

  @Delete(':id/lock')
  @HttpCode(HttpStatus.OK)
  async releaseLock(@Param('id') id: string, @CurrentSession() session: any) {
    return this.plotsService.releaseLock(id, session);
  }

  @Post(':id/reserve')
  @RequirePermission('can_reserve')
  @HttpCode(HttpStatus.CREATED)
  async reservePlot(
    @Param('id') id: string,
    @Body() dto: ReservePlotDto,
    @CurrentSession() session: any,
  ) {
    return this.plotsService.reservePlot(id, dto, session);
  }

  @Post(':id/book')
  @RequirePermission('can_book')
  @HttpCode(HttpStatus.CREATED)
  async bookPlot(
    @Param('id') id: string,
    @Body() dto: BookPlotDto,
    @CurrentSession() session: any,
  ) {
    return this.plotsService.bookPlot(id, dto, session);
  }

  @Post(':id/adjustment')
  @HttpCode(HttpStatus.OK)
  async toggleAdjustment(
    @Param('id') id: string,
    @Body() dto: TogglePlotAdjustmentDto,
    @CurrentSession() session: any,
  ) {
    return this.plotsService.toggleAdjustment(id, dto, session);
  }

  @Post(':id/dispute')
  @HttpCode(HttpStatus.OK)
  async applyDispute(
    @Param('id') id: string,
    @Body() dto: ApplyPlotDisputeDto,
    @CurrentSession() session: any,
  ) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only Super Admin can apply a plot dispute',
      });
    }
    return this.plotsService.applyDispute(id, dto, session);
  }

  @Post(':id/resolve-dispute')
  @HttpCode(HttpStatus.OK)
  async resolveDispute(
    @Param('id') id: string,
    @Body() dto: ResolvePlotDisputeDto,
    @CurrentSession() session: any,
  ) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Only Super Admin can resolve a plot dispute',
      });
    }
    return this.plotsService.resolveDispute(id, dto, session);
  }

  @Patch(':id/price')
  @HttpCode(HttpStatus.OK)
  async updatePlotPrice(
    @Param('id') id: string,
    @Body() dto: UpdatePlotPriceDto,
    @CurrentSession() session: any,
  ) {
    return this.plotsService.updatePlotPrice(id, dto, session);
  }
}
