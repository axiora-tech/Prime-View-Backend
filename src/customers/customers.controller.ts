import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import { CustomersService } from './customers.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { CurrentSession } from '../common/decorators/current-session.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { AllowCustomer } from '../common/decorators/allow-customer.decorator';
import { CreateMinimalBookingDto } from './dto/create-minimal-booking.dto';
import { CompleteRegistrationDto } from './dto/complete-registration.dto';
import { CreateCustomerWithBookingDto } from './dto/create-customer-with-booking.dto';
import { AddBookingDto } from './dto/add-booking.dto';
import { AssignStrikeDto, ToggleSuspensionDto, RevokeStrikeDto } from './dto/customer-actions.dto';
import { UploadCustomerDocumentDto } from './dto/customer-document.dto';
import { UpdateCustomerProfileDto } from './dto/update-customer-profile.dto';
import { ChangeCustomerPasswordDto } from './dto/change-customer-password.dto';
import { SetPaymentPlanDto } from './dto/set-payment-plan.dto';

@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  @Get('picker-search')
  async searchForPicker(
    @CurrentSession() session: any,
    @Query('q') q: string,
  ) {
    return this.customersService.searchForPicker(session, q);
  }

  @Get('match')
  async matchCustomer(
    @CurrentSession() session: any,
    @Query('cnic') cnic?: string,
    @Query('phone') phone?: string,
    @Query('name') name?: string,
  ) {
    return this.customersService.matchCustomer(session, { cnic, phone, name });
  }

  @Get()
  @RequirePermission('can_view_customers')
  async findAll(
    @CurrentSession() session: any,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    const rawLimit = parseInt(pageSize || '25', 10);
    const limit = Math.min(Math.max(1, isNaN(rawLimit) ? 25 : rawLimit), 100);
    const rawPage = parseInt(page || '1', 10);
    const safePage = isNaN(rawPage) || rawPage < 1 ? 1 : rawPage;
    return this.customersService.findAll(session, {
      page: safePage,
      pageSize: limit,
      search,
      status,
    });
  }

  /**
   * 1. POST /customers/minimal-booking
   * Sub Admin Quick Booking Flow (3 fields, minimal registration status, immediate plot commit).
   */
  @Post('minimal-booking')
  async createMinimalBooking(
    @Body() dto: CreateMinimalBookingDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.createMinimalBooking(dto, session);
  }

  /**
   * 3. POST /customers (Path A)
   * Create new Customer account and attach first Plot Booking.
   */
  @Post()
  async createCustomerWithBooking(
    @Body() dto: CreateCustomerWithBookingDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.createCustomerWithBooking(dto, session);
  }

  /**
   * 2. POST /customers/:id/complete-registration
   * Super Admin Action: Complete Member Registration (issues membershipNo, official schedule, password).
   */
  @Post(':id/complete-registration')
  async completeMemberRegistration(
    @Param('id') id: string,
    @Body() dto: CompleteRegistrationDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.completeMemberRegistration(id, dto, session);
  }

  /**
   * 4. POST /customers/:id/bookings (Path B)
   * Add additional Plot Booking to an existing customer account.
   */
  @Post(':id/bookings')
  async addBookingToCustomer(
    @Param('id') id: string,
    @Body() dto: AddBookingDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.addBookingToCustomer(id, dto, session);
  }

  /**
   * 5. POST /customers/:id/strikes
   * Assign an administrative strike to a customer.
   */
  @Post(':id/strikes')
  async assignStrike(
    @Param('id') id: string,
    @Body() dto: AssignStrikeDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.assignStrike(id, dto, session);
  }

  /**
   * 5b. POST /customers/:id/strikes/:strikeId/revoke
   * Revoke an administrative strike from a customer.
   */
  @Post(':id/strikes/:strikeId/revoke')
  async revokeStrike(
    @Param('id') id: string,
    @Param('strikeId') strikeId: string,
    @Body() dto: RevokeStrikeDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.revokeStrike(id, strikeId, dto, session);
  }

  /**
   * 6. POST /customers/:id/suspend
   * Suspend or reactivate a Customer account. Gated by can_view_customers.
   */
  @Post(':id/suspend')
  @RequirePermission('can_view_customers')
  async toggleSuspension(
    @Param('id') id: string,
    @Body() dto: ToggleSuspensionDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.toggleSuspension(id, dto, session);
  }

  @Post(':id/documents')
  async uploadDocument(
    @Param('id') customerId: string,
    @Body() dto: UploadCustomerDocumentDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.uploadDocument(customerId, dto, session);
  }

  @Delete('documents/:docId')
  async deleteDocumentDirect(
    @Param('docId') docId: string,
    @CurrentSession() session: any,
  ) {
    return this.customersService.deleteDocument(null, docId, session);
  }

  @Delete(':id/documents/:docId')
  async deleteDocument(
    @Param('id') customerId: string,
    @Param('docId') docId: string,
    @CurrentSession() session: any,
  ) {
    return this.customersService.deleteDocument(customerId, docId, session);
  }

  @Post(':id/accept-terms')
  @AllowCustomer()
  async acceptTerms(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.customersService.acceptTerms(id, session);
  }

  @Post(':id/reset-password')
  @RequirePermission('can_view_customers')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Param('id') id: string, @CurrentSession() session: any) {
    return this.customersService.adminResetPassword(id, session);
  }

  @Post(':id/issue-credentials')
  @HttpCode(HttpStatus.OK)
  async issueCredentials(@Param('id') id: string, @CurrentSession() session: any) {
    return this.customersService.adminIssueCredentials(id, session);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async deleteCustomer(@Param('id') id: string, @CurrentSession() session: any) {
    return this.customersService.adminDeleteCustomer(id, session);
  }

  @Get(':id')
  @AllowCustomer()
  async findOne(@Param('id') id: string, @CurrentSession() session: any) {
    return this.customersService.findOne(id, session);
  }

  @Patch(':id/profile')
  @AllowCustomer()
  @HttpCode(HttpStatus.OK)
  async updateProfile(
    @Param('id') id: string,
    @Body() dto: UpdateCustomerProfileDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.updateProfile(id, dto, session);
  }

  @Post(':id/change-password')
  @AllowCustomer()
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @Param('id') id: string,
    @Body() dto: ChangeCustomerPasswordDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.changePassword(id, dto, session);
  }

  @Post(':id/plots/:plotId/payment-plan')
  @HttpCode(HttpStatus.OK)
  async setPaymentPlan(
    @Param('id') id: string,
    @Param('plotId') plotId: string,
    @Body() dto: SetPaymentPlanDto,
    @CurrentSession() session: any,
  ) {
    return this.customersService.setPaymentPlanForHeldPlot(id, plotId, dto, session);
  }

  /**
   * GET /customers/:customerId/bookings/:bookingId/plan
   * Fetch focused installment plan print model with strict block scoping and minimal selected columns.
   */
  @Get(':customerId/bookings/:bookingId/plan')
  async getBookingInstallmentPlan(
    @Param('customerId') customerId: string,
    @Param('bookingId') bookingId: string,
    @CurrentSession() session: any,
  ) {
    return this.customersService.getBookingInstallmentPlan(customerId, bookingId, session);
  }

  /**
   * POST /customers/:customerId/bookings/:bookingId/receipt/recover
   * Explicit authorized receipt recovery for missing official receipts.
   */
  @Post(':customerId/bookings/:bookingId/receipt/recover')
  @HttpCode(HttpStatus.OK)
  async recoverBookingReceipt(
    @Param('customerId') customerId: string,
    @Param('bookingId') bookingId: string,
    @CurrentSession() session: any,
  ) {
    return this.customersService.recoverBookingReceipt(customerId, bookingId, session);
  }
}
