import {
  Injectable,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';

export interface TurnstileVerifyResponse {
  success: boolean;
  'error-codes'?: string[];
  challenge_ts?: string;
  hostname?: string;
  action?: string;
  cdata?: string;
}

@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);
  private readonly verifyUrl = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  private readonly timeoutMs = 5000;

  /**
   * Returns whether Turnstile enforcement is strictly enabled.
   * Defaults to false if TURNSTILE_ENFORCE is absent or not set to 'true'.
   */
  isEnforced(): boolean {
    return (process.env.TURNSTILE_ENFORCE || '').trim().toLowerCase() === 'true';
  }

  /**
   * Evaluates token verification against the TURNSTILE_ENFORCE policy.
   *
   * When TURNSTILE_ENFORCE is 'true':
   *   Requires a valid token and verifies it with Cloudflare. Throws BadRequestException
   *   or HttpException on failure, blocking member login.
   *
   * When TURNSTILE_ENFORCE is 'false' (or unset/default):
   *   If a token is provided, attempts verification and logs the result.
   *   Missing, invalid, expired, or unavailable verification DOES NOT throw and DOES NOT
   *   block member login.
   */
  async validateMemberLogin(
    token?: string,
    clientIp?: string,
  ): Promise<{ verified: boolean; enforced: boolean }> {
    const enforced = this.isEnforced();

    if (!enforced) {
      if (!token || typeof token !== 'string' || !token.trim()) {
        this.logger.log(
          '[Turnstile] Token missing; TURNSTILE_ENFORCE is OFF (proceeding with member login).',
        );
        return { verified: false, enforced: false };
      }
      try {
        await this.verifyToken(token, clientIp);
        this.logger.log('[Turnstile] Token verified successfully (TURNSTILE_ENFORCE is OFF).');
        return { verified: true, enforced: false };
      } catch (err: any) {
        this.logger.warn(
          `[Turnstile] Verification failed but TURNSTILE_ENFORCE is OFF (proceeding with member login): ${err?.message || err}`,
        );
        return { verified: false, enforced: false };
      }
    }

    // When enforced is true:
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new BadRequestException('Security verification token is required.');
    }
    await this.verifyToken(token, clientIp);
    this.logger.log('[Turnstile] Token verified successfully (TURNSTILE_ENFORCE is ON).');
    return { verified: true, enforced: true };
  }

  /**
   * Verifies a Cloudflare Turnstile token against the official Siteverify API.
   *
   * @param token The Turnstile challenge response token submitted by the client.
   * @param clientIp Optional resolved client IP (from trusted reverse proxy).
   */
  async verifyToken(token?: string, clientIp?: string): Promise<TurnstileVerifyResponse> {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new BadRequestException('Security verification token is required.');
    }

    const secretKey = process.env.TURNSTILE_SECRET_KEY?.trim();
    if (!secretKey) {
      if (process.env.NODE_ENV === 'production') {
        this.logger.error('[Turnstile] TURNSTILE_SECRET_KEY is missing in production environment.');
        throw new HttpException(
          'Security verification service is misconfigured.',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      } else {
        this.logger.warn(
          '[Turnstile] TURNSTILE_SECRET_KEY is missing in non-production. Rejection enforced.',
        );
        throw new BadRequestException('Security verification key is not configured.');
      }
    }

    const trimmedToken = token.trim();
    const payload = new URLSearchParams();
    payload.append('secret', secretKey);
    payload.append('response', trimmedToken);

    // Omit remoteip if it cannot be established reliably or is empty
    if (clientIp && typeof clientIp === 'string' && clientIp.trim()) {
      payload.append('remoteip', clientIp.trim());
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await fetch(this.verifyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: payload.toString(),
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        this.logger.warn('[Turnstile] Verification request timed out after 5000ms.');
        throw new HttpException(
          'Security verification service timed out. Please try again.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      this.logger.error(`[Turnstile] Network failure calling Cloudflare: ${err?.message || err}`);
      throw new HttpException(
        'Security verification service temporarily unavailable. Please try again.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    } finally {
      clearTimeout(timeoutId);
    }

    if (!res.ok) {
      this.logger.warn(`[Turnstile] Siteverify endpoint returned HTTP ${res.status}`);
      throw new HttpException(
        'Security verification service temporarily unavailable. Please try again.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    let data: TurnstileVerifyResponse;
    try {
      data = (await res.json()) as TurnstileVerifyResponse;
    } catch {
      throw new HttpException(
        'Invalid response from security verification service.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (!data.success) {
      const errorCodes = data['error-codes'] || [];
      this.logger.warn(`[Turnstile] Verification failed with error codes: ${errorCodes.join(', ')}`);

      if (errorCodes.includes('timeout-or-duplicate')) {
        throw new BadRequestException(
          'Security verification token has expired or was already used. Please complete the security check again.',
        );
      }
      if (errorCodes.includes('invalid-input-response')) {
        throw new BadRequestException(
          'Invalid security verification token. Please complete the security check again.',
        );
      }
      if (errorCodes.includes('missing-input-response')) {
        throw new BadRequestException('Security verification token is required.');
      }
      throw new BadRequestException('Security verification failed. Please try again.');
    }

    // Hostname validation
    const isProd = process.env.NODE_ENV === 'production';
    const hostname = data.hostname?.toLowerCase()?.trim();

    if (isProd) {
      const allowedProductionHostnames = ['primeview.pk', 'www.primeview.pk'];
      if (!hostname || !allowedProductionHostnames.includes(hostname)) {
        this.logger.warn(`[Turnstile] Hostname mismatch in production: "${hostname}"`);
        throw new BadRequestException('Security verification origin mismatch.');
      }
    } else {
      const allowedDevHostnames = ['localhost', '127.0.0.1', 'primeview.pk', 'www.primeview.pk'];
      if (hostname && !allowedDevHostnames.includes(hostname) && !hostname.endsWith('.localhost')) {
        this.logger.warn(`[Turnstile] Hostname mismatch in development: "${hostname}"`);
        throw new BadRequestException('Security verification origin mismatch.');
      }
    }

    return data;
  }
}
