import { Controller, Get, Query, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { SalesService } from './sales.service';

@Controller('sales')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class SalesController {
  constructor(private readonly salesService: SalesService) {}

  @RequirePermission('can_view_sales_history')
  @Get('history')
  async getSalesHistory(@Request() req: any, @Query() query: any) {
    return this.salesService.getSalesHistory(req.user, query);
  }

  @RequirePermission('can_view_sales_history')
  @Get('kpis')
  async getSalesKpis(@Request() req: any, @Query() query: any) {
    const history = await this.salesService.getSalesHistory(req.user, query);
    return { ok: true, kpis: history.kpis };
  }

  @RequirePermission('can_view_sales_reports')
  @Get('reports')
  async getSalesReports(@Request() req: any, @Query() query: any) {
    const history = await this.salesService.getSalesHistory(req.user, query);
    return { ok: true, items: history.items, metrics: history.kpis };
  }
}
