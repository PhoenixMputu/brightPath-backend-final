import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { passwordResetTokenFromCookie } from '../password-reset-cookie.js';

/**
 * Injects the password reset token from its httpOnly cookie, or null when the
 * request has none. Never read from the body or a header.
 */
export const PasswordResetToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | null =>
    passwordResetTokenFromCookie(context.switchToHttp().getRequest<Request>()),
);
