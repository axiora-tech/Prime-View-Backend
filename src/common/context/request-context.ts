import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestMetrics {
  queryCount: number;
  dbDurationMs: number;
  startTime: number;
}

export class RequestContext {
  private static readonly storage = new AsyncLocalStorage<RequestMetrics>();

  public static run<R>(fn: () => R): R {
    const metrics: RequestMetrics = {
      queryCount: 0,
      dbDurationMs: 0,
      startTime: performance.now(),
    };
    return this.storage.run(metrics, fn);
  }

  public static get(): RequestMetrics | undefined {
    return this.storage.getStore();
  }

  public static recordQuery(durationMs: number): void {
    const store = this.storage.getStore();
    if (store) {
      store.queryCount++;
      store.dbDurationMs += durationMs;
    }
  }
}

