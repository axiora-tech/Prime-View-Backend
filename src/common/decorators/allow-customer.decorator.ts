import { SetMetadata } from '@nestjs/common';

export const ALLOW_CUSTOMER_KEY = 'allowCustomer';

/**
 * Marks a route inside a PermissionScopeGuard-protected controller as explicitly
 * accessible to authenticated society member ('customer') accounts for their own records.
 * Administrative endpoints without this decorator continue to reject customer sessions.
 */
export const AllowCustomer = () => SetMetadata(ALLOW_CUSTOMER_KEY, true);

