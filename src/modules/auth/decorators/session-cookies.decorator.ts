import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { sessionCookiesFromRequest } from '../auth-cookies.js';

/**
 * Injects the raw access and refresh token cookies, unverified. For routes
 * that must work whatever state the tokens are in, such as logout.
 */
export const SessionCookies = createParamDecorator(
  (_data: unknown, context: ExecutionContext) =>
    sessionCookiesFromRequest(context.switchToHttp().getRequest<Request>()),
);
