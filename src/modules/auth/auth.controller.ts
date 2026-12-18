import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator.js';
import { SENSITIVE_THROTTLE } from '../../common/throttle.js';
import {
  DEFAULT_ACCESS_TTL_SECONDS,
  DEFAULT_REFRESH_TTL_SECONDS,
} from '../../config/env.schema.js';
import {
  ACCESS_TOKEN_COOKIE,
  AuthCookiesResult,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_PATH,
  type SessionCookies as SessionCookiesValue,
} from './auth-cookies.js';
import { AuthCookiesInterceptor } from './auth-cookies.interceptor.js';
import { AuthService } from './auth.service.js';
import { ClearAuthCookiesInterceptor } from './clear-auth-cookies.interceptor.js';
import { CurrentRefreshSession } from './decorators/current-refresh-session.decorator.js';
import { PasswordResetToken } from './decorators/password-reset-token.decorator.js';
import { SessionCookies } from './decorators/session-cookies.decorator.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { LoginResponseDto } from './dto/login-response.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { MessageResponseDto } from './dto/message-response.dto.js';
import { RegisterResponseDto } from './dto/register-response.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResendVerificationCodeDto } from './dto/resend-verification-code.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { VerifyEmailResponseDto } from './dto/verify-email-response.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { VerifyLoginDto } from './dto/verify-login.dto.js';
import { VerifyResetCodeDto } from './dto/verify-reset-code.dto.js';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard.js';
import {
  PASSWORD_RESET_COOKIE,
  PASSWORD_RESET_COOKIE_PATH,
  PasswordResetCookieResult,
} from './password-reset-cookie.js';
import { PasswordResetCookieInterceptor } from './password-reset-cookie.interceptor.js';
import { PASSWORD_RESET_TOKEN_TTL_SECONDS } from './password-reset-token.service.js';
import type { RefreshSession } from './strategies/jwt-refresh.strategy.js';

export const REGISTER_SUCCESS_MESSAGE =
  'User registered successfully. A verification code has been sent by email.';

export const VERIFY_EMAIL_SUCCESS_MESSAGE = 'Email verified successfully.';

export const LOGIN_CODE_SENT_MESSAGE = 'A sign-in code has been sent by email.';

export const LOGIN_SUCCESS_MESSAGE = 'Signed in successfully.';

export const REFRESH_SUCCESS_MESSAGE = 'Session refreshed successfully.';

export const LOGOUT_SUCCESS_MESSAGE = 'Signed out successfully.';

export const FORGOT_PASSWORD_MESSAGE =
  'If this email belongs to an active account, a reset code has been sent.';

export const RESET_CODE_VERIFIED_MESSAGE =
  'Code verified. You can now choose a new password.';

export const PASSWORD_RESET_MESSAGE =
  'Password reset successfully. You are now signed in.';

export const RESEND_CODE_MESSAGE =
  'If this email belongs to an unverified account, a new code has been sent.';

/** Response headers of every route that sets the auth cookies. */
const AUTH_COOKIE_HEADERS = {
  'Set-Cookie': {
    description: `\`${ACCESS_TOKEN_COOKIE}\` (path /, ${DEFAULT_ACCESS_TTL_SECONDS} s by default) and \`${REFRESH_TOKEN_COOKIE}\` (path ${REFRESH_TOKEN_COOKIE_PATH}, ${DEFAULT_REFRESH_TTL_SECONDS} s by default). Both HttpOnly, Secure, SameSite=Strict.`,
    schema: { type: 'string' },
  },
  'Cache-Control': {
    description: 'Always `no-store`: the response carries credentials.',
    schema: { type: 'string', example: 'no-store' },
  },
};

/** Response headers of the route that sets the password reset cookie. */
const RESET_COOKIE_HEADERS = {
  'Set-Cookie': {
    description: `\`${PASSWORD_RESET_COOKIE}\` (path ${PASSWORD_RESET_COOKIE_PATH}, ${PASSWORD_RESET_TOKEN_TTL_SECONDS} s, single-use). HttpOnly, Secure, SameSite=Strict.`,
    schema: { type: 'string' },
  },
  'Cache-Control': {
    description: 'Always `no-store`: the response carries credentials.',
    schema: { type: 'string', example: 'no-store' },
  },
};

@ApiTags('auth')
@Throttle({ default: SENSITIVE_THROTTLE })
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('register')
  @ApiOperation({
    summary: 'Register a new user',
    description:
      'Creates the user as INACTIVE and emails a 6-digit verification code, valid for 10 minutes.',
  })
  @ApiCreatedResponse({ type: RegisterResponseDto })
  @ApiBadRequestResponse({
    description:
      'Invalid request body (`code` VALIDATION_FAILED), the province does not exist (`code` PROVINCE_NOT_FOUND), or the email provider refuses the address, e.g. a reserved domain such as example.com (`code` EMAIL_UNDELIVERABLE). The user is not created.',
  })
  @ApiConflictResponse({
    description:
      'Email or phone already in use. `code` is EMAIL_ALREADY_IN_USE, PHONE_ALREADY_IN_USE or USER_ALREADY_EXISTS.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The verification email could not be sent; the user is not created. `code` is VERIFICATION_EMAIL_NOT_SENT.',
  })
  async register(@Body() dto: RegisterDto): Promise<RegisterResponseDto> {
    const user = await this.authService.register(dto);
    return { message: REGISTER_SUCCESS_MESSAGE, data: user };
  }

  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(AuthCookiesInterceptor)
  @ApiOperation({
    summary: 'Verify the email with the code sent at registration',
    description:
      'Activates the account and signs the user in: the tokens are set as httpOnly cookies, never returned in the body. A user has one session at a time: opening one signs out any other device. A code allows 5 attempts and is single-use. A user gets at most 15 attempts per 24 hours across all codes.',
  })
  @ApiOkResponse({
    type: VerifyEmailResponseDto,
    headers: AUTH_COOKIE_HEADERS,
  })
  @ApiServiceUnavailableResponse({
    description:
      'The code was right but the session could not be opened; the account stays inactive and a new code must be requested. `code` is SESSION_NOT_OPENED.',
  })
  @ApiBadRequestResponse({
    description:
      'Invalid body, or `code` is OTP_INVALID (wrong code or unknown email) or OTP_EXPIRED.',
  })
  @ApiConflictResponse({
    description: 'Already verified. `code` is EMAIL_ALREADY_VERIFIED.',
  })
  @ApiTooManyRequestsResponse({
    description:
      'Too many wrong codes; the code is revoked. `code` is OTP_TOO_MANY_ATTEMPTS (5 attempts on this code, request a new one) or OTP_VERIFICATION_LOCKED (15 attempts in 24 hours, wait).',
  })
  async verifyEmail(
    @Body() dto: VerifyEmailDto,
  ): Promise<AuthCookiesResult<VerifyEmailResponseDto>> {
    const { user, tokens } = await this.authService.verifyEmail(dto);
    return new AuthCookiesResult(
      { message: VERIFY_EMAIL_SUCCESS_MESSAGE, data: user },
      tokens,
    );
  }

  @Public()
  @Post('resend-verification-code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send a new verification code',
    description:
      'Replaces the current code and resets its 5 attempts (not the daily limit of 15). At most one code per minute and 5 per hour. Answers the same way for unknown or already verified emails.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid request body.' })
  @ApiTooManyRequestsResponse({
    description:
      '`code` is OTP_RESEND_TOO_SOON (a code was sent less than a minute ago), OTP_RESEND_LIMIT_REACHED (5 codes in the last hour) or OTP_VERIFICATION_LOCKED (15 failed attempts in 24 hours).',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The email could not be sent; retry at once. `code` is VERIFICATION_EMAIL_NOT_SENT.',
  })
  async resendVerificationCode(
    @Body() dto: ResendVerificationCodeDto,
  ): Promise<MessageResponseDto> {
    await this.authService.resendVerificationCode(dto);
    return { message: RESEND_CODE_MESSAGE };
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in, step 1: check the password and email a code',
    description:
      'Checks the email and password, then emails a 6-digit sign-in code, valid for 10 minutes. No session is opened yet: send the code to POST /auth/verify-login. At most one code per minute and 5 per hour.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'Invalid request body. `code` is VALIDATION_FAILED.',
  })
  @ApiUnauthorizedResponse({
    description:
      'Unknown email or wrong password; the answer does not say which. `code` is INVALID_CREDENTIALS.',
  })
  @ApiForbiddenResponse({
    description:
      'Right password, but the email is not verified yet: finish the registration first. `code` is EMAIL_NOT_VERIFIED.',
  })
  @ApiTooManyRequestsResponse({
    description:
      '`code` is OTP_RESEND_TOO_SOON (a code was sent less than a minute ago), OTP_RESEND_LIMIT_REACHED (5 codes in the last hour), OTP_VERIFICATION_LOCKED (15 wrong codes in 24 hours) or TOO_MANY_REQUESTS.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The email could not be sent; retry at once. `code` is LOGIN_CODE_NOT_SENT.',
  })
  async login(@Body() dto: LoginDto): Promise<MessageResponseDto> {
    await this.authService.login(dto);
    return { message: LOGIN_CODE_SENT_MESSAGE };
  }

  @Public()
  @Post('verify-login')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(AuthCookiesInterceptor)
  @ApiOperation({
    summary: 'Sign in, step 2: exchange the emailed code for a session',
    description:
      'Opens a new session: the tokens are set as httpOnly cookies, never returned in the body. A user has one session at a time: the session of any other device ends at once (its requests answer 401 SESSION_REVOKED). A code allows 5 attempts and is single-use. A user gets at most 15 attempts per 24 hours across all sign-in codes.',
  })
  @ApiOkResponse({ type: LoginResponseDto, headers: AUTH_COOKIE_HEADERS })
  @ApiBadRequestResponse({
    description:
      'Invalid body, or `code` is OTP_INVALID (wrong code, unknown or unverified email) or OTP_EXPIRED.',
  })
  @ApiTooManyRequestsResponse({
    description:
      'Too many wrong codes; the code is revoked. `code` is OTP_TOO_MANY_ATTEMPTS (5 attempts on this code, sign in again) or OTP_VERIFICATION_LOCKED (15 attempts in 24 hours, wait).',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The code was right but the session could not be opened; sign in again for a new code. `code` is SESSION_NOT_OPENED.',
  })
  async verifyLogin(
    @Body() dto: VerifyLoginDto,
  ): Promise<AuthCookiesResult<LoginResponseDto>> {
    const { user, tokens } = await this.authService.verifyLogin(dto);
    return new AuthCookiesResult(
      { message: LOGIN_SUCCESS_MESSAGE, data: user },
      tokens,
    );
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Password reset, step 1: email a reset code',
    description:
      'Emails a 6-digit reset code, valid for 10 minutes, to an active account. Always answers the same way, whether or not the account exists, so the email is sent in the background. At most one code per minute; 5 per hour from one IP address and 20 per hour in all. Requests over those limits are ignored silently.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({
    description: 'Invalid request body. `code` is VALIDATION_FAILED.',
  })
  @ApiTooManyRequestsResponse({
    description: 'Rate limit exceeded. `code` is TOO_MANY_REQUESTS.',
  })
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
    @Ip() ip: string,
  ): Promise<MessageResponseDto> {
    await this.authService.forgotPassword(dto, ip);
    return { message: FORGOT_PASSWORD_MESSAGE };
  }

  @Public()
  @Post('verify-reset-code')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(PasswordResetCookieInterceptor)
  @ApiOperation({
    summary: 'Password reset, step 2: verify the emailed code',
    description: `Consumes the code and sets the \`${PASSWORD_RESET_COOKIE}\` httpOnly cookie, valid for 10 minutes, for POST /auth/reset-password. The token is never in the body. A code allows 5 attempts and is single-use. Across all reset codes, a user gets at most 15 attempts per 24 hours from one IP address, and 100 in all.`,
  })
  @ApiOkResponse({ type: MessageResponseDto, headers: RESET_COOKIE_HEADERS })
  @ApiBadRequestResponse({
    description:
      'Invalid body (`code` VALIDATION_FAILED), or `code` is RESET_CODE_INVALID: the code is wrong, expired, used up, the email is unknown, or the user is locked. One code on purpose, so the answer does not reveal which accounts exist.',
  })
  @ApiTooManyRequestsResponse({
    description: 'Rate limit exceeded. `code` is TOO_MANY_REQUESTS.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The code was right but the reset could not continue; request a new code. `code` is PASSWORD_RESET_NOT_STARTED.',
  })
  async verifyResetCode(
    @Body() dto: VerifyResetCodeDto,
    @Ip() ip: string,
  ): Promise<PasswordResetCookieResult<MessageResponseDto>> {
    const token = await this.authService.verifyPasswordResetCode(dto, ip);
    return new PasswordResetCookieResult(
      { message: RESET_CODE_VERIFIED_MESSAGE },
      token,
    );
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  // Listed first, so it runs last: it clears the reset cookie once the
  // auth cookies are set.
  @UseInterceptors(PasswordResetCookieInterceptor, AuthCookiesInterceptor)
  @ApiOperation({
    summary: 'Password reset, step 3: choose the new password',
    description: `Reads the \`${PASSWORD_RESET_COOKIE}\` cookie set by POST /auth/verify-reset-code, sets the new password, signs the user out on every device, clears the reset cookie and signs the user in here: a new session is opened and its tokens are set as httpOnly cookies, never returned in the body.`,
  })
  @ApiOkResponse({ type: LoginResponseDto, headers: AUTH_COOKIE_HEADERS })
  @ApiBadRequestResponse({
    description:
      'The new password is too weak or the body is invalid; the reset token is kept, so retry with another password. `code` is VALIDATION_FAILED.',
  })
  @ApiUnauthorizedResponse({
    description:
      'Missing, expired or already used reset token: start again from POST /auth/forgot-password. `code` is RESET_TOKEN_INVALID.',
  })
  @ApiTooManyRequestsResponse({
    description: 'Rate limit exceeded. `code` is TOO_MANY_REQUESTS.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The password was changed but the session could not be opened; sign in with the new password. `code` is PASSWORD_RESET_SESSION_NOT_OPENED.',
  })
  async resetPassword(
    @PasswordResetToken() resetToken: string | null,
    @Body() dto: ResetPasswordDto,
  ): Promise<AuthCookiesResult<LoginResponseDto>> {
    const { user, tokens } = await this.authService.resetPassword(
      resetToken,
      dto.newPassword,
    );
    return new AuthCookiesResult(
      { message: PASSWORD_RESET_MESSAGE, data: user },
      tokens,
    );
  }

  // Public for the global access-token guard (the access token is usually
  // expired here); JwtRefreshGuard checks the refresh cookie instead.
  @Public()
  @UseGuards(JwtRefreshGuard)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(AuthCookiesInterceptor)
  @ApiOperation({
    summary: 'Refresh the session',
    description: `Reads the \`${REFRESH_TOKEN_COOKIE}\` cookie and sets a new pair of cookies in the same session. The refresh token is single-use: presenting an already used one revokes the whole session. Call it when a request answers 401 ACCESS_TOKEN_EXPIRED, and never twice in parallel.`,
  })
  @ApiOkResponse({ type: MessageResponseDto, headers: AUTH_COOKIE_HEADERS })
  @ApiUnauthorizedResponse({
    description:
      'Missing, expired, invalid, revoked or reused refresh token, the account signed in on another device, or the account is no longer active: sign in again. `code` is REFRESH_TOKEN_INVALID.',
  })
  @ApiTooManyRequestsResponse({
    description: 'Rate limit exceeded. `code` is TOO_MANY_REQUESTS.',
  })
  async refresh(
    @CurrentRefreshSession() session: RefreshSession,
  ): Promise<AuthCookiesResult<MessageResponseDto>> {
    const tokens = await this.authService.refresh(session);
    return new AuthCookiesResult({ message: REFRESH_SUCCESS_MESSAGE }, tokens);
  }

  // Public: signing out must work whatever state the tokens are in (expired,
  // already revoked, or missing). Only the session of a token with a valid
  // signature is ended.
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(ClearAuthCookiesInterceptor)
  @ApiOperation({
    summary: 'Sign out',
    description: `Ends the session of the \`${REFRESH_TOKEN_COOKIE}\` cookie, or else of the \`${ACCESS_TOKEN_COOKIE}\` cookie, even if expired, and clears both cookies. Both tokens stop working at once. Always succeeds, even when the session already ended or there is no cookie, so the client can always clear its state. Other sessions are not affected.`,
  })
  @ApiOkResponse({
    type: MessageResponseDto,
    headers: {
      'Set-Cookie': {
        description: `Clears \`${ACCESS_TOKEN_COOKIE}\` (path /) and \`${REFRESH_TOKEN_COOKIE}\` (path ${REFRESH_TOKEN_COOKIE_PATH}).`,
        schema: { type: 'string' },
      },
      'Cache-Control': {
        description: 'Always `no-store`.',
        schema: { type: 'string', example: 'no-store' },
      },
    },
  })
  @ApiTooManyRequestsResponse({
    description: 'Rate limit exceeded. `code` is TOO_MANY_REQUESTS.',
  })
  async logout(
    @SessionCookies() cookies: SessionCookiesValue,
  ): Promise<MessageResponseDto> {
    await this.authService.logout(cookies);
    return { message: LOGOUT_SUCCESS_MESSAGE };
  }
}
