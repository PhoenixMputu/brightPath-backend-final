import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { UserStatus } from '../../generated/prisma/enums.js';
import { errorSummary } from '../../common/utils/error-summary.js';
import {
  EmailRecipientRejectedError,
  EmailService,
} from '../../integrations/resend/email.service.js';
import { UserDto } from '../users/dto/user.dto.js';
import type { SessionCookies } from './auth-cookies.js';
import { UsersService } from '../users/users.service.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResendVerificationCodeDto } from './dto/resend-verification-code.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { VerifyLoginDto } from './dto/verify-login.dto.js';
import { VerifyResetCodeDto } from './dto/verify-reset-code.dto.js';
import {
  type OtpCheck,
  type OtpClient,
  otpClient,
  OtpService,
} from './otp.service.js';
import { PasswordResetTokenService } from './password-reset-token.service.js';
import { PasswordService } from './password.service.js';
import { refreshTokenInvalid } from './refresh-token-invalid.js';
import type { RefreshSession } from './strategies/jwt-refresh.strategy.js';
import { type AuthTokens, TokenService } from './token.service.js';
import {
  loginCodeEmail,
  passwordChangedEmail,
  passwordResetCodeEmail,
  verificationEmail,
} from './verification-email.js';

/** A user signed in by a new session. */
export interface AuthenticatedUser {
  user: UserDto;
  tokens: AuthTokens;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly passwordService: PasswordService,
    private readonly otpService: OtpService,
    private readonly emailService: EmailService,
    private readonly tokenService: TokenService,
    private readonly passwordResetTokenService: PasswordResetTokenService,
  ) {}

  /**
   * Creates the user as INACTIVE, then emails a verification code.
   *
   * If the code cannot be stored or sent, the user is deleted again: otherwise
   * the account would exist without any code and every retry would get a 409.
   */
  async register(dto: RegisterDto): Promise<UserDto> {
    const passwordHash = await this.passwordService.hash(dto.password);
    const user = await this.usersService.create({
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email,
      phone: dto.phone,
      provinceId: dto.provinceId,
      city: dto.city,
      passwordHash,
    });

    try {
      await this.sendCode(user, `registration-otp/${user.id}`);
    } catch (err) {
      await this.rollBack(user.id, err);
      // A refused address will never work: ask for another one instead of a
      // retry.
      throw err instanceof EmailRecipientRejectedError
        ? emailUndeliverable()
        : emailNotSent();
    }
    return user;
  }

  /**
   * Sends a new code, replacing the previous one, at most once per cooldown.
   *
   * Unknown and already verified emails get the same silent success as a real
   * send, so the endpoint does not reveal which accounts exist.
   */
  async resendVerificationCode(dto: ResendVerificationCodeDto): Promise<void> {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user || user.status !== UserStatus.INACTIVE) return;

    // A locked user cannot use a new code anyway: do not email one.
    if (await this.otpService.isLocked('registration', user.id))
      throw verificationLocked();

    if (!(await this.otpService.tryStartCooldown('registration', user.id))) {
      throw resendTooSoon();
    }
    if (!(await this.otpService.tryCountResend('registration', user.id))) {
      throw resendLimitReached();
    }

    try {
      // Each resend is a distinct email: reusing a key with a new code would
      // make Resend answer 409.
      await this.sendCode(user, `resend-otp/${user.id}/${randomUUID()}`);
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId: user.id },
        'Verification code resend failed',
      );
      // The previous code may already be replaced: let the user retry now.
      await this.otpService
        .clearCooldown('registration', user.id)
        .catch(() => undefined);
      throw emailNotSent();
    }
  }

  /**
   * Activates the account when the code matches and signs the user in with a
   * new session. An unknown email gets the same answer as a wrong code.
   */
  async verifyEmail(dto: VerifyEmailDto): Promise<AuthenticatedUser> {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user) throw invalidCode();
    if (user.status === UserStatus.ACTIVE) {
      throw new ConflictException({
        statusCode: 409,
        code: 'EMAIL_ALREADY_VERIFIED',
        message: 'Email is already verified',
      });
    }

    const check = await this.otpService.verify(
      'registration',
      user.id,
      dto.code,
    );
    if (check !== 'valid') throw otpRejected(check);
    return this.activateAndSignIn(user.id);
  }

  /**
   * First sign-in step: checks the password, then emails a sign-in code. No
   * session is opened here; the code is exchanged for one by verifyLogin.
   *
   * An unknown email costs the same hashing work and gets the same 401 as a
   * wrong password, so the endpoint does not reveal which accounts exist.
   * EMAIL_NOT_VERIFIED is only answered after a right password.
   */
  async login(dto: LoginDto): Promise<void> {
    const credentials = await this.usersService.findCredentialsByEmail(
      dto.email,
    );
    const valid = credentials
      ? await this.passwordService.verify(
          credentials.passwordHash,
          dto.password,
        )
      : await this.passwordService.verifyNothing(dto.password);
    if (!credentials || !valid) throw invalidCredentials();
    if (credentials.status !== UserStatus.ACTIVE) throw emailNotVerified();

    const userId = credentials.id;
    // A locked user cannot use a new code anyway: do not email one.
    if (await this.otpService.isLocked('login', userId)) {
      throw verificationLocked();
    }
    if (!(await this.otpService.tryStartCooldown('login', userId))) {
      throw resendTooSoon();
    }
    if (!(await this.otpService.tryCountResend('login', userId))) {
      throw resendLimitReached();
    }

    try {
      const code = await this.otpService.issue('login', userId);
      await this.emailService.send({
        to: credentials.email,
        ...loginCodeEmail(credentials.firstName, code),
        // Each sign-in is a distinct email: Resend answers 409 when a key is
        // reused with another body.
        idempotencyKey: `login-otp/${userId}/${randomUUID()}`,
      });
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId },
        'Sign-in code not sent',
      );
      // Let the user retry at once.
      await this.otpService
        .clearCooldown('login', userId)
        .catch(() => undefined);
      throw loginCodeNotSent();
    }
    this.logger.log({ userId }, 'Sign-in code sent');
  }

  /**
   * Second sign-in step: exchanges the emailed code for a new session. An
   * unknown or inactive account gets the same answer as a wrong code.
   */
  async verifyLogin(dto: VerifyLoginDto): Promise<AuthenticatedUser> {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user || user.status !== UserStatus.ACTIVE) throw invalidCode();

    const check = await this.otpService.verify('login', user.id, dto.code);
    if (check !== 'valid') throw otpRejected(check);

    let tokens: AuthTokens;
    try {
      tokens = await this.tokenService.issue(user.id);
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId: user.id },
        'Session could not be opened',
      );
      // The code is already consumed: tell the client to ask for a new one.
      throw sessionNotOpened();
    }
    this.logger.log(
      { userId: user.id, sessionId: tokens.sessionId },
      'User signed in',
    );
    return { user, tokens };
  }

  /**
   * Password reset, step 1: emails a reset code to an active account.
   *
   * Unknown and inactive emails get the same silent success, and so do the
   * cooldown and the hourly limit: a 429 would reveal that the account exists.
   * For the same reason everything after the lookup runs once the response is
   * sent: hashing the code, the Redis round trips and the email call would
   * make an existing account answer measurably slower than an unknown one.
   *
   * The limits are counted per client IP as well as per user, so someone
   * else's requests or wrong codes cannot stop the user from resetting.
   */
  async forgotPassword(
    dto: ForgotPasswordDto,
    clientIp: string,
  ): Promise<void> {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user || user.status !== UserStatus.ACTIVE) return;
    const client = otpClient(clientIp);
    this.runInBackground(
      () => this.sendPasswordResetCode(user, client),
      { userId: user.id },
      'Password reset code not sent',
    );
  }

  /**
   * Password reset, step 2: exchanges the emailed code for a single-use reset
   * token, to be sent with the new password.
   *
   * Every failure gets the same 400 RESET_CODE_INVALID, and an unknown or
   * inactive account costs the same hashing work: telling a missing code
   * (OTP_EXPIRED) or a lock (429) apart from a wrong one would reveal which
   * accounts exist, which forgotPassword hides. Attempts are still counted,
   * per client IP and per user (see forgotPassword).
   */
  async verifyPasswordResetCode(
    dto: VerifyResetCodeDto,
    clientIp: string,
  ): Promise<string> {
    const user = await this.usersService.findByEmail(dto.email);
    if (!user || user.status !== UserStatus.ACTIVE) {
      await this.passwordService.verifyNothing(dto.code);
      throw resetCodeInvalid();
    }

    const check = await this.otpService.verify(
      'password-reset',
      user.id,
      dto.code,
      otpClient(clientIp),
    );
    if (check !== 'valid') {
      this.logger.debug({ userId: user.id, check }, 'Reset code refused');
      throw resetCodeInvalid();
    }

    try {
      return await this.passwordResetTokenService.issue(user.id);
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId: user.id },
        'Password reset token not issued',
      );
      // The code is already consumed: tell the client to ask for a new one.
      throw passwordResetNotStarted();
    }
  }

  /**
   * Password reset, step 3: sets the new password, signs the user out
   * everywhere, then signs them in here with a new session.
   *
   * Signing in needs no other check: the reset code proved control of the
   * inbox, the same factor the sign-in code checks, and the user has just
   * chosen the password. If a second factor other than email is ever added,
   * this must stop opening a session, or a reset would skip that factor.
   *
   * The sessions are revoked before the password changes: if a step fails,
   * the worst case is a user signed out with their old password, never a
   * new password with an attacker's session still open. The new session is
   * opened last, once the password is changed and the old sign-in code
   * revoked, so no session can outlive the old password.
   */
  async resetPassword(
    resetToken: string | null,
    newPassword: string,
  ): Promise<AuthenticatedUser> {
    const userId = resetToken
      ? await this.passwordResetTokenService.consume(resetToken)
      : null;
    if (!userId) throw resetTokenInvalid();

    const passwordHash = await this.passwordService.hash(newPassword);
    const revoked = await this.tokenService.revokeAllForUser(userId);
    const user = await this.usersService.updatePassword(userId, passwordHash);
    // Deleted or deactivated since the code was verified.
    if (!user) throw resetTokenInvalid();

    // A sign-in code asked for with the old password must not outlive it.
    await this.otpService.revoke('login', userId).catch(() => undefined);
    this.logger.log({ userId, revokedSessions: revoked }, 'Password reset');

    // Sent even if the session cannot be opened next: the password did change.
    this.runInBackground(
      () =>
        this.emailService
          .send({
            to: user.email,
            ...passwordChangedEmail(user.firstName),
            idempotencyKey: `password-changed/${userId}/${randomUUID()}`,
          })
          .then(() => undefined),
      { userId },
      'Password change email not sent',
    );

    let tokens: AuthTokens;
    try {
      tokens = await this.tokenService.issue(userId);
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId },
        'Session could not be opened after password reset',
      );
      // The password is changed: the user signs in with it.
      throw sessionNotOpenedAfterReset();
    }
    this.logger.log(
      { userId, sessionId: tokens.sessionId },
      'User signed in after password reset',
    );
    return { user, tokens };
  }

  /**
   * Ends the session the cookies belong to. Idempotent: without a token, or
   * with one of an already ended session, there is nothing to end and it
   * still succeeds, so the client can always clear its state.
   *
   * Only the token's own session ends: a newer session of the same user, on
   * another device, is left alone.
   */
  async logout(cookies: SessionCookies): Promise<void> {
    const session = await this.tokenService.sessionOf(cookies);
    if (!session) return;
    await this.tokenService.revoke(session.userId, session.sessionId);
    this.logger.log(session, 'Signed out');
  }

  /**
   * Swaps a verified refresh token for a new pair in the same session.
   *
   * Refused with 401 REFRESH_TOKEN_INVALID when the account is no longer
   * active (the session is revoked), when the session is gone, or when the
   * token was already rotated: that reuse means it was stolen or replayed,
   * so the whole session is revoked and must sign in again.
   */
  async refresh(session: RefreshSession): Promise<AuthTokens> {
    const { userId, sessionId, refreshToken } = session;

    if (!(await this.usersService.isActive(userId))) {
      await this.tokenService.revoke(userId, sessionId);
      this.logger.warn(
        { userId, sessionId },
        'Refresh refused, account not active',
      );
      throw refreshTokenInvalid();
    }

    const result = await this.tokenService.rotate(
      userId,
      sessionId,
      refreshToken,
    );
    switch (result.status) {
      case 'rotated':
        this.logger.log({ userId, sessionId }, 'Session refreshed');
        return result.tokens;
      case 'reused':
        this.logger.warn(
          { userId, sessionId },
          'Refresh token reuse detected, session revoked',
        );
        throw refreshTokenInvalid();
      case 'unknown':
        // Normal after a logout, an expiry or a reuse revocation.
        this.logger.debug(
          { userId, sessionId },
          'Refresh refused, session unknown',
        );
        throw refreshTokenInvalid();
    }
  }

  /**
   * Opens the session before activating: if Redis fails, the account stays
   * INACTIVE and the user can ask for a new code, instead of being active
   * with no session and no way to sign in yet. If the activation fails, the
   * session is revoked so no valid refresh token outlives it.
   */
  private async activateAndSignIn(userId: string): Promise<AuthenticatedUser> {
    let tokens: AuthTokens;
    try {
      tokens = await this.tokenService.issue(userId);
    } catch (err) {
      this.logger.warn(
        { err: errorSummary(err), userId },
        'Session could not be opened',
      );
      // The code is already consumed: tell the client to ask for a new one.
      throw sessionNotOpened();
    }

    try {
      const user = await this.usersService.activate(userId);
      this.logger.log(
        { userId, sessionId: tokens.sessionId },
        'Session opened after email verification',
      );
      return { user, tokens };
    } catch (err) {
      await this.tokenService
        .revoke(userId, tokens.sessionId)
        .catch((revokeErr) => {
          this.logger.error(
            {
              err: errorSummary(revokeErr),
              userId,
              sessionId: tokens.sessionId,
            },
            'Session revoke failed, orphan session left until it expires',
          );
        });
      throw err;
    }
  }

  private async sendCode(user: UserDto, idempotencyKey: string): Promise<void> {
    const code = await this.otpService.issue('registration', user.id);
    await this.emailService.send({
      to: user.email,
      ...verificationEmail(user.firstName, code),
      idempotencyKey,
    });
    this.logger.log({ userId: user.id }, 'Verification code sent');
  }

  /**
   * Sends a reset code unless the user is locked, in the cooldown or over the
   * hourly limit; those are skipped silently (see forgotPassword).
   */
  private async sendPasswordResetCode(
    user: UserDto,
    client: OtpClient,
  ): Promise<void> {
    const userId = user.id;
    if (
      (await this.otpService.isLocked('password-reset', userId, client)) ||
      !(await this.otpService.tryStartCooldown('password-reset', userId)) ||
      !(await this.otpService.tryCountResend('password-reset', userId, client))
    ) {
      this.logger.debug({ userId }, 'Password reset code skipped by limits');
      return;
    }

    try {
      const code = await this.otpService.issue('password-reset', userId);
      await this.emailService.send({
        to: user.email,
        ...passwordResetCodeEmail(user.firstName, code),
        // Each request is a distinct email: Resend answers 409 when a key is
        // reused with another body.
        idempotencyKey: `password-reset-otp/${userId}/${randomUUID()}`,
      });
    } catch (err) {
      // Let the user ask again at once.
      await this.otpService
        .clearCooldown('password-reset', userId)
        .catch(() => undefined);
      throw err;
    }
    this.logger.log({ userId }, 'Password reset code sent');
  }

  /**
   * Runs work after the response is sent. Failures are logged and never
   * reach the client, which has already been answered. No queue (BullMQ) on
   * purpose: one email call does not need one; the cost is that the work is
   * lost if the process stops before it ends.
   */
  private runInBackground(
    task: () => Promise<void>,
    context: Record<string, unknown>,
    failureMessage: string,
  ): void {
    void task().catch((err: unknown) => {
      this.logger.warn({ err: errorSummary(err), ...context }, failureMessage);
    });
  }

  private async rollBack(userId: string, cause: unknown): Promise<void> {
    this.logger.warn(
      { err: errorSummary(cause), userId },
      'Registration rolled back',
    );
    await this.otpService.revoke('registration', userId).catch(() => undefined);
    await this.usersService.delete(userId).catch((err: unknown) => {
      this.logger.error(
        { err: errorSummary(err), userId },
        'Registration rollback failed, inactive user left without a code',
      );
    });
  }
}

function invalidCode(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'OTP_INVALID',
    message: 'Verification code is invalid',
  });
}

/** The error for every OTP check other than 'valid'. */
function otpRejected(check: Exclude<OtpCheck, 'valid'>): HttpException {
  switch (check) {
    case 'invalid':
      return invalidCode();
    case 'expired':
      return new BadRequestException({
        statusCode: 400,
        code: 'OTP_EXPIRED',
        message: 'Verification code has expired, request a new one',
      });
    case 'too_many_attempts':
      return tooManyRequests(
        'OTP_TOO_MANY_ATTEMPTS',
        'Too many attempts, request a new code',
      );
    case 'locked':
      return verificationLocked();
  }
}

function tooManyRequests(code: string, message: string): HttpException {
  return new HttpException(
    { statusCode: 429, code, message },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

function resendTooSoon(): HttpException {
  return tooManyRequests(
    'OTP_RESEND_TOO_SOON',
    'A code was sent recently, please wait before asking again',
  );
}

function resendLimitReached(): HttpException {
  return tooManyRequests(
    'OTP_RESEND_LIMIT_REACHED',
    'Too many codes requested, please try again later',
  );
}

function invalidCredentials(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    code: 'INVALID_CREDENTIALS',
    message: 'Email or password is incorrect',
  });
}

function emailNotVerified(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    code: 'EMAIL_NOT_VERIFIED',
    message: 'Verify your email before signing in',
  });
}

function loginCodeNotSent(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'LOGIN_CODE_NOT_SENT',
    message: 'Sign-in code could not be sent, please try again',
  });
}

function verificationLocked(): HttpException {
  return tooManyRequests(
    'OTP_VERIFICATION_LOCKED',
    'Too many failed attempts, please try again later',
  );
}

function sessionNotOpened(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'SESSION_NOT_OPENED',
    message: 'Could not sign you in, please request a new verification code',
  });
}

function sessionNotOpenedAfterReset(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'PASSWORD_RESET_SESSION_NOT_OPENED',
    message:
      'Your password was changed, but we could not sign you in. Sign in with your new password',
  });
}

function passwordResetNotStarted(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'PASSWORD_RESET_NOT_STARTED',
    message: 'Could not continue the password reset, please request a new code',
  });
}

function resetCodeInvalid(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'RESET_CODE_INVALID',
    message: 'Reset code is invalid or expired, request a new one',
  });
}

function resetTokenInvalid(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    code: 'RESET_TOKEN_INVALID',
    message: 'Password reset has expired or was already used, start again',
  });
}

function emailUndeliverable(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'EMAIL_UNDELIVERABLE',
    message: 'This email address cannot receive emails, use another one',
  });
}

function emailNotSent(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'VERIFICATION_EMAIL_NOT_SENT',
    message: 'Verification email could not be sent, please try again',
  });
}
