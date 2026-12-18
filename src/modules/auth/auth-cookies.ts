import type { CookieOptions, Request, Response } from 'express';
import { API_PREFIX } from '../../common/api-prefix.js';
import type { AuthTokens } from './token.service.js';

export const ACCESS_TOKEN_COOKIE = 'access_token';
export const REFRESH_TOKEN_COOKIE = 'refresh_token';

/**
 * The refresh token is only sent to the auth routes (refresh, logout), never
 * with every API call, which keeps it off most requests and logs.
 */
export const REFRESH_TOKEN_COOKIE_PATH = `/${API_PREFIX}/auth`;

/**
 * What a handler returns to have the auth cookies set: the interceptor puts
 * `tokens` in cookies and sends only `body`, so tokens never reach the JSON.
 */
export class AuthCookiesResult<T> {
  constructor(
    readonly body: T,
    readonly tokens: AuthTokens,
  ) {}
}

/** Options shared by every credential cookie this API sets. */
export function secureCookieOptions(domain: string | undefined): CookieOptions {
  return {
    // Unreadable from JavaScript, so an XSS cannot steal the tokens.
    httpOnly: true,
    // HTTPS only. Chrome and Firefox still accept it on http://localhost;
    // Safari may not, so develop locally with one of those or over HTTPS.
    secure: true,
    // Not sent on cross-site requests: blocks CSRF on the cookie-based auth.
    // Requires the frontend on the same site as the API (e.g. app. and api.
    // of one domain); a frontend on another domain would never send them.
    sameSite: 'strict',
    ...(domain ? { domain } : {}),
  };
}

/** The auth cookies a request carries, each null when missing. */
export interface SessionCookies {
  accessToken: string | null;
  refreshToken: string | null;
}

function cookieValue(req: Request, name: string): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[
    name
  ];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function sessionCookiesFromRequest(req: Request): SessionCookies {
  return {
    accessToken: cookieValue(req, ACCESS_TOKEN_COOKIE),
    refreshToken: cookieValue(req, REFRESH_TOKEN_COOKIE),
  };
}

/**
 * Removes both auth cookies. Path and domain must match the ones they were
 * set with, or the browser keeps them.
 */
export function clearAuthCookies(
  res: Response,
  domain: string | undefined,
): void {
  const options = secureCookieOptions(domain);
  res.clearCookie(ACCESS_TOKEN_COOKIE, { ...options, path: '/' });
  res.clearCookie(REFRESH_TOKEN_COOKIE, {
    ...options,
    path: REFRESH_TOKEN_COOKIE_PATH,
  });
  res.setHeader('Cache-Control', 'no-store');
}

export function setAuthCookies(
  res: Response,
  tokens: AuthTokens,
  domain: string | undefined,
): void {
  const options = secureCookieOptions(domain);
  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    ...options,
    path: '/',
    maxAge: tokens.accessTtlSeconds * 1000,
  });
  res.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
    ...options,
    path: REFRESH_TOKEN_COOKIE_PATH,
    maxAge: tokens.refreshTtlSeconds * 1000,
  });
  // A response that sets credentials must never be stored by a cache.
  res.setHeader('Cache-Control', 'no-store');
}
