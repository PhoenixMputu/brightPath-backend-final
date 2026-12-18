import type { Request, Response } from 'express';
import { API_PREFIX } from '../../common/api-prefix.js';
import { secureCookieOptions } from './auth-cookies.js';
import { PASSWORD_RESET_TOKEN_TTL_SECONDS } from './password-reset-token.service.js';

export const PASSWORD_RESET_COOKIE = 'password_reset_token';

/** Only sent to the route that uses it, never with other API calls. */
export const PASSWORD_RESET_COOKIE_PATH = `/${API_PREFIX}/auth/reset-password`;

/**
 * What a handler returns to have the reset cookie set: the interceptor puts
 * `token` in the cookie and sends only `body`, so the token never reaches the
 * JSON nor the frontend's JavaScript.
 */
export class PasswordResetCookieResult<T> {
  constructor(
    readonly body: T,
    readonly token: string,
  ) {}
}

export function setPasswordResetCookie(
  res: Response,
  token: string,
  domain: string | undefined,
): void {
  res.cookie(PASSWORD_RESET_COOKIE, token, {
    ...secureCookieOptions(domain),
    path: PASSWORD_RESET_COOKIE_PATH,
    maxAge: PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000,
  });
  // A response that sets credentials must never be stored by a cache.
  res.setHeader('Cache-Control', 'no-store');
}

export function clearPasswordResetCookie(
  res: Response,
  domain: string | undefined,
): void {
  res.clearCookie(PASSWORD_RESET_COOKIE, {
    ...secureCookieOptions(domain),
    path: PASSWORD_RESET_COOKIE_PATH,
  });
}

/** The reset token from its httpOnly cookie, or null when there is none. */
export function passwordResetTokenFromCookie(req: Request): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[
    PASSWORD_RESET_COOKIE
  ];
  return typeof value === 'string' && value.length > 0 ? value : null;
}
