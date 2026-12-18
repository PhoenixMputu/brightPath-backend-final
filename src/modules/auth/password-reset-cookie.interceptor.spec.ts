import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { firstValueFrom, of } from 'rxjs';
import type { Env } from '../../config/env.schema.js';
import {
  PASSWORD_RESET_COOKIE,
  PASSWORD_RESET_COOKIE_PATH,
  PasswordResetCookieResult,
  passwordResetTokenFromCookie,
} from './password-reset-cookie.js';
import { PasswordResetCookieInterceptor } from './password-reset-cookie.interceptor.js';

describe('PasswordResetCookieInterceptor', () => {
  const res = { cookie: vi.fn(), clearCookie: vi.fn(), setHeader: vi.fn() };
  const context = {
    switchToHttp: () => ({ getResponse: () => res }),
  } as unknown as ExecutionContext;
  const handlerReturning = (value: unknown): CallHandler => ({
    handle: () => of(value),
  });
  const interceptor = new PasswordResetCookieInterceptor({
    get: () => 'example.com',
  } as unknown as ConfigService<Env, true>);

  beforeEach(() => vi.resetAllMocks());

  const run = (value: unknown) =>
    firstValueFrom(interceptor.intercept(context, handlerReturning(value)));

  it('moves the token into a secure cookie scoped to the reset route', async () => {
    const body = { message: 'ok' };

    await expect(
      run(new PasswordResetCookieResult(body, 'reset-token')),
    ).resolves.toBe(body);
    expect(res.cookie).toHaveBeenCalledWith(
      PASSWORD_RESET_COOKIE,
      'reset-token',
      {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        domain: 'example.com',
        path: PASSWORD_RESET_COOKIE_PATH,
        maxAge: 600_000,
      },
    );
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it('clears the cookie after any other successful result', async () => {
    const body = { message: 'done' };

    await expect(run(body)).resolves.toBe(body);
    expect(res.clearCookie).toHaveBeenCalledWith(PASSWORD_RESET_COOKIE, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      domain: 'example.com',
      path: PASSWORD_RESET_COOKIE_PATH,
    });
    expect(res.cookie).not.toHaveBeenCalled();
  });
});

describe('passwordResetTokenFromCookie', () => {
  const requestWith = (cookies: unknown) => ({ cookies }) as Request;

  it('reads the token from its cookie', () => {
    expect(
      passwordResetTokenFromCookie(
        requestWith({ [PASSWORD_RESET_COOKIE]: 'reset-token' }),
      ),
    ).toBe('reset-token');
  });

  it.each([
    ['no cookies', undefined],
    ['no reset cookie', { other: 'x' }],
    ['an empty cookie', { [PASSWORD_RESET_COOKIE]: '' }],
    ['a non-string cookie', { [PASSWORD_RESET_COOKIE]: { a: 1 } }],
  ])('returns null with %s', (_, cookies) => {
    expect(passwordResetTokenFromCookie(requestWith(cookies))).toBeNull();
  });
});
