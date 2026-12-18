import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { JwtService } from '@nestjs/jwt';
import { Redis } from 'ioredis';
import {
  currentSessionKey,
  hashRefreshToken,
  REVOKE_SESSION_SCRIPT,
  ROTATE_SESSION_SCRIPT,
  sessionKey,
  type TokenPayload,
  TokenService,
} from './token.service.js';

describe('TokenService', () => {
  const env = {
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'r'.repeat(32),
    JWT_ACCESS_TTL_SECONDS: 900,
    JWT_REFRESH_TTL_SECONDS: 604_800,
  };
  const config = { get: (key: keyof typeof env) => env[key] };
  const redis = {
    set: vi.fn(),
    get: vi.fn(),
    getdel: vi.fn(),
    del: vi.fn(),
    eval: vi.fn(),
  };
  const jwt = new JwtService({});
  const service = new TokenService(
    jwt,
    config as unknown as ConfigService<Env, true>,
    redis as unknown as Redis,
  );

  beforeEach(() => {
    vi.resetAllMocks();
    redis.del.mockResolvedValue(1);
  });

  const verify = (token: string, secret: string) =>
    jwt.verifyAsync<TokenPayload & { iat: number; exp: number; jti: string }>(
      token,
      { secret, algorithms: ['HS256'] },
    );

  it('signs an access token with the access secret and lifetime', async () => {
    const { accessToken, sessionId } = await service.issue('u-1');

    const claims = await verify(accessToken, env.JWT_ACCESS_SECRET);
    expect(claims).toMatchObject({ sub: 'u-1', sid: sessionId, typ: 'access' });
    expect(claims.exp - claims.iat).toBe(env.JWT_ACCESS_TTL_SECONDS);
  });

  it('signs a refresh token with the refresh secret and lifetime', async () => {
    const { refreshToken, sessionId } = await service.issue('u-1');

    const claims = await verify(refreshToken, env.JWT_REFRESH_SECRET);
    expect(claims).toMatchObject({
      sub: 'u-1',
      sid: sessionId,
      typ: 'refresh',
    });
    expect(claims.exp - claims.iat).toBe(env.JWT_REFRESH_TTL_SECONDS);
  });

  it('never lets one secret verify the other token', async () => {
    const { accessToken, refreshToken } = await service.issue('u-1');

    await expect(verify(accessToken, env.JWT_REFRESH_SECRET)).rejects.toThrow();
    await expect(verify(refreshToken, env.JWT_ACCESS_SECRET)).rejects.toThrow();
  });

  it('stores the session with only a hash of the refresh token, for as long as it lives', async () => {
    const { refreshToken, sessionId } = await service.issue('u-1');

    expect(redis.set).toHaveBeenCalledWith(
      sessionKey(sessionId),
      JSON.stringify({
        userId: 'u-1',
        refreshTokenHash: hashRefreshToken(refreshToken),
      }),
      'EX',
      env.JWT_REFRESH_TTL_SECONDS,
    );
    const stored = redis.set.mock.calls[0][1] as string;
    expect(stored).not.toContain(refreshToken);
  });

  it("makes the new session the user's only one, for as long as it lives", async () => {
    const { sessionId } = await service.issue('u-1');

    expect(redis.set).toHaveBeenCalledWith(
      currentSessionKey('u-1'),
      sessionId,
      'EX',
      env.JWT_REFRESH_TTL_SECONDS,
      'GET',
    );
  });

  it('deletes the previous session of the user', async () => {
    redis.set.mockImplementation((key: string) =>
      Promise.resolve(key === currentSessionKey('u-1') ? 's-old' : 'OK'),
    );

    await service.issue('u-1');
    expect(redis.del).toHaveBeenCalledWith(sessionKey('s-old'));
  });

  it('still opens the session when the previous one cannot be deleted', async () => {
    redis.set.mockImplementation((key: string) =>
      Promise.resolve(key === currentSessionKey('u-1') ? 's-old' : 'OK'),
    );
    redis.del.mockRejectedValue(new Error('ECONNRESET'));

    await expect(service.issue('u-1')).resolves.toMatchObject({
      sessionId: expect.any(String),
    });
  });

  it('deletes nothing on the first sign-in', async () => {
    redis.set.mockImplementation((key: string) =>
      Promise.resolve(key === currentSessionKey('u-1') ? null : 'OK'),
    );

    await service.issue('u-1');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('returns the lifetimes the cookies must use', async () => {
    await expect(service.issue('u-1')).resolves.toMatchObject({
      accessTtlSeconds: 900,
      refreshTtlSeconds: 604_800,
    });
  });

  it('opens a distinct session with distinct tokens each time', async () => {
    const [first, second] = await Promise.all([
      service.issue('u-1'),
      service.issue('u-1'),
    ]);

    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(second.refreshToken).not.toBe(first.refreshToken);
  });

  it('fails when the session cannot be stored', async () => {
    redis.set.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.issue('u-1')).rejects.toThrow('ECONNREFUSED');
  });

  it('builds session keys with the shared helper', () => {
    expect(sessionKey('S-1')).toBe('brightpath:auth:session:s-1');
  });

  it('revokes a session, and clears it as current only if it still is', async () => {
    await service.revoke('u-1', 's-1');
    expect(redis.eval).toHaveBeenCalledWith(
      REVOKE_SESSION_SCRIPT,
      2,
      'brightpath:auth:session:s-1',
      'brightpath:auth:current-session:u-1',
      's-1',
    );
  });

  it('builds the current-session key with the shared helper', () => {
    expect(currentSessionKey('U-1')).toBe(
      'brightpath:auth:current-session:u-1',
    );
  });

  it.each([
    ['s-1', 'current'],
    ['s-2', 'replaced'],
    [null, 'none'],
  ])('with %j as the current session, s-1 is %s', async (current, expected) => {
    redis.get.mockResolvedValue(current);

    await expect(service.sessionStatus('u-1', 's-1')).resolves.toBe(expected);
    expect(redis.get).toHaveBeenCalledWith(currentSessionKey('u-1'));
  });

  it("ends the user's session, wherever it is", async () => {
    redis.getdel.mockResolvedValue('s-1');

    await expect(service.revokeAllForUser('u-1')).resolves.toBe(1);
    expect(redis.getdel).toHaveBeenCalledWith(currentSessionKey('u-1'));
    expect(redis.del).toHaveBeenCalledWith(sessionKey('s-1'));
  });

  it('ends nothing when the user has no session', async () => {
    redis.getdel.mockResolvedValue(null);

    await expect(service.revokeAllForUser('u-1')).resolves.toBe(0);
    expect(redis.del).not.toHaveBeenCalled();
  });

  describe('rotate', () => {
    const stored = (token: string) =>
      JSON.stringify({
        userId: 'u-1',
        refreshTokenHash: hashRefreshToken(token),
      });

    it('swaps the current refresh token atomically for a new pair in the same session', async () => {
      redis.eval.mockResolvedValue(1);

      const result = await service.rotate('u-1', 's-1', 'old.refresh');

      if (result.status !== 'rotated') throw new Error(result.status);
      const { tokens } = result;
      expect(tokens.sessionId).toBe('s-1');
      expect(redis.eval).toHaveBeenCalledWith(
        ROTATE_SESSION_SCRIPT,
        2,
        sessionKey('s-1'),
        currentSessionKey('u-1'),
        'u-1',
        hashRefreshToken('old.refresh'),
        stored(tokens.refreshToken),
        env.JWT_REFRESH_TTL_SECONDS,
        's-1',
      );
      await expect(
        verify(tokens.accessToken, env.JWT_ACCESS_SECRET),
      ).resolves.toMatchObject({ sub: 'u-1', sid: 's-1', typ: 'access' });
      await expect(
        verify(tokens.refreshToken, env.JWT_REFRESH_SECRET),
      ).resolves.toMatchObject({ sub: 'u-1', sid: 's-1', typ: 'refresh' });
      expect(tokens.refreshToken).not.toBe('old.refresh');
    });

    it('never sends a raw refresh token to Redis', async () => {
      redis.eval.mockResolvedValue(1);
      const result = await service.rotate('u-1', 's-1', 'old.refresh');
      if (result.status !== 'rotated') throw new Error(result.status);

      const sent = JSON.stringify(redis.eval.mock.calls[0]);
      expect(sent).not.toContain('old.refresh');
      expect(sent).not.toContain(result.tokens.refreshToken);
    });

    it('reports a session that no longer exists', async () => {
      redis.eval.mockResolvedValue(0);
      await expect(
        service.rotate('u-1', 's-1', 'old.refresh'),
      ).resolves.toEqual({ status: 'unknown' });
    });

    it('reports a reused token (the script has already revoked the session)', async () => {
      redis.eval.mockResolvedValue(-1);
      await expect(
        service.rotate('u-1', 's-1', 'old.refresh'),
      ).resolves.toEqual({ status: 'reused' });
    });

    it('fails when Redis is unreachable', async () => {
      redis.eval.mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(service.rotate('u-1', 's-1', 'old.refresh')).rejects.toThrow(
        'ECONNREFUSED',
      );
    });

    it('expects the user and token hash that issue stored for the session', async () => {
      const { refreshToken, sessionId } = await service.issue('u-1');
      const issued = JSON.parse(redis.set.mock.calls[0][1] as string) as {
        userId: string;
        refreshTokenHash: string;
      };
      redis.eval.mockResolvedValue(1);

      await service.rotate('u-1', sessionId, refreshToken);
      expect(redis.eval.mock.calls[0].slice(4, 6)).toEqual([
        issued.userId,
        issued.refreshTokenHash,
      ]);
    });
  });

  describe('sessionOf', () => {
    const sign = (payload: object, secret: string, expiresIn = 900) =>
      jwt.signAsync(payload, { secret, expiresIn, algorithm: 'HS256' });
    const refreshClaims = { sub: 'u-1', sid: 's-1', typ: 'refresh' };
    const accessClaims = { sub: 'u-1', sid: 's-2', typ: 'access' };

    it('reads the session from the refresh token first', async () => {
      const tokens = {
        refreshToken: await sign(refreshClaims, env.JWT_REFRESH_SECRET),
        accessToken: await sign(accessClaims, env.JWT_ACCESS_SECRET),
      };
      await expect(service.sessionOf(tokens)).resolves.toEqual({
        userId: 'u-1',
        sessionId: 's-1',
      });
    });

    it('falls back to the access token, even an expired one', async () => {
      const tokens = {
        refreshToken: 'not-a-jwt',
        accessToken: await sign(accessClaims, env.JWT_ACCESS_SECRET, -60),
      };
      await expect(service.sessionOf(tokens)).resolves.toEqual({
        userId: 'u-1',
        sessionId: 's-2',
      });
    });

    it('finds no session without a token', async () => {
      await expect(
        service.sessionOf({ refreshToken: null, accessToken: null }),
      ).resolves.toBeNull();
    });

    it('finds no session in a token signed with another secret', async () => {
      const forged = await sign(accessClaims, 'x'.repeat(32));
      await expect(
        service.sessionOf({ refreshToken: null, accessToken: forged }),
      ).resolves.toBeNull();
    });

    it('does not take one kind of token for the other', async () => {
      const tokens = {
        // Each signed with the other kind's secret and claims swapped.
        refreshToken: await sign(accessClaims, env.JWT_REFRESH_SECRET),
        accessToken: await sign(refreshClaims, env.JWT_ACCESS_SECRET),
      };
      await expect(service.sessionOf(tokens)).resolves.toBeNull();
    });
  });
});
