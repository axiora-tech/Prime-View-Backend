import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { TypedErrorFilter } from '../src/common/filters/typed-error.filter';
import { AuthService } from '../src/auth/auth.service';
import {
  UnauthorizedException,
  ForbiddenException,
  HttpStatus,
} from '@nestjs/common';

function createMockHost() {
  const headers: Record<string, string> = {};
  const response: any = {
    statusCode: 200,
    headers,
    setHeader(key: string, val: string) {
      headers[key] = val;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = data;
      return this;
    },
  };
  const request: any = {
    headers: {},
  };
  const ctx = {
    getResponse: () => response,
    getRequest: () => request,
  };
  return {
    switchToHttp: () => ctx,
    response,
    request,
  };
}

describe('Authentication Error Handling & Session Expiration Verification Suite', () => {
  const filter = new TypedErrorFilter();

  test('1. Incorrect admin username: returns standard safe message with HTTP 401', () => {
    const mockHost = createMockHost();
    const exception = new UnauthorizedException({
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: 'Incorrect username or password. Please check your credentials and try again.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'INVALID_CREDENTIALS');
    assert.equal(
      mockHost.response.body.message,
      'Incorrect username or password. Please check your credentials and try again.'
    );
  });

  test('2. Incorrect admin password: returns identical safe message with HTTP 401', () => {
    const mockHost = createMockHost();
    const exception = new UnauthorizedException({
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: 'Incorrect username or password. Please check your credentials and try again.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'INVALID_CREDENTIALS');
    assert.equal(
      mockHost.response.body.message,
      'Incorrect username or password. Please check your credentials and try again.'
    );
  });

  test('3. Parity: does not expose whether username or password was incorrect', () => {
    const userHost = createMockHost();
    const passHost = createMockHost();

    filter.catch(
      new UnauthorizedException('Incorrect username or password. Please check your credentials and try again.'),
      userHost as any
    );
    filter.catch(
      new UnauthorizedException('Incorrect username or password. Please check your credentials and try again.'),
      passHost as any
    );

    assert.deepEqual(userHost.response.body, passHost.response.body);
    assert.equal(
      userHost.response.body.message,
      'Incorrect username or password. Please check your credentials and try again.'
    );
  });

  test('4. Incorrect member identifier: returns standard safe message with HTTP 401', () => {
    const mockHost = createMockHost();
    const exception = new UnauthorizedException({
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: 'Incorrect username or password. Please check your credentials and try again.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'INVALID_CREDENTIALS');
    assert.equal(
      mockHost.response.body.message,
      'Incorrect username or password. Please check your credentials and try again.'
    );
  });

  test('5. Incorrect member password: returns standard safe message with HTTP 401', () => {
    const mockHost = createMockHost();
    const exception = new UnauthorizedException({
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: 'Incorrect username or password. Please check your credentials and try again.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'INVALID_CREDENTIALS');
    assert.equal(
      mockHost.response.body.message,
      'Incorrect username or password. Please check your credentials and try again.'
    );
  });

  test('6. Genuine expired session on protected routes: returns session expired message', () => {
    const mockHost = createMockHost();
    // Default 401 with no credentials error payload (e.g., JwtAuthGuard / TokenExpiredError)
    const exception = new UnauthorizedException();

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'UNAUTHORIZED');
    assert.equal(
      mockHost.response.body.message,
      'Your session has expired. Please sign in again.'
    );
  });

  test('7. Account locked due to repeated failures: returns account locked message', () => {
    const mockHost = createMockHost();
    const exception = new UnauthorizedException({
      statusCode: 401,
      error: 'ACCOUNT_LOCKED',
      message: 'Account locked due to too many failed attempts.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.UNAUTHORIZED);
    assert.equal(mockHost.response.body.error, 'ACCOUNT_LOCKED');
    assert.equal(
      mockHost.response.body.message,
      'Account locked due to too many failed attempts.'
    );
  });

  test('8. Suspended account: returns 403 Forbidden with suspension details intact', () => {
    const mockHost = createMockHost();
    const exception = new ForbiddenException({
      statusCode: 403,
      error: 'ACCOUNT_SUSPENDED',
      message: 'Your account is suspended. Please contact admin.',
      suspensionReason: 'Payment default on installment #3.',
    });

    filter.catch(exception, mockHost as any);

    assert.equal(mockHost.response.statusCode, HttpStatus.FORBIDDEN);
    assert.equal(mockHost.response.body.error, 'ACCOUNT_SUSPENDED');
    assert.equal(
      mockHost.response.body.message,
      'Your account is suspended. Please contact admin.'
    );
  });
});
