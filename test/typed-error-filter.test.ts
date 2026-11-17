import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import {
  TypedErrorFilter,
  containsRawError,
  sanitizeForLogging,
} from '../src/common/filters/typed-error.filter';
import { generateReferenceId, correlationMiddleware } from '../src/common/middleware/correlation.middleware';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  InternalServerErrorException,
  HttpStatus,
} from '@nestjs/common';

describe('Correlation ID & Reference ID Tests', () => {
  test('1. Generates reference ID with PV- prefix and alphanumeric components', () => {
    const id = generateReferenceId();
    assert.match(id, /^PV-[A-Z0-9]+-[A-Z0-9]+$/);
  });

  test('2. Middleware preserves valid incoming X-Correlation-ID header', () => {
    const req: any = { headers: { 'x-correlation-id': 'custom-ref-1234' } };
    const res: any = {
      headers: {},
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
    };
    let calledNext = false;
    correlationMiddleware(req, res, () => {
      calledNext = true;
    });

    assert.equal(calledNext, true);
    assert.equal(req.correlationId, 'custom-ref-1234');
    assert.equal(res.headers['X-Correlation-ID'], 'custom-ref-1234');
  });

  test('3. Middleware generates fresh PV- ID when header is missing or malformed', () => {
    const req: any = { headers: {} };
    const res: any = {
      headers: {},
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
    };
    correlationMiddleware(req, res, () => {});

    assert.match(req.correlationId, /^PV-/);
    assert.match(res.headers['X-Correlation-ID'], /^PV-/);
  });
});

describe('Credential & PII Redaction in Logging Tests', () => {
  test('1. Redacts database connection URLs with passwords', () => {
    const raw = 'Error connecting to postgresql://postgres:SuperSecret123@aws-db.supabase.co:5432/postgres';
    const sanitized = sanitizeForLogging(raw);
    assert.equal(
      sanitized,
      'Error connecting to postgresql://[REDACTED_USER:REDACTED_PASS]@[REDACTED_HOST]/postgres',
    );
  });

  test('2. Redacts JWT and Bearer tokens', () => {
    const raw = 'Auth failed: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThis';
    const sanitized = sanitizeForLogging(raw);
    assert.ok(!sanitized.includes('doNotLeakThis'));
    assert.ok(sanitized.includes('Bearer [REDACTED_TOKEN]'));
  });

  test('3. Redacts passwords in JSON or query params', () => {
    const raw = 'Failed body: {"username": "admin", "password": "super_secret_password"}';
    const sanitized = sanitizeForLogging(raw);
    assert.ok(!sanitized.includes('super_secret_password'));
    assert.ok(sanitized.includes('"password": "[REDACTED]"'));
  });

  test('4. Redacts 13-digit Pakistani CNIC values', () => {
    const formatted = 'Processing applicant with CNIC: 35201-1234567-1 and nominee 35201-7654321-9';
    const unformatted = 'Processing raw cnic: 3520112345671';
    assert.equal(
      sanitizeForLogging(formatted),
      'Processing applicant with CNIC: [REDACTED_CNIC] and nominee [REDACTED_CNIC]',
    );
    assert.equal(
      sanitizeForLogging(unformatted),
      'Processing raw cnic: [REDACTED_CNIC]',
    );
  });

  test('5. Redacts sensitive keys in deeply nested objects and arrays', () => {
    const payload = {
      level1: {
        adminUser: 'hassan',
        password: 'my_super_secret_password',
        customer: {
          cnic: '35201-9999999-1',
          contact: {
            token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz.abc',
          },
        },
        tokensList: [
          'Bearer token-alpha-123',
          { secretKey: 'secret_value_123', cnic: '4210112345671' },
        ],
      },
    };

    const sanitized = sanitizeForLogging(payload);
    assert.equal(sanitized.level1.password, '[REDACTED]');
    assert.equal(sanitized.level1.customer.cnic, '[REDACTED]');
    assert.equal(sanitized.level1.customer.contact.token, '[REDACTED]');
    assert.equal(sanitized.level1.tokensList[0], 'Bearer [REDACTED_TOKEN]');
    assert.equal(sanitized.level1.tokensList[1].secretKey, '[REDACTED]');
    assert.equal(sanitized.level1.tokensList[1].cnic, '[REDACTED]');
  });

  test('6. Redacts sensitive credentials embedded in Error stack traces and meta', () => {
    const err = new Error('Database query failed for postgresql://admin:secret123@db.internal:5432/primeview');
    err.stack = 'Error: at Client.query (postgresql://admin:secret123@db.internal:5432/primeview)\n  at line 40 with CNIC: 35201-1234567-1';
    (err as any).meta = { queryPassword: 'password123', userCnic: '3520112345671' };

    const sanitized = sanitizeForLogging(err);
    assert.ok(!sanitized.message.includes('secret123'));
    assert.ok(sanitized.message.includes('[REDACTED_USER:REDACTED_PASS]'));
    assert.ok(!sanitized.stack.includes('secret123'));
    assert.ok(!sanitized.stack.includes('35201-1234567-1'));
    assert.ok(sanitized.stack.includes('[REDACTED_CNIC]'));
    assert.equal(sanitized.meta.queryPassword, '[REDACTED]');
  });
});

describe('Database / Raw Error Leak Prevention Tests', () => {
  test('1. Detects raw SQL keywords and table manipulation', () => {
    assert.equal(containsRawError('SELECT * FROM "Customer" WHERE id = 1'), true);
    assert.equal(containsRawError('syntax error at or near "UPDATE"'), true);
  });

  test('2. Detects Prisma internal error markers and stack traces', () => {
    assert.equal(containsRawError('Invalid `prisma.customer.findUnique()` invocation'), true);
    assert.equal(containsRawError('Error: at /src/customers/customers.service.ts:45:10'), true);
  });

  test('3. Allows clean, human-readable user messages', () => {
    assert.equal(containsRawError('Please enter applicant full name.'), false);
    assert.equal(containsRawError('Customer CNIC must be 13 digits.'), false);
    assert.equal(containsRawError('This plot has already been committed to another owner.'), false);
  });
});

describe('TypedErrorFilter Response Formatting Tests', () => {
  function createMockHost(req: any = {}, res: any = {}) {
    const headers: Record<string, string> = {};
    const responseObj = {
      statusCode: 200,
      body: null as any,
      headers,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(data: any) {
        this.body = data;
        return this;
      },
      setHeader(k: string, v: string) {
        this.headers[k] = v;
      },
    };

    return {
      switchToHttp() {
        return {
          getRequest: () => req,
          getResponse: () => responseObj,
        };
      },
      response: responseObj,
    };
  }

  test('1. Translates Prisma P2002 on CNIC into 409 Conflict with field error', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost({ correlationId: 'PV-TEST-1234' });

    const p2002Exception = {
      code: 'P2002',
      meta: { target: ['cnic'] },
      message: 'Unique constraint failed on the fields: (`cnic`)',
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.error, 'RECORD_CONFLICT');
    assert.equal(mockHost.response.body.fieldErrors?.cnic, 'This CNIC is already registered in the society system.');
    assert.equal(mockHost.response.headers['X-Correlation-ID'], 'PV-TEST-1234');
  });

  test('2. Translates Prisma P2002 on membershipNo into 409 Conflict with field error', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost({ correlationId: 'PV-TEST-MEM1' });

    const p2002Exception = {
      code: 'P2002',
      meta: { target: ['membershipNo'] },
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.error, 'RECORD_CONFLICT');
    assert.ok(mockHost.response.body.fieldErrors?.membershipNo);
    assert.equal(mockHost.response.body.fieldErrors?.cnic, undefined);
  });

  test('2b. Translates Prisma P2002 on phone into 409 with phone field error (not CNIC or membership)', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2002Exception = {
      code: 'P2002',
      meta: { target: ['phone'] },
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.fieldErrors?.phone, 'This phone number is already registered in the system.');
    assert.equal(mockHost.response.body.fieldErrors?.cnic, undefined);
    assert.equal(mockHost.response.body.fieldErrors?.membershipNo, undefined);
  });

  test('2c. Translates Prisma P2002 on custom field (passportNo) dynamically', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2002Exception = {
      code: 'P2002',
      meta: { target: ['passportNo'] },
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.fieldErrors?.passportNo, 'This passport no is already in use and must be unique.');
    assert.equal(mockHost.response.body.fieldErrors?.cnic, undefined);
  });

  test('2d. Translates PostgreSQL constraint string (Customer_phone_key) to phone field error', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2002Exception = {
      code: 'P2002',
      meta: { target: 'Customer_phone_key' },
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.fieldErrors?.phone, 'This phone number is already registered in the system.');
    assert.equal(mockHost.response.body.fieldErrors?.cnic, undefined);
  });

  test('2e. Handles P2002 with missing/unresolved target cleanly without guessing CNIC', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2002Exception = {
      code: 'P2002',
      meta: {},
    };

    filter.catch(p2002Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.CONFLICT);
    assert.equal(mockHost.response.body.message, 'A record with conflicting unique details already exists.');
    assert.equal(mockHost.response.body.fieldErrors, undefined);
  });

  test('3. Translates Prisma P2025 into 404 Not Found', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2025Exception = {
      code: 'P2025',
      message: 'Record to update not found',
    };

    filter.catch(p2025Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.NOT_FOUND);
    assert.equal(mockHost.response.body.message, 'The requested record was not found or has been removed.');
  });

  test('4. Translates Prisma P2024 into 503 Service Unavailable', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const p2024Exception = {
      code: 'P2024',
      message: 'Timed out fetching a connection from the pool',
    };

    filter.catch(p2024Exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.SERVICE_UNAVAILABLE);
    assert.equal(mockHost.response.body.error, 'SERVICE_OVERLOAD');
  });

  test('5. Handles structured 400 ValidationPipe exceptions with fieldErrors', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    const validationException = new BadRequestException({
      error: 'VALIDATION_FAILED',
      message: 'Please correct the highlighted fields.',
      fieldErrors: {
        fullName: 'Please enter applicant full name.',
        cnic: 'Customer CNIC must be 13 digits.',
      },
    });

    filter.catch(validationException, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.BAD_REQUEST);
    assert.equal(mockHost.response.body.error, 'VALIDATION_FAILED');
    assert.equal(mockHost.response.body.fieldErrors?.fullName, 'Please enter applicant full name.');
    assert.equal(mockHost.response.body.fieldErrors?.cnic, 'Customer CNIC must be 13 digits.');
  });

  test('6. Handles 401 Unauthorized with standard session expired message', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    filter.catch(new UnauthorizedException(), mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.message, 'Your session has expired. Please sign in again.');
  });

  test('6b. Handles 401 Unauthorized with invalid credentials returning clear error message', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    filter.catch(new UnauthorizedException('Invalid credentials.'), mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'INVALID_CREDENTIALS');
    assert.equal(mockHost.response.body.message, 'Incorrect username or password. Please check your credentials and try again.');
  });

  test('6c. Handles 401 Unauthorized with account locked returning account locked error message', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    filter.catch(new UnauthorizedException('Account locked due to too many failed attempts.'), mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'ACCOUNT_LOCKED');
    assert.equal(mockHost.response.body.message, 'Account locked due to too many failed attempts.');
  });

  test('7. Handles 403 Forbidden preserving suspension message', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost();

    filter.catch(new ForbiddenException('Your account is suspended. Please contact admin.'), mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.FORBIDDEN);
    assert.equal(mockHost.response.body.message, 'Your account is suspended. Please contact admin.');
  });

  test('8. Handles 500 and unhandled runtime errors returning reference ID without leaking stack', () => {
    const filter = new TypedErrorFilter();
    const mockHost = createMockHost({ correlationId: 'PV-CRASH-9999' });

    filter.catch(new Error('Unexpected null pointer in payment allocator'), mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.INTERNAL_SERVER_ERROR);
    assert.equal(mockHost.response.body.error, 'INTERNAL_SERVER_ERROR');
    assert.ok(mockHost.response.body.message.includes('PV-CRASH-9999'));
    assert.equal(mockHost.response.body.referenceId, 'PV-CRASH-9999');
    assert.ok(!JSON.stringify(mockHost.response.body).includes('null pointer'));
  });
});
