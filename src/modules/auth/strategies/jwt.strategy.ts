import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import type { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AuthUser } from '../../../common/decorators/current-user.decorator.js';
import {
  ACCESS_TOKEN_EXPIRED_CODE,
  SESSION_REVOKED_CODE,
  UNAUTHENTICATED_CODE,
} from '../../../common/guards/jwt-auth.guard.js';
import type { Env } from '../../../config/env.schema.js';
import { ACCESS_TOKEN_COOKIE } from '../auth-cookies.js';
import { TokenService } from '../token.service.js';

/**
 * Reads the access token from the httpOnly `access_token` cookie. The
 * Authorization header is deliberately not accepted: tokens only ever travel
 * in cookies.
 */
export function accessTokenFromCookie(req: Request): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[
    ACCESS_TOKEN_COOKIE
  ];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The 'jwt' strategy behind JwtAuthGuard. passport-jwt checks the signature
 * (access secret, HS256 only) and the expiry; `validate` then checks the
 * claims, so a refresh token can never pass as an access token, and that the
 * token's session is still the user's current one.
 *
 * That costs one Redis read per authenticated request, on purpose: a user is
 * signed in on one device only, and the previous device must be signed out
 * as soon as another one signs in, not when its access token expires.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService<Env, true>,
    private readonly tokenService: TokenService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([accessTokenFromCookie]),
      secretOrKey: config.get('JWT_ACCESS_SECRET', { infer: true }),
      algorithms: ['HS256'],
      ignoreExpiration: false,
    });
  }

  async validate(payload: unknown): Promise<AuthUser> {
    if (!isAccessPayload(payload)) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: UNAUTHENTICATED_CODE,
        message: 'Authentication required',
      });
    }
    // A Redis failure throws here: the guard lets it through as a 500 rather
    // than signing the user out.
    const status = await this.tokenService.sessionStatus(
      payload.sub,
      payload.sid,
    );
    if (status === 'replaced') {
      throw new UnauthorizedException({
        statusCode: 401,
        code: SESSION_REVOKED_CODE,
        message: 'Signed out: this account signed in on another device',
      });
    }
    if (status === 'none') {
      // Send the client to POST /auth/refresh: it adopts a still valid
      // session from before single sessions, and answers
      // REFRESH_TOKEN_INVALID for one that really ended.
      throw new UnauthorizedException({
        statusCode: 401,
        code: ACCESS_TOKEN_EXPIRED_CODE,
        message: 'Access token expired, refresh it',
      });
    }
    return { userId: payload.sub, sessionId: payload.sid };
  }
}

function isAccessPayload(
  payload: unknown,
): payload is { sub: string; sid: string; typ: 'access' } {
  if (typeof payload !== 'object' || payload === null) return false;
  const { sub, sid, typ } = payload as Record<string, unknown>;
  return (
    typ === 'access' &&
    typeof sub === 'string' &&
    sub.length > 0 &&
    typeof sid === 'string' &&
    sid.length > 0
  );
}
