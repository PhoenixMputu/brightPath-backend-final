import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { map, type Observable } from 'rxjs';
import type { Env } from '../../config/env.schema.js';
import {
  clearPasswordResetCookie,
  PasswordResetCookieResult,
  setPasswordResetCookie,
} from './password-reset-cookie.js';

/**
 * Manages the password reset cookie, so controllers and services never touch
 * the Response object. On success, a handler that returns a
 * PasswordResetCookieResult gets the cookie set; any other result means the
 * token was used, and the cookie is cleared.
 *
 * Runs only on success: when the handler throws, the cookie is left as is.
 */
@Injectable()
export class PasswordResetCookieInterceptor implements NestInterceptor {
  private readonly domain: string | undefined;

  constructor(config: ConfigService<Env, true>) {
    this.domain = config.get('COOKIE_DOMAIN', { infer: true });
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      map((result: unknown) => {
        if (result instanceof PasswordResetCookieResult) {
          setPasswordResetCookie(res, result.token, this.domain);
          return result.body as unknown;
        }
        clearPasswordResetCookie(res, this.domain);
        return result;
      }),
    );
  }
}
