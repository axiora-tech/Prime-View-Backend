import { Injectable, Logger } from '@nestjs/common';

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface ICacheService {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  invalidatePrefix(prefix: string): Promise<void>;
  clear(): Promise<void>;
}

@Injectable()
export class MemoryCacheService implements ICacheService {
  private readonly logger = new Logger(MemoryCacheService.name);
  private readonly cache = new Map<string, CacheEntry<any>>();
  private readonly maxEntries = 1000; // Hard boundary to prevent unbounded memory growth

  /**
   * Retrieves an item from cache. Returns null if expired or not present.
   */
  async get<T>(key: string): Promise<T | null> {
    const entry = this.cache.get(key);
    if (!entry) return null;

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    return entry.value as T;
  }

  /**
   * Stores an item with a time-to-live (default: 30 seconds).
   * Enforces LRU-style eviction if maxEntries is reached.
   */
  async set<T>(key: string, value: T, ttlMs = 30000): Promise<void> {
    if (this.cache.size >= this.maxEntries) {
      // Evict oldest entry
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  /**
   * Removes a specific key from cache.
   */
  async del(key: string): Promise<void> {
    this.cache.delete(key);
  }

  /**
   * Removes all keys beginning with a specific prefix (e.g. 'blocks:', 'stats:').
   */
  async invalidatePrefix(prefix: string): Promise<void> {
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Flushes entire cache.
   */
  async clear(): Promise<void> {
    this.cache.clear();
  }
}

