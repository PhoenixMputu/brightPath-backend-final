import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { type Observable, tap } from 'rxjs';
import type { Env } from '../../config/env.schema.js';
import { clearAuthCookies } from './auth-cookies.js';

/**
 * Clears the auth cookies once the handler succeeds, so controllers and
 * services never touch the Response object. When the handler throws, the
 * cookies are kept, so the client can retry.
 */
@Injectable()
export class ClearAuthCookiesInterceptor implements NestInterceptor {
  private readonly domain: string | undefined;

  constructor(config: ConfigService<Env, true>) {
    this.domain = config.get('COOKIE_DOMAIN', { infer: true });
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(tap(() => clearAuthCookies(res, this.domain)));
  }
}
