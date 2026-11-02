import { createHash } from 'crypto';

export interface InstantPaginationOptions {
  page?: number | string;
  pageSize?: number | string;
  defaultPageSize?: number;
  maxPageSize?: number;
  minPageSize?: number;
  isExport?: boolean;
}

/**
 * Clamps interactive list requests strictly between 25 and 50 rows.
 * If isExport is true, bypasses the cap to allow complete printable exports up to 50,000 rows.
 */
export function parseInstantPagination(options: InstantPaginationOptions) {
  const page = Math.max(1, parseInt(String(options.page || '1'), 10));
  if (options.isExport) {
    const pageSize = Math.min(Math.max(1, parseInt(String(options.pageSize || '10000'), 10)), 50000);
    const skip = Math.max(0, (page - 1) * pageSize);
    return { page, pageSize, skip, isExport: true };
  }
  const defaultSize = options.defaultPageSize ?? 25;
  const maxSize = options.maxPageSize ?? 50;
  const minSize = options.minPageSize ?? 10;
  const rawSize = parseInt(String(options.pageSize || defaultSize), 10);
  const pageSize = Math.min(Math.max(minSize, isNaN(rawSize) ? defaultSize : rawSize), maxSize);
  const skip = Math.max(0, (page - 1) * pageSize);
  return { page, pageSize, skip, isExport: false };
}

export function hashFilterKey(screen: string, filters: Record<string, any>): string {
  const sorted: Record<string, any> = {};
  for (const key of Object.keys(filters).sort()) {
    const val = filters[key];
    if (val !== undefined && val !== null && val !== '' && key !== 'page' && key !== 'pageSize') {
      sorted[key] = val;
    }
  }
  return `${screen}:${createHash('md5').update(JSON.stringify(sorted)).digest('hex')}`;
}

const countCache = new Map<string, { total: number; expiresAt: number }>();

export function getCachedTotalCount(key: string): number | null {
  const entry = countCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    countCache.delete(key);
    return null;
  }
  return entry.total;
}

export function setCachedTotalCount(key: string, total: number, ttlMs = 60000): void {
  if (countCache.size > 2000) {
    const firstKey = countCache.keys().next().value;
    if (firstKey) countCache.delete(firstKey);
  }
  countCache.set(key, { total, expiresAt: Date.now() + ttlMs });
}

