import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { RequestContext } from '../context/request-context';

@Injectable()
export class ServerTimingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('ServerTiming');

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<any>();
    const res = http.getResponse<any>();

    return new Observable((observer) => {
      RequestContext.run(() => {
        const start = performance.now();

        // Hook writeHead so headers are guaranteed to include Server-Timing before flushing
        const originalWriteHead = res.writeHead;
        res.writeHead = function (this: any, ...args: any[]) {
          const totalMs = performance.now() - start;
          const metrics = RequestContext.get();
          const dbDurationMs = metrics?.dbDurationMs ?? 0;

          try {
            if (!res.headersSent) {
              res.setHeader(
                'Server-Timing',
                `db;dur=${dbDurationMs.toFixed(1)};desc="Database", total;dur=${totalMs.toFixed(1)};desc="Total"`,
              );
            }
          } catch {
            // Ignore if writeHead was called multiple times
          }
          return originalWriteHead.apply(this, args);
        };

        const subscription = next
          .handle()
          .pipe(
            tap(() => {
              const totalMs = performance.now() - start;
              const metrics = RequestContext.get();
              const queryCount = metrics?.queryCount ?? 0;
              const dbDurationMs = metrics?.dbDurationMs ?? 0;

              if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_PERF_LOGGING === 'true') {
                const method = req.method || 'GET';
                const url = req.originalUrl || req.url || '';
                this.logger.log(
                  `${method} ${url} - ${queryCount} SQL queries | DB: ${dbDurationMs.toFixed(1)}ms | Total: ${totalMs.toFixed(1)}ms`,
                );
              }
            }),
          )
          .subscribe({
            next: (val) => observer.next(val),
            error: (err) => {
              const totalMs = performance.now() - start;
              const metrics = RequestContext.get();
              const queryCount = metrics?.queryCount ?? 0;
              const dbDurationMs = metrics?.dbDurationMs ?? 0;

              if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_PERF_LOGGING === 'true') {
                const method = req.method || 'GET';
                const url = req.originalUrl || req.url || '';
                this.logger.warn(
                  `[ERROR] ${method} ${url} - ${queryCount} SQL queries | DB: ${dbDurationMs.toFixed(1)}ms | Total: ${totalMs.toFixed(1)}ms`,
                );
              }

              observer.error(err);
            },
            complete: () => observer.complete(),
          });

        return () => subscription.unsubscribe();
      });
    });
  }
}
