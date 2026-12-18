import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Redis } from 'ioredis';
import { createHash, randomUUID } from 'node:crypto';
import { errorSummary } from '../../common/utils/error-summary.js';
import type { Env } from '../../config/env.schema.js';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { redisKey } from '../../redis/redis-keys.js';

/** Claims of both tokens. `typ` stops one kind from being used as the other. */
export interface TokenPayload {
  sub: string;
  sid: string;
  typ: 'access' | 'refresh';
}

/** A signed pair, plus what the cookies need to expire with the tokens. */
export interface AuthTokens {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
}

/**
 * Outcome of a rotation:
 * - `rotated`: the presented token was the current one; here is the new pair.
 * - `unknown`: no such session (expired, revoked or never existed).
 * - `reused`: the session exists but the token is an older one. It was
 *   already rotated, so it has been stolen or replayed: the session is
 *   revoked.
 */
export type RotationResult =
  | { status: 'rotated'; tokens: AuthTokens }
  | { status: 'unknown' }
  | { status: 'reused' };

export type SessionStatus = 'current' | 'replaced' | 'none';

/** A session, as named by the claims of one of its tokens. */
export interface SessionRef {
  userId: string;
  sessionId: string;
}

/** What Redis keeps per session: never the refresh token itself. */
interface StoredSession {
  userId: string;
  refreshTokenHash: string;
}

export function sessionKey(sessionId: string): string {
  return redisKey('auth', 'session', sessionId);
}

/**
 * The id of the user's one current session: a user is signed in on a single
 * device. Opening a session replaces it, which ends the previous one. It
 * lives as long as the session's refresh token.
 */
export function currentSessionKey(userId: string): string {
  return redisKey('auth', 'current-session', userId);
}

/**
 * SHA-256 rather than argon2: the refresh token is a signed JWT with a random
 * id, so it has far too much entropy to brute-force; a slow hash only fits
 * low-entropy secrets such as passwords and OTPs.
 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The one place a session is serialized. */
function serializeSession(userId: string, refreshToken: string): string {
  const session: StoredSession = {
    userId,
    refreshTokenHash: hashRefreshToken(refreshToken),
  };
  return JSON.stringify(session);
}

/**
 * Compare-and-set of a session, atomic in Redis so two concurrent refreshes
 * with the same token cannot both succeed. Only `userId` and
 * `refreshTokenHash` are compared, so adding a field to the session later
 * does not invalidate the sessions already stored.
 *
 * KEYS[1] session key; KEYS[2] the user's current-session key; ARGV[1] user
 * id; ARGV[2] hash of the presented token; ARGV[3] new session value; ARGV[4]
 * TTL in seconds; ARGV[5] session id.
 * Returns 1 rotated, 0 unknown (expired, revoked, or replaced by a sign-in on
 * another device: the session is deleted), -1 reused or unreadable (session
 * deleted).
 *
 * Whenever this session ends here, it is also cleared as the current one, so
 * its access tokens stop working at once too. A session with no current one
 * at all (opened before single sessions existed) is adopted as the current
 * one when its refresh token checks out.
 *
 * Any mismatch counts as reuse, including a client retrying after a lost
 * response or two tabs refreshing at once: the frontend must run a single
 * refresh at a time.
 */
export const ROTATE_SESSION_SCRIPT = `
local active = redis.call('GET', KEYS[2])
if active and active ~= ARGV[5] then
  redis.call('DEL', KEYS[1])
  return 0
end
local current = redis.call('GET', KEYS[1])
if not current then
  if active then redis.call('DEL', KEYS[2]) end
  return 0
end
local ok, session = pcall(cjson.decode, current)
if not ok or type(session) ~= 'table'
  or session.userId ~= ARGV[1]
  or session.refreshTokenHash ~= ARGV[2] then
  redis.call('DEL', KEYS[1])
  if active then redis.call('DEL', KEYS[2]) end
  return -1
end
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('SET', KEYS[2], ARGV[5], 'EX', ARGV[4])
return 1
`;

/**
 * Ends a session, and clears it as the user's current one only if it still
 * is: a newer session opened meanwhile must not be ended with it.
 *
 * KEYS[1] session key; KEYS[2] the user's current-session key; ARGV[1]
 * session id.
 */
export const REVOKE_SESSION_SCRIPT = `
redis.call('DEL', KEYS[1])
if redis.call('GET', KEYS[2]) == ARGV[1] then
  redis.call('DEL', KEYS[2])
end
return 1
`;

/**
 * Issues and rotates the access and refresh JWTs of a session. The session
 * lives in Redis for as long as its refresh token, so it can be revoked
 * server-side (logout, rotation, reuse) before the token expires.
 *
 * A user has one session at a time: opening one ends the previous one, on
 * whatever device it was. Access tokens are checked against the current
 * session on every request (see JwtStrategy), so the old device is signed
 * out at once.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Opens a new session and makes it the user's only one. The previous
   * session stops working at once: it is no longer the current one, and its
   * data is deleted. When two sign-ins race, the last one wins.
   */
  async issue(userId: string): Promise<AuthTokens> {
    const tokens = await this.signPair(userId, randomUUID());
    await this.redis.set(
      sessionKey(tokens.sessionId),
      serializeSession(userId, tokens.refreshToken),
      'EX',
      tokens.refreshTtlSeconds,
    );
    // SET ... GET swaps the current session and returns the previous one in
    // a single atomic step.
    const previous = await this.redis.set(
      currentSessionKey(userId),
      tokens.sessionId,
      'EX',
      tokens.refreshTtlSeconds,
      'GET',
    );
    if (previous && previous !== tokens.sessionId) {
      // Already unusable (no longer current): this only frees the memory, so
      // a failure must not fail the sign-in. The key expires on its own.
      await this.redis.del(sessionKey(previous)).catch((err: unknown) => {
        this.logger.warn(
          { err: errorSummary(err), userId, sessionId: previous },
          'Previous session not deleted, left to expire',
        );
      });
    }
    return tokens;
  }

  /**
   * Swaps the presented refresh token for a new pair in the same session.
   * The previous refresh token stops working at once, and the session gets
   * a full refresh lifetime again (sliding session).
   *
   * The token must already be verified (signature, expiry, `typ`) by the
   * refresh strategy; this checks it is still the session's current one,
   * and that the session is still the user's current one.
   */
  async rotate(
    userId: string,
    sessionId: string,
    presentedRefreshToken: string,
  ): Promise<RotationResult> {
    const tokens = await this.signPair(userId, sessionId);
    const outcome = await this.redis.eval(
      ROTATE_SESSION_SCRIPT,
      2,
      sessionKey(sessionId),
      currentSessionKey(userId),
      userId,
      hashRefreshToken(presentedRefreshToken),
      serializeSession(userId, tokens.refreshToken),
      tokens.refreshTtlSeconds,
      sessionId,
    );
    if (outcome === 1) return { status: 'rotated', tokens };
    if (outcome === -1) return { status: 'reused' };
    return { status: 'unknown' };
  }

  /**
   * Whether `sessionId` is the user's current session:
   * - `current`: it is;
   * - `replaced`: another session is, i.e. the user signed in elsewhere;
   * - `none`: the user has no current session (signed out, reset, or a
   *   session from before single sessions: a refresh adopts it if valid).
   */
  async sessionStatus(
    userId: string,
    sessionId: string,
  ): Promise<SessionStatus> {
    const current = await this.redis.get(currentSessionKey(userId));
    if (current === null) return 'none';
    return current === sessionId ? 'current' : 'replaced';
  }

  /**
   * The session one of these tokens belongs to, or null when neither has a
   * valid signature. The refresh token is tried first, as it outlives the
   * access token.
   *
   * Expiry is ignored on purpose: this is only used to end a session, and a
   * valid signature already proves the caller held one of its tokens.
   */
  async sessionOf(tokens: {
    accessToken: string | null;
    refreshToken: string | null;
  }): Promise<SessionRef | null> {
    const candidates = [
      {
        token: tokens.refreshToken,
        typ: 'refresh',
        secret: this.config.get('JWT_REFRESH_SECRET', { infer: true }),
      },
      {
        token: tokens.accessToken,
        typ: 'access',
        secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      },
    ] as const;
    for (const { token, typ, secret } of candidates) {
      if (!token) continue;
      const payload = await this.jwt
        .verifyAsync<Record<string, unknown>>(token, {
          secret,
          algorithms: ['HS256'],
          ignoreExpiration: true,
        })
        .catch(() => null);
      if (
        payload?.typ === typ &&
        typeof payload.sub === 'string' &&
        payload.sub.length > 0 &&
        typeof payload.sid === 'string' &&
        payload.sid.length > 0
      ) {
        return { userId: payload.sub, sessionId: payload.sid };
      }
    }
    return null;
  }

  /** Ends a session: neither its access nor its refresh token work any more. */
  async revoke(userId: string, sessionId: string): Promise<void> {
    await this.redis.eval(
      REVOKE_SESSION_SCRIPT,
      2,
      sessionKey(sessionId),
      currentSessionKey(userId),
      sessionId,
    );
  }

  /**
   * Ends the user's session, whatever device it is on, e.g. after a password
   * reset. Returns how many sessions were ended (0 or 1).
   *
   * A sign-in that completes right after this call opens a new session that
   * survives, which is accepted: it needs a code sent to the user's own
   * email.
   */
  async revokeAllForUser(userId: string): Promise<number> {
    const sessionId = await this.redis.getdel(currentSessionKey(userId));
    if (!sessionId) return 0;
    await this.redis.del(sessionKey(sessionId));
    return 1;
  }

  private async signPair(
    userId: string,
    sessionId: string,
  ): Promise<AuthTokens> {
    const accessTtlSeconds = this.config.get('JWT_ACCESS_TTL_SECONDS', {
      infer: true,
    });
    const refreshTtlSeconds = this.config.get('JWT_REFRESH_TTL_SECONDS', {
      infer: true,
    });

    const [accessToken, refreshToken] = await Promise.all([
      this.sign(
        { sub: userId, sid: sessionId, typ: 'access' },
        this.config.get('JWT_ACCESS_SECRET', { infer: true }),
        accessTtlSeconds,
      ),
      this.sign(
        { sub: userId, sid: sessionId, typ: 'refresh' },
        this.config.get('JWT_REFRESH_SECRET', { infer: true }),
        refreshTtlSeconds,
      ),
    ]);

    return {
      sessionId,
      accessToken,
      refreshToken,
      accessTtlSeconds,
      refreshTtlSeconds,
    };
  }

  private sign(
    payload: TokenPayload,
    secret: string,
    expiresIn: number,
  ): Promise<string> {
    return this.jwt.signAsync(payload, {
      secret,
      expiresIn,
      algorithm: 'HS256',
      // A unique id per token, so two tokens issued in the same second differ.
      jwtid: randomUUID(),
    });
  }
}
