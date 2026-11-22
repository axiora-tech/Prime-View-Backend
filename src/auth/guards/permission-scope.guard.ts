import { CanActivate, ExecutionContext, Injectable, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_CUSTOMER_KEY } from '../../common/decorators/allow-customer.decorator';

@Injectable()
export class PermissionScopeGuard implements CanActivate {
  constructor(private reflector: Reflector) { }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const session = request.user;
    const params = request.params;
    const query = request.query;
    const requiredPermission = this.reflector.getAllAndOverride<string>('permission', [
      context.getHandler(),
      context.getClass(),
    ]);
    const isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [
      context.getHandler(),
      context.getClass(),
    ]);
    const allowCustomer = this.reflector.getAllAndOverride<boolean>(ALLOW_CUSTOMER_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    if (!session) {
      return false; // Should be handled by JwtAuthGuard first
    }

    // Member accounts may only access routes explicitly marked with @AllowCustomer();
    // all other routes under PermissionScopeGuard remain strictly administrative.
    if (session.role === 'customer') {
      if (allowCustomer === true && session.customerId) {
        return true;
      }
      throw new ForbiddenException({
        reason: 'PERMISSION_DENIED',
        message: 'Society member accounts cannot access administrative endpoints.',
      });
    }

    if (requiredPermission && session.role !== 'super_admin') {
      // 1a. View Master Plan (read-only)
      if (requiredPermission === 'can_view_master_plan') {
        const canView = Boolean(
          session.permissions?.can_view_master_plan ||
          (session.permissions?.can_reserve && session.permissions?.can_book)
        );
        if (!canView) {
          throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have permission to view the master plan' });
        }
      }
      // 1b. Reserve, Book, Sort Reservations (write actions) & Booking Requests
      else if (['can_reserve', 'can_book', 'can_sort_reservations', 'can_view_my_booking_requests'].includes(requiredPermission)) {
        const canWrite = Boolean(
          session.permissions?.can_reserve &&
          session.permissions?.can_book
        );
        if (!canWrite) {
          throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have permission to reserve or book plots' });
        }
      }
      // 2. Group 2: Create Customer Account and View Customer Directory
      else if (requiredPermission === 'can_create_customer') {
        const canCreate = Boolean(
          session.permissions?.can_create_customer ||
          (session.permissions?.can_create_customer && session.permissions?.can_view_customers)
        );
        if (!canCreate) {
          throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have permission to create customer records or bookings' });
        }
      }
      else if (requiredPermission === 'can_view_customers') {
        const canView = Boolean(
          session.permissions?.can_view_customers ||
          session.permissions?.can_create_customer
        );
        if (!canView) {
          throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have permission to view the customer directory' });
        }
      }
      // 3. Group 3: View Sales History
      else if (['can_view_sales_reports', 'can_view_sales_history'].includes(requiredPermission)) {
        const hasBox3 = Boolean(
          session.permissions?.can_view_sales_reports &&
          session.permissions?.can_view_sales_history
        );
        if (!hasBox3) {
          throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have the required permission' });
        }
      }
      // Standalone modules
      else if (!session.permissions || !session.permissions[requiredPermission]) {
        throw new ForbiddenException({ reason: 'PERMISSION_DENIED', message: 'You do not have the required permission' });
      }
    }

    // Scope check: if there's a blockId in params (e.g. GET /plots?blockId=XYZ or /blocks/:blockId),
    // we can check it here. If the blockId is NOT in params (e.g. GET /plots/:id),
    // the guard passes the scope check and leaves the resource-level scope validation to the service layer.
    const blockIdParam = params.blockId || query.blockId;

    if (blockIdParam && session.role !== 'super_admin') {
      if (!session.assignedBlocks || !session.assignedBlocks.includes(blockIdParam)) {
        throw new ForbiddenException({ reason: 'OUT_OF_SCOPE', message: 'You do not have access to this block' });
      }
    }

    return true;
  }
}
