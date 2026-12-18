import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  EmailDeliveryError,
  EmailRecipientRejectedError,
  EmailService,
} from '../../integrations/resend/email.service.js';
import { UsersService } from '../users/users.service.js';
import { AuthService } from './auth.service.js';
import { otpClient, OtpService } from './otp.service.js';
import { PasswordResetTokenService } from './password-reset-token.service.js';
import { PasswordService } from './password.service.js';
import { TokenService } from './token.service.js';

const IP = '203.0.113.7';

describe('AuthService', () => {
  const usersService = {
    create: vi.fn(),
    delete: vi.fn(),
    findByEmail: vi.fn(),
    findCredentialsByEmail: vi.fn(),
    activate: vi.fn(),
    isActive: vi.fn(),
    updatePassword: vi.fn(),
  };
  const passwordService = {
    hash: vi.fn(),
    verify: vi.fn(),
    verifyNothing: vi.fn(),
  };
  const otpService = {
    issue: vi.fn(),
    revoke: vi.fn(),
    verify: vi.fn(),
    tryStartCooldown: vi.fn(),
    clearCooldown: vi.fn(),
    tryCountResend: vi.fn(),
    isLocked: vi.fn(),
  };
  const emailService = { send: vi.fn() };
  const tokenService = {
    issue: vi.fn(),
    revoke: vi.fn(),
    rotate: vi.fn(),
    revokeAllForUser: vi.fn(),
    sessionOf: vi.fn(),
  };
  const passwordResetTokenService = { issue: vi.fn(), consume: vi.fn() };
  const service = new AuthService(
    usersService as unknown as UsersService,
    passwordService as unknown as PasswordService,
    otpService as unknown as OtpService,
    emailService as unknown as EmailService,
    tokenService as unknown as TokenService,
    passwordResetTokenService as unknown as PasswordResetTokenService,
  );
  const tokens = {
    sessionId: 's-1',
    accessToken: 'access.jwt',
    refreshToken: 'refresh.jwt',
    accessTtlSeconds: 900,
    refreshTtlSeconds: 604_800,
  };

  const profile = {
    firstName: 'Victory',
    lastName: 'Deo',
    email: 'victory.deo@example.com',
    phone: '+243812345678',
    provinceId: '019a6b1c-2d3e-7f40-8a51-6b7c8d9e0f12',
    city: 'Lubumbashi',
  };
  const dto = { ...profile, password: 'Str0ngPassword' };
  const user = {
    id: 'u-1',
    ...profile,
    status: 'INACTIVE' as const,
    createdAt: new Date(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    passwordService.hash.mockResolvedValue('$argon2id$hash');
    usersService.create.mockResolvedValue(user);
    usersService.delete.mockResolvedValue(undefined);
    otpService.issue.mockResolvedValue('042137');
    otpService.revoke.mockResolvedValue(undefined);
    emailService.send.mockResolvedValue('email-1');
  });

  it('hashes the password and never passes it in plain text', async () => {
    await expect(service.register(dto)).resolves.toBe(user);

    expect(passwordService.hash).toHaveBeenCalledWith('Str0ngPassword');
    expect(usersService.create).toHaveBeenCalledWith({
      ...profile,
      passwordHash: '$argon2id$hash',
    });
    expect(JSON.stringify(usersService.create.mock.calls)).not.toContain(
      'Str0ngPassword',
    );
  });

  it('issues a code for the new user and emails it to them', async () => {
    await service.register(dto);

    expect(otpService.issue).toHaveBeenCalledWith('registration', 'u-1');
    expect(emailService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: profile.email,
        idempotencyKey: 'registration-otp/u-1',
        text: expect.stringContaining('042137') as string,
        html: expect.stringContaining('042137') as string,
      }),
    );
    expect(usersService.delete).not.toHaveBeenCalled();
  });

  it('does not create the user when hashing fails', async () => {
    passwordService.hash.mockRejectedValue(new Error('out of memory'));

    await expect(service.register(dto)).rejects.toThrow('out of memory');
    expect(usersService.create).not.toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  it('sends nothing when the user cannot be created', async () => {
    usersService.create.mockRejectedValue(new Error('conflict'));

    await expect(service.register(dto)).rejects.toThrow('conflict');
    expect(otpService.issue).not.toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  const unavailable = async () => {
    const err = await service.register(dto).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    return (err as ServiceUnavailableException).getResponse();
  };

  it('deletes the user and its code when the email cannot be sent', async () => {
    emailService.send.mockRejectedValue(new EmailDeliveryError('TimeoutError'));

    await expect(unavailable()).resolves.toEqual({
      statusCode: 503,
      code: 'VERIFICATION_EMAIL_NOT_SENT',
      message: 'Verification email could not be sent, please try again',
    });
    expect(otpService.revoke).toHaveBeenCalledWith('registration', 'u-1');
    expect(usersService.delete).toHaveBeenCalledWith('u-1');
  });

  it('deletes the user and answers 400 EMAIL_UNDELIVERABLE when the address is refused', async () => {
    emailService.send.mockRejectedValue(
      new EmailRecipientRejectedError('validation_error'),
    );

    const err = await service.register(dto).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      code: 'EMAIL_UNDELIVERABLE',
      message: 'This email address cannot receive emails, use another one',
    });
    expect(otpService.revoke).toHaveBeenCalledWith('registration', 'u-1');
    expect(usersService.delete).toHaveBeenCalledWith('u-1');
  });

  it('deletes the user without emailing when the code cannot be stored', async () => {
    otpService.issue.mockRejectedValue(new Error('ECONNREFUSED'));

    await unavailable();
    expect(emailService.send).not.toHaveBeenCalled();
    expect(usersService.delete).toHaveBeenCalledWith('u-1');
  });

  it('still answers 503 when the rollback itself fails', async () => {
    emailService.send.mockRejectedValue(new EmailDeliveryError('x'));
    otpService.revoke.mockRejectedValue(new Error('ECONNREFUSED'));
    usersService.delete.mockRejectedValue(new Error('db down'));

    await unavailable();
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  describe('verifyEmail', () => {
    const input = { email: profile.email, code: '042137' };

    const errorOf = async () => {
      const err = await service.verifyEmail(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      return {
        status: (err as HttpException).getStatus(),
        body: (err as HttpException).getResponse(),
      };
    };

    beforeEach(() => usersService.findByEmail.mockResolvedValue(user));

    describe('with a valid code', () => {
      const active = { ...user, status: 'ACTIVE' };

      beforeEach(() => {
        otpService.verify.mockResolvedValue('valid');
        usersService.activate.mockResolvedValue(active);
        tokenService.issue.mockResolvedValue(tokens);
        tokenService.revoke.mockResolvedValue(undefined);
      });

      it('activates the user and signs them in with a new session', async () => {
        await expect(service.verifyEmail(input)).resolves.toEqual({
          user: active,
          tokens,
        });
        expect(usersService.findByEmail).toHaveBeenCalledWith(profile.email);
        expect(otpService.verify).toHaveBeenCalledWith(
          'registration',
          'u-1',
          '042137',
        );
        expect(tokenService.issue).toHaveBeenCalledWith('u-1');
        expect(usersService.activate).toHaveBeenCalledWith('u-1');
      });

      it('opens the session before activating the account', async () => {
        await service.verifyEmail(input);
        expect(tokenService.issue.mock.invocationCallOrder[0]).toBeLessThan(
          usersService.activate.mock.invocationCallOrder[0],
        );
      });

      it('answers 503 and leaves the account inactive when the session cannot be opened', async () => {
        tokenService.issue.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(errorOf()).resolves.toEqual({
          status: 503,
          body: {
            statusCode: 503,
            code: 'SESSION_NOT_OPENED',
            message:
              'Could not sign you in, please request a new verification code',
          },
        });
        expect(usersService.activate).not.toHaveBeenCalled();
      });

      it('revokes the session when the activation fails', async () => {
        const failure = new Error('db down');
        usersService.activate.mockRejectedValue(failure);

        await expect(service.verifyEmail(input)).rejects.toBe(failure);
        expect(tokenService.revoke).toHaveBeenCalledWith('u-1', 's-1');
      });

      it('still reports the activation error, and logs the orphan session, when the revoke fails too', async () => {
        const failure = new Error('db down');
        usersService.activate.mockRejectedValue(failure);
        tokenService.revoke.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(service.verifyEmail(input)).rejects.toBe(failure);
        expect(Logger.prototype.error).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'u-1', sessionId: 's-1' }),
          'Session revoke failed, orphan session left until it expires',
        );
      });
    });

    it('opens no session when the code is not valid', async () => {
      otpService.verify.mockResolvedValue('invalid');

      await expect(service.verifyEmail(input)).rejects.toThrow(
        BadRequestException,
      );
      expect(tokenService.issue).not.toHaveBeenCalled();
    });

    it('answers an unknown email exactly like a wrong code', async () => {
      usersService.findByEmail.mockResolvedValue(null);
      const unknown = await errorOf();

      usersService.findByEmail.mockResolvedValue(user);
      otpService.verify.mockResolvedValue('invalid');
      const wrong = await errorOf();

      expect(unknown).toEqual(wrong);
      expect(wrong).toEqual({
        status: 400,
        body: {
          statusCode: 400,
          code: 'OTP_INVALID',
          message: 'Verification code is invalid',
        },
      });
      expect(usersService.activate).not.toHaveBeenCalled();
    });

    it('refuses an already verified user without touching the code', async () => {
      usersService.findByEmail.mockResolvedValue({ ...user, status: 'ACTIVE' });

      const err = await service.verifyEmail(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'EMAIL_ALREADY_VERIFIED',
      });
      expect(otpService.verify).not.toHaveBeenCalled();
    });

    it('reports an expired code', async () => {
      otpService.verify.mockResolvedValue('expired');

      const { status, body } = await errorOf();
      expect(status).toBe(400);
      expect(body).toMatchObject({ code: 'OTP_EXPIRED' });
    });

    it('answers 429 after too many attempts', async () => {
      otpService.verify.mockResolvedValue('too_many_attempts');

      await expect(errorOf()).resolves.toEqual({
        status: 429,
        body: {
          statusCode: 429,
          code: 'OTP_TOO_MANY_ATTEMPTS',
          message: 'Too many attempts, request a new code',
        },
      });
      expect(usersService.activate).not.toHaveBeenCalled();
    });

    it('answers 429 when the daily attempts are used up', async () => {
      otpService.verify.mockResolvedValue('locked');

      await expect(errorOf()).resolves.toEqual({
        status: 429,
        body: {
          statusCode: 429,
          code: 'OTP_VERIFICATION_LOCKED',
          message: 'Too many failed attempts, please try again later',
        },
      });
      expect(usersService.activate).not.toHaveBeenCalled();
    });

    it('does not mistake other errors for a bad code', async () => {
      const failure = new Error('ECONNREFUSED');
      otpService.verify.mockRejectedValue(failure);

      const err = await service.verifyEmail(input).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(BadRequestException);
      expect(err).toBe(failure);
    });
  });

  describe('resendVerificationCode', () => {
    const input = { email: profile.email };

    beforeEach(() => {
      usersService.findByEmail.mockResolvedValue(user);
      otpService.tryStartCooldown.mockResolvedValue(true);
      otpService.clearCooldown.mockResolvedValue(undefined);
      otpService.tryCountResend.mockResolvedValue(true);
      otpService.isLocked.mockResolvedValue(false);
    });

    /** Resolves with the HttpException the resend rejects with. */
    const resendError = async () => {
      const err = await service
        .resendVerificationCode(input)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      return {
        status: (err as HttpException).getStatus(),
        body: (err as HttpException).getResponse(),
      };
    };

    it('emails no new code to a locked user', async () => {
      otpService.isLocked.mockResolvedValue(true);

      await expect(resendError()).resolves.toEqual({
        status: 429,
        body: {
          statusCode: 429,
          code: 'OTP_VERIFICATION_LOCKED',
          message: 'Too many failed attempts, please try again later',
        },
      });
      expect(otpService.isLocked).toHaveBeenCalledWith('registration', 'u-1');
      expect(otpService.tryStartCooldown).not.toHaveBeenCalled();
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('answers 429 past the hourly resend limit and sends nothing', async () => {
      otpService.tryCountResend.mockResolvedValue(false);

      await expect(resendError()).resolves.toEqual({
        status: 429,
        body: {
          statusCode: 429,
          code: 'OTP_RESEND_LIMIT_REACHED',
          message: 'Too many codes requested, please try again later',
        },
      });
      expect(otpService.tryCountResend).toHaveBeenCalledWith(
        'registration',
        'u-1',
      );
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('does not count a resend refused by the cooldown', async () => {
      otpService.tryStartCooldown.mockResolvedValue(false);

      await resendError();
      expect(otpService.tryCountResend).not.toHaveBeenCalled();
    });

    it('issues a new code and emails it with a fresh idempotency key', async () => {
      await expect(
        service.resendVerificationCode(input),
      ).resolves.toBeUndefined();
      await service.resendVerificationCode(input);

      expect(usersService.findByEmail).toHaveBeenCalledWith(profile.email);
      expect(otpService.tryStartCooldown).toHaveBeenCalledWith(
        'registration',
        'u-1',
      );
      expect(otpService.issue).toHaveBeenCalledWith('registration', 'u-1');
      const [first, second] = emailService.send.mock.calls.map(
        ([arg]) => arg as { to: string; idempotencyKey: string; text: string },
      );
      expect(first.to).toBe(profile.email);
      expect(first.text).toContain('042137');
      expect(first.idempotencyKey).toMatch(/^resend-otp\/u-1\/[0-9a-f-]{36}$/);
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    });

    it.each([
      ['an unknown email', null],
      ['an already verified user', { ...user, status: 'ACTIVE' }],
    ])('silently does nothing for %s', async (_label, found) => {
      usersService.findByEmail.mockResolvedValue(found);

      await expect(
        service.resendVerificationCode(input),
      ).resolves.toBeUndefined();
      expect(otpService.tryStartCooldown).not.toHaveBeenCalled();
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('answers 429 during the cooldown and keeps the current code', async () => {
      otpService.tryStartCooldown.mockResolvedValue(false);

      const err = await service
        .resendVerificationCode(input)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(429);
      expect((err as HttpException).getResponse()).toEqual({
        statusCode: 429,
        code: 'OTP_RESEND_TOO_SOON',
        message: 'A code was sent recently, please wait before asking again',
      });
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('answers 503 and lifts the cooldown when the email cannot be sent', async () => {
      emailService.send.mockRejectedValue(
        new EmailDeliveryError('TimeoutError'),
      );

      const err = await service
        .resendVerificationCode(input)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).getResponse()).toMatchObject({
        code: 'VERIFICATION_EMAIL_NOT_SENT',
      });
      expect(otpService.clearCooldown).toHaveBeenCalledWith(
        'registration',
        'u-1',
      );
      // Unlike a failed registration, the account is kept.
      expect(usersService.delete).not.toHaveBeenCalled();
    });

    it('answers 503 when the new code cannot be stored', async () => {
      otpService.issue.mockRejectedValue(new Error('ECONNREFUSED'));

      const err = await service
        .resendVerificationCode(input)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(emailService.send).not.toHaveBeenCalled();
      expect(otpService.clearCooldown).toHaveBeenCalledWith(
        'registration',
        'u-1',
      );
    });
  });

  describe('login', () => {
    const credentials = {
      id: 'u-1',
      email: profile.email,
      firstName: profile.firstName,
      status: 'ACTIVE' as const,
      passwordHash: '$argon2id$stored',
    };
    const login = { email: profile.email, password: 'Str0ngPassword' };

    /** Status and body of the HttpException `login` rejects with. */
    const errorOf = async () => {
      const err = (await service
        .login(login)
        .catch((e: unknown) => e)) as HttpException;
      return { status: err.getStatus(), body: err.getResponse() };
    };

    beforeEach(() => {
      usersService.findCredentialsByEmail.mockResolvedValue(credentials);
      passwordService.verify.mockResolvedValue(true);
      passwordService.verifyNothing.mockResolvedValue(false);
      otpService.isLocked.mockResolvedValue(false);
      otpService.tryStartCooldown.mockResolvedValue(true);
      otpService.tryCountResend.mockResolvedValue(true);
      otpService.clearCooldown.mockResolvedValue(undefined);
    });

    it('checks the password, then emails a sign-in code', async () => {
      await expect(service.login(login)).resolves.toBeUndefined();

      expect(usersService.findCredentialsByEmail).toHaveBeenCalledWith(
        profile.email,
      );
      expect(passwordService.verify).toHaveBeenCalledWith(
        '$argon2id$stored',
        'Str0ngPassword',
      );
      expect(otpService.issue).toHaveBeenCalledWith('login', 'u-1');
      expect(emailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: profile.email,
          subject: 'Your BrightPath sign-in code: 042137',
          idempotencyKey: expect.stringMatching(
            /^login-otp\/u-1\/[0-9a-f-]{36}$/,
          ) as string,
        }),
      );
      // No session before the code is verified.
      expect(tokenService.issue).not.toHaveBeenCalled();
    });

    it('answers 401 INVALID_CREDENTIALS on a wrong password, and sends nothing', async () => {
      passwordService.verify.mockResolvedValue(false);

      await expect(errorOf()).resolves.toEqual({
        status: 401,
        body: {
          statusCode: 401,
          code: 'INVALID_CREDENTIALS',
          message: 'Email or password is incorrect',
        },
      });
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('answers an unknown email like a wrong password, after the same hashing work', async () => {
      usersService.findCredentialsByEmail.mockResolvedValue(null);

      const unknown = await errorOf();
      passwordService.verify.mockResolvedValue(false);
      usersService.findCredentialsByEmail.mockResolvedValue(credentials);

      await expect(errorOf()).resolves.toEqual(unknown);
      expect(passwordService.verifyNothing).toHaveBeenCalledWith(
        'Str0ngPassword',
      );
      expect(otpService.issue).not.toHaveBeenCalled();
    });

    it('answers 403 EMAIL_NOT_VERIFIED for an inactive account with the right password', async () => {
      usersService.findCredentialsByEmail.mockResolvedValue({
        ...credentials,
        status: 'INACTIVE',
      });

      await expect(errorOf()).resolves.toMatchObject({
        status: 403,
        body: { code: 'EMAIL_NOT_VERIFIED' },
      });
      expect(otpService.issue).not.toHaveBeenCalled();
    });

    it('does not reveal an inactive account behind a wrong password', async () => {
      usersService.findCredentialsByEmail.mockResolvedValue({
        ...credentials,
        status: 'INACTIVE',
      });
      passwordService.verify.mockResolvedValue(false);

      await expect(errorOf()).resolves.toMatchObject({
        status: 401,
        body: { code: 'INVALID_CREDENTIALS' },
      });
    });

    it.each([
      [
        'the user is locked',
        () => otpService.isLocked.mockResolvedValue(true),
        'OTP_VERIFICATION_LOCKED',
      ],
      [
        'a code was sent less than a minute ago',
        () => otpService.tryStartCooldown.mockResolvedValue(false),
        'OTP_RESEND_TOO_SOON',
      ],
      [
        'too many codes were sent this hour',
        () => otpService.tryCountResend.mockResolvedValue(false),
        'OTP_RESEND_LIMIT_REACHED',
      ],
    ])('answers 429 and sends nothing when %s', async (_, arrange, code) => {
      arrange();

      await expect(errorOf()).resolves.toMatchObject({
        status: 429,
        body: { code },
      });
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('uses the sign-in limits, not the registration ones', async () => {
      await service.login(login);

      for (const call of [
        otpService.isLocked,
        otpService.tryStartCooldown,
        otpService.tryCountResend,
        otpService.issue,
      ]) {
        expect(call).toHaveBeenCalledWith('login', 'u-1');
      }
    });

    it('answers 503 LOGIN_CODE_NOT_SENT and lifts the cooldown when the email fails', async () => {
      emailService.send.mockRejectedValue(new EmailDeliveryError('down'));

      await expect(errorOf()).resolves.toMatchObject({
        status: 503,
        body: { code: 'LOGIN_CODE_NOT_SENT' },
      });
      expect(otpService.clearCooldown).toHaveBeenCalledWith('login', 'u-1');
    });

    it('answers 503 LOGIN_CODE_NOT_SENT when the code cannot be stored', async () => {
      otpService.issue.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(errorOf()).resolves.toMatchObject({
        status: 503,
        body: { code: 'LOGIN_CODE_NOT_SENT' },
      });
      expect(emailService.send).not.toHaveBeenCalled();
    });
  });

  describe('verifyLogin', () => {
    const active = { ...user, status: 'ACTIVE' as const };
    const dto = { email: profile.email, code: '042137' };

    const errorOf = async () => {
      const err = (await service
        .verifyLogin(dto)
        .catch((e: unknown) => e)) as HttpException;
      return { status: err.getStatus(), body: err.getResponse() };
    };

    beforeEach(() => {
      usersService.findByEmail.mockResolvedValue(active);
      otpService.verify.mockResolvedValue('valid');
      tokenService.issue.mockResolvedValue(tokens);
    });

    it('opens a session when the sign-in code matches', async () => {
      await expect(service.verifyLogin(dto)).resolves.toEqual({
        user: active,
        tokens,
      });
      expect(otpService.verify).toHaveBeenCalledWith('login', 'u-1', '042137');
      expect(tokenService.issue).toHaveBeenCalledWith('u-1');
      expect(usersService.activate).not.toHaveBeenCalled();
    });

    it.each([
      ['unknown', null],
      ['inactive', user],
    ])(
      'answers 400 OTP_INVALID for an %s account without checking a code',
      async (_, found) => {
        usersService.findByEmail.mockResolvedValue(found);

        await expect(errorOf()).resolves.toMatchObject({
          status: 400,
          body: { code: 'OTP_INVALID' },
        });
        expect(otpService.verify).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['invalid', 400, 'OTP_INVALID'],
      ['expired', 400, 'OTP_EXPIRED'],
      ['too_many_attempts', 429, 'OTP_TOO_MANY_ATTEMPTS'],
      ['locked', 429, 'OTP_VERIFICATION_LOCKED'],
    ])(
      'answers %s with %i %s and opens no session',
      async (check, status, code) => {
        otpService.verify.mockResolvedValue(check);

        await expect(errorOf()).resolves.toMatchObject({
          status,
          body: { code },
        });
        expect(tokenService.issue).not.toHaveBeenCalled();
      },
    );

    it('answers 503 SESSION_NOT_OPENED when the session cannot be stored', async () => {
      tokenService.issue.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(errorOf()).resolves.toMatchObject({
        status: 503,
        body: { code: 'SESSION_NOT_OPENED' },
      });
    });
  });

  describe('logout', () => {
    const cookies = { accessToken: 'a.jwt', refreshToken: 'r.jwt' };

    it('ends the session the cookies belong to', async () => {
      tokenService.sessionOf.mockResolvedValue({
        userId: 'u-1',
        sessionId: 's-1',
      });

      await service.logout(cookies);
      expect(tokenService.sessionOf).toHaveBeenCalledWith(cookies);
      expect(tokenService.revoke).toHaveBeenCalledWith('u-1', 's-1');
    });

    it('succeeds without ending anything when no token is valid', async () => {
      tokenService.sessionOf.mockResolvedValue(null);

      await expect(service.logout(cookies)).resolves.toBeUndefined();
      expect(tokenService.revoke).not.toHaveBeenCalled();
    });

    it('fails when the session cannot be ended', async () => {
      tokenService.sessionOf.mockResolvedValue({
        userId: 'u-1',
        sessionId: 's-1',
      });
      tokenService.revoke.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(service.logout(cookies)).rejects.toThrow('ECONNREFUSED');
    });
  });

  describe('refresh', () => {
    const session = { userId: 'u-1', sessionId: 's-1', refreshToken: 'r.jwt' };
    const invalid = {
      status: 401,
      body: {
        statusCode: 401,
        code: 'REFRESH_TOKEN_INVALID',
        message: 'Session expired, please sign in again',
      },
    };
    const errorOf = async () => {
      const err = await service.refresh(session).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      return {
        status: (err as HttpException).getStatus(),
        body: (err as HttpException).getResponse(),
      };
    };

    beforeEach(() => usersService.isActive.mockResolvedValue(true));

    it('returns the rotated tokens of the same session', async () => {
      tokenService.rotate.mockResolvedValue({ status: 'rotated', tokens });

      await expect(service.refresh(session)).resolves.toBe(tokens);
      expect(usersService.isActive).toHaveBeenCalledWith('u-1');
      expect(tokenService.rotate).toHaveBeenCalledWith('u-1', 's-1', 'r.jwt');
      expect(tokenService.revoke).not.toHaveBeenCalled();
    });

    it('answers 401 when the session is gone', async () => {
      tokenService.rotate.mockResolvedValue({ status: 'unknown' });
      await expect(errorOf()).resolves.toEqual(invalid);
    });

    it('answers 401 and logs a warning when the token was already used', async () => {
      tokenService.rotate.mockResolvedValue({ status: 'reused' });

      await expect(errorOf()).resolves.toEqual(invalid);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        { userId: 'u-1', sessionId: 's-1' },
        'Refresh token reuse detected, session revoked',
      );
    });

    it('revokes the session and answers 401 when the account is not active', async () => {
      usersService.isActive.mockResolvedValue(false);

      await expect(errorOf()).resolves.toEqual(invalid);
      expect(tokenService.revoke).toHaveBeenCalledWith('u-1', 's-1');
      expect(tokenService.rotate).not.toHaveBeenCalled();
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        { userId: 'u-1', sessionId: 's-1' },
        'Refresh refused, account not active',
      );
    });

    it('lets a Redis failure through instead of signing the user out', async () => {
      const failure = new Error('ECONNREFUSED');
      tokenService.rotate.mockRejectedValue(failure);
      await expect(service.refresh(session)).rejects.toBe(failure);
    });
  });

  describe('forgotPassword', () => {
    const active = { ...user, status: 'ACTIVE' as const };
    const dto = { email: profile.email };

    beforeEach(() => {
      usersService.findByEmail.mockResolvedValue(active);
      otpService.isLocked.mockResolvedValue(false);
      otpService.tryStartCooldown.mockResolvedValue(true);
      otpService.tryCountResend.mockResolvedValue(true);
      otpService.clearCooldown.mockResolvedValue(undefined);
    });

    it('emails a reset code to an active account, in the background', async () => {
      await expect(service.forgotPassword(dto, IP)).resolves.toBeUndefined();

      await vi.waitFor(() => expect(emailService.send).toHaveBeenCalled());
      expect(otpService.issue).toHaveBeenCalledWith('password-reset', 'u-1');
      expect(otpService.isLocked).toHaveBeenCalledWith(
        'password-reset',
        'u-1',
        otpClient(IP),
      );
      expect(otpService.tryCountResend).toHaveBeenCalledWith(
        'password-reset',
        'u-1',
        otpClient(IP),
      );
      const email = emailService.send.mock.calls[0][0] as {
        to: string;
        subject: string;
        text: string;
        idempotencyKey: string;
      };
      expect(email.to).toBe(profile.email);
      expect(email.subject).toContain('password reset code');
      expect(email.text).toContain('042137');
      expect(email.idempotencyKey).toMatch(/^password-reset-otp\/u-1\//);
    });

    it('answers before the code is issued or sent', async () => {
      let release: () => void = () => undefined;
      otpService.isLocked.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve(false);
        }),
      );

      await service.forgotPassword(dto, IP);
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();

      release();
      await vi.waitFor(() => expect(emailService.send).toHaveBeenCalled());
    });

    it.each([
      ['unknown', null],
      ['inactive', user],
    ])('silently sends nothing to an %s account', async (_, found) => {
      usersService.findByEmail.mockResolvedValue(found);

      await expect(service.forgotPassword(dto, IP)).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(otpService.tryStartCooldown).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it.each([
      ['locked', () => otpService.isLocked.mockResolvedValue(true)],
      [
        'in the cooldown',
        () => otpService.tryStartCooldown.mockResolvedValue(false),
      ],
      [
        'over the hourly limit',
        () => otpService.tryCountResend.mockResolvedValue(false),
      ],
    ])('silently sends nothing when the user is %s', async (_, arrange) => {
      arrange();

      await expect(service.forgotPassword(dto, IP)).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(otpService.issue).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('clears the cooldown and logs when the email fails, without failing the request', async () => {
      emailService.send.mockRejectedValue(new EmailDeliveryError('down'));

      await expect(service.forgotPassword(dto, IP)).resolves.toBeUndefined();
      await vi.waitFor(() =>
        expect(otpService.clearCooldown).toHaveBeenCalledWith(
          'password-reset',
          'u-1',
        ),
      );
      await vi.waitFor(() =>
        expect(Logger.prototype.warn).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'u-1' }),
          'Password reset code not sent',
        ),
      );
    });
  });

  describe('verifyPasswordResetCode', () => {
    const active = { ...user, status: 'ACTIVE' as const };
    const dto = { email: profile.email, code: '042137' };

    const errorOf = async () => {
      const err = (await service
        .verifyPasswordResetCode(dto, IP)
        .catch((e: unknown) => e)) as HttpException;
      return { status: err.getStatus(), body: err.getResponse() };
    };

    beforeEach(() => {
      usersService.findByEmail.mockResolvedValue(active);
      otpService.verify.mockResolvedValue('valid');
      passwordResetTokenService.issue.mockResolvedValue('reset-token');
    });

    it('exchanges a valid reset code for a reset token', async () => {
      await expect(service.verifyPasswordResetCode(dto, IP)).resolves.toBe(
        'reset-token',
      );
      expect(otpService.verify).toHaveBeenCalledWith(
        'password-reset',
        'u-1',
        '042137',
        otpClient(IP),
      );
      expect(passwordResetTokenService.issue).toHaveBeenCalledWith('u-1');
    });

    it.each([
      ['unknown', null],
      ['inactive', user],
    ])(
      'answers 400 RESET_CODE_INVALID for an %s account, after the same hashing work',
      async (_, found) => {
        usersService.findByEmail.mockResolvedValue(found);

        await expect(errorOf()).resolves.toMatchObject({
          status: 400,
          body: { code: 'RESET_CODE_INVALID' },
        });
        expect(passwordService.verifyNothing).toHaveBeenCalledWith('042137');
        expect(otpService.verify).not.toHaveBeenCalled();
      },
    );

    it.each(['invalid', 'expired', 'too_many_attempts', 'locked'])(
      'answers %s with the same 400 RESET_CODE_INVALID and issues no token',
      async (check) => {
        otpService.verify.mockResolvedValue(check);

        await expect(errorOf()).resolves.toMatchObject({
          status: 400,
          body: { code: 'RESET_CODE_INVALID' },
        });
        expect(passwordResetTokenService.issue).not.toHaveBeenCalled();
      },
    );

    it('answers 503 PASSWORD_RESET_NOT_STARTED when the token cannot be stored', async () => {
      passwordResetTokenService.issue.mockRejectedValue(new Error('down'));

      await expect(errorOf()).resolves.toMatchObject({
        status: 503,
        body: { code: 'PASSWORD_RESET_NOT_STARTED' },
      });
    });
  });

  describe('resetPassword', () => {
    const active = { ...user, status: 'ACTIVE' as const };

    const errorOf = async (token: string | null) => {
      const err = (await service
        .resetPassword(token, 'N3wStr0ngPassword')
        .catch((e: unknown) => e)) as HttpException;
      return { status: err.getStatus(), body: err.getResponse() };
    };

    beforeEach(() => {
      passwordResetTokenService.consume.mockResolvedValue('u-1');
      tokenService.revokeAllForUser.mockResolvedValue(2);
      usersService.updatePassword.mockResolvedValue(active);
      tokenService.issue.mockResolvedValue(tokens);
    });

    it('sets the new password hash, signs out everywhere and signs in here', async () => {
      await expect(
        service.resetPassword('reset-token', 'N3wStr0ngPassword'),
      ).resolves.toEqual({ user: active, tokens });

      expect(passwordResetTokenService.consume).toHaveBeenCalledWith(
        'reset-token',
      );
      expect(passwordService.hash).toHaveBeenCalledWith('N3wStr0ngPassword');
      expect(usersService.updatePassword).toHaveBeenCalledWith(
        'u-1',
        '$argon2id$hash',
      );
      expect(tokenService.revokeAllForUser).toHaveBeenCalledWith('u-1');
      expect(otpService.revoke).toHaveBeenCalledWith('login', 'u-1');
    });

    it('revokes the sessions before changing the password', async () => {
      await service.resetPassword('reset-token', 'N3wStr0ngPassword');

      expect(
        tokenService.revokeAllForUser.mock.invocationCallOrder[0],
      ).toBeLessThan(usersService.updatePassword.mock.invocationCallOrder[0]);
    });

    it('opens the new session only once the password and the old sign-in code are gone', async () => {
      await service.resetPassword('reset-token', 'N3wStr0ngPassword');

      const issuedAt = tokenService.issue.mock.invocationCallOrder[0];
      expect(tokenService.issue).toHaveBeenCalledWith('u-1');
      expect(
        tokenService.revokeAllForUser.mock.invocationCallOrder[0],
      ).toBeLessThan(issuedAt);
      expect(
        usersService.updatePassword.mock.invocationCallOrder[0],
      ).toBeLessThan(issuedAt);
      expect(otpService.revoke.mock.invocationCallOrder[0]).toBeLessThan(
        issuedAt,
      );
    });

    it('answers 503 PASSWORD_RESET_SESSION_NOT_OPENED, password changed, when the session cannot be opened', async () => {
      tokenService.issue.mockRejectedValue(new Error('down'));

      await expect(errorOf('reset-token')).resolves.toMatchObject({
        status: 503,
        body: {
          code: 'PASSWORD_RESET_SESSION_NOT_OPENED',
          message: expect.stringContaining('Sign in with your new password'),
        },
      });
      expect(usersService.updatePassword).toHaveBeenCalled();
      await vi.waitFor(() => expect(emailService.send).toHaveBeenCalled());
    });

    it('emails a confirmation of the change', async () => {
      await service.resetPassword('reset-token', 'N3wStr0ngPassword');

      await vi.waitFor(() => expect(emailService.send).toHaveBeenCalled());
      const email = emailService.send.mock.calls[0][0] as {
        to: string;
        subject: string;
        text: string;
      };
      expect(email.to).toBe(profile.email);
      expect(email.subject).toContain('has been changed');
      expect(email.text).not.toContain('N3wStr0ngPassword');
    });

    it('still succeeds when the confirmation email fails', async () => {
      emailService.send.mockRejectedValue(new EmailDeliveryError('down'));

      await expect(
        service.resetPassword('reset-token', 'N3wStr0ngPassword'),
      ).resolves.toEqual({ user: active, tokens });
      await vi.waitFor(() =>
        expect(Logger.prototype.warn).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'u-1' }),
          'Password change email not sent',
        ),
      );
    });

    it('answers 401 RESET_TOKEN_INVALID without a token', async () => {
      await expect(errorOf(null)).resolves.toMatchObject({
        status: 401,
        body: { code: 'RESET_TOKEN_INVALID' },
      });
      expect(passwordResetTokenService.consume).not.toHaveBeenCalled();
      expect(usersService.updatePassword).not.toHaveBeenCalled();
    });

    it('answers 401 RESET_TOKEN_INVALID for an expired or used token', async () => {
      passwordResetTokenService.consume.mockResolvedValue(null);

      await expect(errorOf('reset-token')).resolves.toMatchObject({
        status: 401,
        body: { code: 'RESET_TOKEN_INVALID' },
      });
      expect(tokenService.revokeAllForUser).not.toHaveBeenCalled();
      expect(usersService.updatePassword).not.toHaveBeenCalled();
    });

    it('answers 401 RESET_TOKEN_INVALID once the account is no longer active', async () => {
      usersService.updatePassword.mockResolvedValue(null);

      await expect(errorOf('reset-token')).resolves.toMatchObject({
        status: 401,
        body: { code: 'RESET_TOKEN_INVALID' },
      });
      expect(emailService.send).not.toHaveBeenCalled();
      expect(tokenService.issue).not.toHaveBeenCalled();
    });
  });
});
