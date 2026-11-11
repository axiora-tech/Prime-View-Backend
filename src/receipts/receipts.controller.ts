import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Headers,
  UseGuards,
  HttpCode,
  HttpStatus,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ReceiptsService } from './receipts.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { CurrentSession } from '../common/decorators/current-session.decorator';
import { AllowCustomer } from '../common/decorators/allow-customer.decorator';
import { SubmitReceiptDto } from './dto/submit-receipt.dto';
import { VerifyReceiptDto } from './dto/verify-receipt.dto';
import { RejectReceiptDto } from './dto/reject-receipt.dto';
import { CancelReceiptDto } from './dto/cancel-receipt.dto';
import { RecordManualPaymentDto } from './dto/record-manual-payment.dto';
import { CreateManualReceiptDto } from './dto/create-manual-receipt.dto';
import { CancelManualReceiptDto } from './dto/cancel-manual-receipt.dto';
import { QueryManualReceiptsDto } from './dto/query-manual-receipts.dto';
import { Public } from '../auth/decorators/public.decorator';
import { Throttle } from '@nestjs/throttler';
import { AddressOnlyThrottle } from '../common/decorators/address-only-throttle.decorator';

@Controller('receipts')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class ReceiptsController {
  constructor(private readonly receiptsService: ReceiptsService) {}

  @Throttle({ default: { limit: 20, ttl: 900000 } })
  @Post()
  @AllowCustomer()
  @HttpCode(HttpStatus.CREATED)
  async submitReceipt(
    @Body() dto: SubmitReceiptDto,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.submitPaymentReceipt(dto, session);
  }

  @Post('manual-payment')
  @HttpCode(HttpStatus.CREATED)
  async recordManualPayment(
    @Body() dto: RecordManualPaymentDto,
    @CurrentSession() session: any,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for manual payment.',
      });
    }
    return this.receiptsService.recordManualPayment(dto, session, idempotencyKey.trim());
  }

  @Get()
  async getAdminReceipts(
    @Query('status') status: string,
    @Query('search') search: string,
    @Query('page') page: string,
    @Query('pageSize') pageSize: string,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getAdminReceipts(
      status,
      search,
      session,
      page ? Number(page) : 1,
      pageSize ? Number(pageSize) : 20,
    );
  }

  @Get('me')
  @AllowCustomer()
  async getCustomerReceipts(@CurrentSession() session: any) {
    return this.receiptsService.getCustomerReceipts(session);
  }

  @Get('unread-count')
  @AllowCustomer()
  async getUnreadCount(
    @Query('since') since: string,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getUnreadCount(session, since);
  }

  @Get('balloon-preview')
  @AllowCustomer()
  async getBalloonPreview(
    @Query('plotId') plotId: string,
    @Query('bookingId') bookingId: string,
    @Query('amount') amount: string,
    @Query('customerId') customerId: string,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getBalloonPreview(bookingId, plotId, amount, session, customerId);
  }

  // ── Standalone Member-Independent Manual Receipts Endpoints ─────────────
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Post('manual')
  @HttpCode(HttpStatus.OK)
  async createManualReceipt(
    @Body() dto: CreateManualReceiptDto,
    @CurrentSession() session: any,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for issuing manual receipts.',
      });
    }
    return this.receiptsService.createManualReceipt(dto, session, idempotencyKey.trim());
  }

  @Get('manual')
  async getManualReceipts(
    @Query() query: QueryManualReceiptsDto,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getManualReceipts(query, session);
  }

  @Get('manual/:id')
  async getManualReceiptById(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getManualReceiptById(id, session);
  }

  @Post('manual/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelManualReceipt(
    @Param('id') id: string,
    @Body() dto: CancelManualReceiptDto,
    @CurrentSession() session: any,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for manual receipt cancellation.',
      });
    }
    return this.receiptsService.cancelManualReceipt(id, dto, session, idempotencyKey.trim());
  }


  @Get(':id/file')
  @AllowCustomer()
  async getReceiptFile(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.getReceiptFile(id, session);
  }

  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post(':id/verify')
  @HttpCode(HttpStatus.OK)
  async verifyReceipt(
    @Param('id') id: string,
    @Body() dto: VerifyReceiptDto,
    @CurrentSession() session: any,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for receipt verification.',
      });
    }
    return this.receiptsService.verifyReceipt(id, dto, session, idempotencyKey.trim());
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelReceipt(
    @Param('id') id: string,
    @Body() dto: CancelReceiptDto,
    @CurrentSession() session: any,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      throw new BadRequestException({
        error: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required for receipt cancellation.',
      });
    }
    return this.receiptsService.cancelReceipt(id, dto, session, idempotencyKey.trim());
  }


  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectReceipt(
    @Param('id') id: string,
    @Body() dto: RejectReceiptDto,
    @CurrentSession() session: any,
  ) {
    return this.receiptsService.rejectReceipt(id, dto, session);
  }

  @Public()
  @AddressOnlyThrottle()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get('verify/:slipNumber')
  async publicVerifySlip(@Param('slipNumber') slipNumber: string) {
    if (slipNumber === 'SIMULATE-503') {
      throw new ServiceUnavailableException({ error: 'SERVICE_UNAVAILABLE', message: 'Verification service temporarily unavailable' });
    }
    if (slipNumber === 'SIMULATE-500') {
      throw new InternalServerErrorException({ error: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' });
    }
    const result = await this.receiptsService.publicVerifySlip(slipNumber);
    if (!result.exists) {
      throw new NotFoundException({ error: 'SLIP_NOT_FOUND', message: 'Slip number not found in registry' });
    }
    return result;
  }
}
