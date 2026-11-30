import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { generateReferenceId } from '../middleware/correlation.middleware';

export function containsRawError(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();

  // Database / SQL / Prisma indicators
  if (
    lower.includes('prisma') ||
    lower.includes('connectorerror') ||
    lower.includes('connecterror') ||
    lower.includes('postgresql') ||
    lower.includes('postgres') ||
    lower.includes('pgbouncer') ||
    lower.includes('prepared statement') ||
    lower.includes('syntax error') ||
    lower.includes('errcode') ||
    lower.includes('sqlstate') ||
    lower.includes('violates foreign key') ||
    lower.includes('unique constraint') ||
    lower.includes('duplicate key value')
  ) {
    return true;
  }

  // SQL statements
  if (/\b(select|insert|update|delete|drop|alter|truncate|create)\b.*\b(from|into|where|set)\b/i.test(trimmed)) {
    return true;
  }

  // Stack traces, paths, or code brackets
  if (
    trimmed.includes('    at ') ||
    trimmed.includes('\n    at') ||
    trimmed.includes('node:internal') ||
    trimmed.includes('.ts:') ||
    trimmed.includes('.js:') ||
    trimmed.includes('\\') ||
    trimmed.includes('/src/') ||
    trimmed.includes('/dist/') ||
    trimmed.includes('/node_modules/')
  ) {
    return true;
  }

  return false;
}

const SENSITIVE_KEY_REGEX =
  /(?:password|pass|secret|token|bearer|jwt|authorization|cookie|cnic|credential|credit_card|cvv|api_?key)/i;

export function sanitizeText(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    // Redact postgres / database URLs with credentials
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@[^\s/]+/gi, 'postgresql://[REDACTED_USER:REDACTED_PASS]@[REDACTED_HOST]')
    // Redact Bearer tokens
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED_TOKEN]')
    // Redact JWT tokens
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    // Redact password / secret / key in query strings or key=val patterns
    .replace(/(?:password|pass|secret|apiKey|api_key|token)=[^&\s]+/gi, (m) => {
      const k = m.split('=')[0];
      return `${k}=[REDACTED]`;
    })
    // Redact sensitive JSON fields
    .replace(/"(password|pass|secret|token|apiKey|api_key|cnic|credential|cookie)"\s*:\s*"[^"]+"/gi, '"$1": "[REDACTED]"')
    // Redact Pakistani CNICs (formatted or raw 13 digits)
    .replace(/\b\d{5}-\d{7}-\d{1}\b/g, '[REDACTED_CNIC]')
    .replace(/\b(?<!\d)\d{13}(?!\d)\b/g, '[REDACTED_CNIC]');
}

export function sanitizeForLogging(input: unknown, visited = new WeakSet()): any {
  if (input === null || input === undefined) return input;

  if (typeof input === 'string') {
    return sanitizeText(input);
  }

  if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'symbol') {
    return input;
  }

  if (typeof input === 'object') {
    if (visited.has(input)) {
      return '[CIRCULAR]';
    }
    visited.add(input);

    if (Array.isArray(input)) {
      return input.map((item) => sanitizeForLogging(item, visited));
    }

    if (input instanceof Error) {
      const sanitizedErr: Record<string, any> = {
        name: input.name,
        message: sanitizeText(input.message),
        stack: sanitizeText(input.stack || ''),
      };
      if ((input as any).code) sanitizedErr.code = (input as any).code;
      if ((input as any).meta) sanitizedErr.meta = sanitizeForLogging((input as any).meta, visited);
      if ((input as any).cause) sanitizedErr.cause = sanitizeForLogging((input as any).cause, visited);
      return sanitizedErr;
    }

    const sanitizedObj: Record<string, any> = {};
    for (const [key, value] of Object.entries(input)) {
      if (SENSITIVE_KEY_REGEX.test(key)) {
        if (typeof value === 'object' && value !== null) {
          sanitizedObj[key] = sanitizeForLogging(value, visited);
        } else {
          sanitizedObj[key] = '[REDACTED]';
        }
      } else {
        sanitizedObj[key] = sanitizeForLogging(value, visited);
      }
    }
    return sanitizedObj;
  }

  return sanitizeText(String(input));
}

export function parsePrismaUniqueTargets(target: unknown): string[] {
  if (Array.isArray(target)) {
    return target.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof target === 'string') {
    const trimmed = target.trim();
    // PostgreSQL constraint pattern: TableName_fieldName_key or Table_f1_f2_key
    const match = trimmed.match(/^[A-Za-z0-9]+_(.+)_key$/);
    if (match && match[1]) {
      return match[1].split('_').map((f) => f.trim()).filter(Boolean);
    }
    return [trimmed];
  }
  return [];
}

const KNOWN_FIELD_MAPPINGS: Record<string, { label: string; fieldError: string; message: string }> = {
  cnic: {
    label: 'CNIC',
    fieldError: 'This CNIC is already registered in the society system.',
    message: 'An application or customer record with this CNIC already exists.',
  },
  membershipNo: {
    label: 'Membership Number',
    fieldError: 'This membership number is already taken. Please enter a unique number.',
    message: 'This Membership Number is already assigned to another customer.',
  },
  email: {
    label: 'Email',
    fieldError: 'This email address is already registered.',
    message: 'An account with this email address already exists.',
  },
  phone: {
    label: 'Phone Number',
    fieldError: 'This phone number is already registered in the system.',
    message: 'A record with this phone number already exists.',
  },
  mobile: {
    label: 'Mobile Number',
    fieldError: 'This mobile number is already registered in the system.',
    message: 'A record with this mobile number already exists.',
  },
  plotNumber: {
    label: 'Plot Number',
    fieldError: 'This plot has already been registered.',
    message: 'This plot is already registered in the system.',
  },
  plotId: {
    label: 'Plot',
    fieldError: 'This plot is already assigned or booked.',
    message: 'This plot has already been booked or registered.',
  },
  username: {
    label: 'Username',
    fieldError: 'This username is already in use.',
    message: 'This username is already taken by another account.',
  },
  transactionRef: {
    label: 'Transaction Reference',
    fieldError: 'This transaction reference has already been submitted.',
    message: 'A payment receipt with this transaction reference has already been recorded.',
  },
  challanNo: {
    label: 'Challan Number',
    fieldError: 'This challan number has already been recorded.',
    message: 'A payment with this challan number already exists.',
  },
};

function formatFieldLabel(field: string): string {
  const spaced = field.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

@Catch()
export class TypedErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(TypedErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const correlationId =
      (request as any)?.correlationId ||
      (request?.headers?.['x-correlation-id'] as string) ||
      (request?.headers?.['x-request-id'] as string) ||
      generateReferenceId();

    response.setHeader('X-Correlation-ID', correlationId);

    const prismaCode = (exception as any)?.code;

    // ── 1. PRISMA CLIENT ERROR HANDLING ──────────────────────────
    if (prismaCode) {
      if (prismaCode === 'P2024') {
        this.logger.error(
          `[Prisma Observability] [Ref: ${correlationId}] Connection pool timeout (P2024): All Supabase pool connections occupied.`,
        );
        return response.status(HttpStatus.SERVICE_UNAVAILABLE).json({
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          error: 'SERVICE_OVERLOAD',
          message: 'The service is temporarily under heavy load. Please try again shortly.',
          referenceId: correlationId,
        });
      }

      if (prismaCode === 'P2002') {
        const rawTarget = (exception as any)?.meta?.target;
        const targetFields = parsePrismaUniqueTargets(rawTarget);
        const fieldErrors: Record<string, string> = {};
        const messages: string[] = [];

        for (const field of targetFields) {
          const known = KNOWN_FIELD_MAPPINGS[field];
          if (known) {
            fieldErrors[field] = known.fieldError;
            messages.push(known.message);
          } else {
            const label = formatFieldLabel(field);
            fieldErrors[field] = `This ${label.toLowerCase()} is already in use and must be unique.`;
            messages.push(`A record with this ${label.toLowerCase()} already exists.`);
          }
        }

        let message = 'A record with conflicting unique details already exists.';
        if (messages.length > 0) {
          message = messages[0];
        }

        const sanitizedMeta = sanitizeForLogging((exception as any)?.meta);
        this.logger.warn(`[Conflict P2002] [Ref: ${correlationId}] Unique constraint violation on: ${JSON.stringify(sanitizedMeta)}`);
        return response.status(HttpStatus.CONFLICT).json({
          statusCode: HttpStatus.CONFLICT,
          error: 'RECORD_CONFLICT',
          message,
          fieldErrors: Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined,
        });
      }

      if (prismaCode === 'P2025') {
        this.logger.warn(`[NotFound P2025] [Ref: ${correlationId}] Record not found for operation.`);
        return response.status(HttpStatus.NOT_FOUND).json({
          statusCode: HttpStatus.NOT_FOUND,
          error: 'RECORD_NOT_FOUND',
          message: 'The requested record was not found or has been removed.',
        });
      }

      if (prismaCode === 'P2003') {
        this.logger.warn(`[ForeignKey P2003] [Ref: ${correlationId}] Foreign key constraint violation.`);
        return response.status(HttpStatus.BAD_REQUEST).json({
          statusCode: HttpStatus.BAD_REQUEST,
          error: 'INVALID_REFERENCE',
          message: 'The requested operation refers to a record that does not exist or has been removed.',
        });
      }

      if (prismaCode === 'P2022') {
        const column = (exception as any)?.meta?.column || (exception as any)?.meta?.table || 'unknown';
        this.logger.error(`[SchemaDrift P2022] [Ref: ${correlationId}] Database column or table does not exist: ${column}`);
        return response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          error: 'SCHEMA_OUT_OF_SYNC',
          message: 'A database schema column or table was not found. Please contact system administration.',
          referenceId: correlationId,
        });
      }
    }

    // ── 2. LOGGING UNHANDLED EXCEPTIONS SAFELY ────────────────────
    if (exception instanceof Error) {
      const sanitized = sanitizeForLogging(exception);
      this.logger.error(`[Ref: ${correlationId}] Unhandled Exception: ${sanitized.message}`, sanitized.stack);
    } else {
      this.logger.error(`[Ref: ${correlationId}] Unhandled Exception: ${JSON.stringify(sanitizeForLogging(exception))}`);
    }

    // ── 3. HTTP EXCEPTION HANDLING ───────────────────────────────
    if (exception instanceof HttpException) {
      const status = exception.getStatus();

      // 401 Unauthorized
      if (status === HttpStatus.UNAUTHORIZED) {
        const exceptionResponse = exception.getResponse();
        let rawMessage: any = '';
        let rawError = 'UNAUTHORIZED';

        if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
          rawMessage = (exceptionResponse as any).message || (exceptionResponse as any).error || '';
          rawError = (exceptionResponse as any).error || rawError;
        } else if (typeof exceptionResponse === 'string') {
          rawMessage = exceptionResponse;
        }

        const formattedMsg = Array.isArray(rawMessage) ? rawMessage.join(', ') : (rawMessage || '');
        const lowerMsg = formattedMsg.toLowerCase().trim();

        // 1. Account locked error
        if (rawError === 'ACCOUNT_LOCKED' || lowerMsg.includes('account locked')) {
          return response.status(HttpStatus.UNAUTHORIZED).json({
            statusCode: HttpStatus.UNAUTHORIZED,
            error: 'ACCOUNT_LOCKED',
            message: 'Account locked due to too many failed attempts.',
          });
        }

        // 2. Invalid credentials (wrong username or wrong password on login)
        if (
          rawError === 'INVALID_CREDENTIALS' ||
          lowerMsg === 'invalid credentials.' ||
          lowerMsg === 'invalid credentials' ||
          lowerMsg.includes('incorrect username or password') ||
          lowerMsg.includes('invalid credential')
        ) {
          return response.status(HttpStatus.UNAUTHORIZED).json({
            statusCode: HttpStatus.UNAUTHORIZED,
            error: 'INVALID_CREDENTIALS',
            message: 'Incorrect username or password. Please check your credentials and try again.',
          });
        }

        // 3. Genuine session expired / unauthorized on protected endpoints
        return response.status(HttpStatus.UNAUTHORIZED).json({
          statusCode: HttpStatus.UNAUTHORIZED,
          error: 'UNAUTHORIZED',
          message: 'Your session has expired. Please sign in again.',
        });
      }

      // 403 Forbidden
      if (status === HttpStatus.FORBIDDEN) {
        const exceptionResponse = exception.getResponse();
        let forbiddenMsg = 'You do not have permission to perform this action.';
        let reason = 'FORBIDDEN';
        if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
          forbiddenMsg = (exceptionResponse as any).message || (exceptionResponse as any).error || forbiddenMsg;
          reason = (exceptionResponse as any).reason || (exceptionResponse as any).error || reason;
        } else if (typeof exceptionResponse === 'string') {
          forbiddenMsg = exceptionResponse;
        }
        return response.status(HttpStatus.FORBIDDEN).json({
          statusCode: HttpStatus.FORBIDDEN,
          error: reason,
          message: forbiddenMsg,
        });
      }

      // 5xx Server Errors (Always safe message with reference ID)
      if (status >= 500) {
        return response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          error: 'INTERNAL_SERVER_ERROR',
          message: "We couldn't complete your request right now. Please try again shortly.",
          referenceId: correlationId,
        });
      }

      // 4xx Client Errors (400, 404, 409, 429, etc.)
      const exceptionResponse = exception.getResponse();
      let rawMessage: any = '';
      let rawError = 'BAD_REQUEST';
      let fieldErrors: Record<string, string> | undefined = undefined;

      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        rawMessage = (exceptionResponse as any).message || (exceptionResponse as any).error || '';
        rawError = (exceptionResponse as any).error || rawError;
        fieldErrors = (exceptionResponse as any).fieldErrors;
      } else if (typeof exceptionResponse === 'string') {
        rawMessage = exceptionResponse;
      }

      const formattedMessage = Array.isArray(rawMessage)
        ? rawMessage.join(', ')
        : (rawMessage || exception.message || '');

      // Verify client-facing message does not leak raw database/SQL details
      if (containsRawError(formattedMessage)) {
        return response.status(status).json({
          statusCode: status,
          error: 'REQUEST_FAILED',
          message: 'The request could not be processed due to invalid parameters.',
          referenceId: correlationId,
        });
      }

      return response.status(status).json({
        statusCode: status,
        error: rawError,
        message: formattedMessage,
        fieldErrors: fieldErrors || undefined,
      });
    }

    // ── 4. UNHANDLED RUNTIME / DATABASE ERRORS (STATUS 500) ────────
    return response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'INTERNAL_SERVER_ERROR',
      message: `We couldn't complete your request. Please try again or contact support with reference ID: ${correlationId}.`,
      referenceId: correlationId,
    });
  }
}
