import { Logger } from '@nestjs/common';

const logger = new Logger('ProxyTrustConfig');

/**
 * Validates and parses the numeric hop count for Express 'trust proxy'.
 *
 * Requirements:
 * - Must be a strictly positive integer between 1 and 10.
 * - Rejects non-numeric strings (e.g. "true", "false", "all"), negative numbers, decimals, or unsafe values.
 * - Falls back safely to defaultHops (1) when invalid or unspecified.
 * - Never returns a boolean (never trusts arbitrary proxies).
 *
 * Expected proxy topology:
 * Client -> Edge Load Balancer / Reverse Proxy (e.g. Railway / Render / Cloudflare hop 1) -> Node Container
 */
export function parseTrustProxyHops(rawVal: string | undefined, defaultHops = 1): number {
  if (rawVal === undefined || rawVal === null || rawVal.trim() === '') {
    return defaultHops;
  }

  const trimmed = rawVal.trim();

  // Strict check: digits only (no signs, no decimals, no words like "true")
  if (!/^\d+$/.test(trimmed)) {
    logger.warn(
      `[ProxyConfig] Invalid TRUST_PROXY_HOPS value "${trimmed}". Must be a positive integer. Safely falling back to ${defaultHops}.`,
    );
    return defaultHops;
  }

  const parsed = parseInt(trimmed, 10);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10) {
    logger.warn(
      `[ProxyConfig] Out-of-bounds TRUST_PROXY_HOPS value "${parsed}" (allowed: 1-10). Safely falling back to ${defaultHops}.`,
    );
    return defaultHops;
  }

  return parsed;
}
