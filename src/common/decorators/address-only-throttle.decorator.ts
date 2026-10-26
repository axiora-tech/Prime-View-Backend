import { SetMetadata } from '@nestjs/common';

export const ADDRESS_ONLY_THROTTLE_KEY = 'ADDRESS_ONLY_THROTTLE';

/**
 * Decorator to enforce client IP address-based rate limiting on an endpoint,
 * even if the request includes a valid Bearer token or authenticated session.
 * Used for login, public verification, and authentication entrypoints.
 */
export const AddressOnlyThrottle = () => SetMetadata(ADDRESS_ONLY_THROTTLE_KEY, true);
