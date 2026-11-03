import { Request, Response, NextFunction } from 'express';

export function generateReferenceId(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PV-${ts}-${rand}`;
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId =
    (req.headers['x-correlation-id'] as string) ||
    (req.headers['x-request-id'] as string) ||
    '';

  const correlationId = incomingId.trim() && /^[a-zA-Z0-9_-]{4,64}$/.test(incomingId.trim())
    ? incomingId.trim()
    : generateReferenceId();

  (req as any).correlationId = correlationId;
  res.setHeader('X-Correlation-ID', correlationId);
  next();
}

