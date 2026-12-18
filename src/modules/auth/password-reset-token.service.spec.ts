import { Redis } from 'ioredis';
import {
  PASSWORD_RESET_TOKEN_TTL_SECONDS,
  passwordResetTokenKey,
  PasswordResetTokenService,
} from './password-reset-token.service.js';

describe('PasswordResetTokenService', () => {
  const redis = { set: vi.fn(), getdel: vi.fn() };
  const service = new PasswordResetTokenService(redis as unknown as Redis);

  beforeEach(() => vi.resetAllMocks());

  it('issues a 256-bit token and stores only its hash, for 10 minutes', async () => {
    const token = await service.issue('u-1');

    expect(token).toMatch(/^[\w-]{43}$/);
    expect(redis.set).toHaveBeenCalledWith(
      passwordResetTokenKey(token),
      'u-1',
      'EX',
      PASSWORD_RESET_TOKEN_TTL_SECONDS,
    );
    expect(JSON.stringify(redis.set.mock.calls)).not.toContain(token);
  });

  it('issues a different token each time', async () => {
    const [first, second] = await Promise.all([
      service.issue('u-1'),
      service.issue('u-1'),
    ]);
    expect(second).not.toBe(first);
  });

  it('builds the key with the shared helper, from a SHA-256 hash', () => {
    expect(passwordResetTokenKey('abc')).toBe(
      'brightpath:auth:password-reset-token:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('consumes a token in one step and returns its user', async () => {
    const token = 'a'.repeat(43);
    redis.getdel.mockResolvedValue('u-1');

    await expect(service.consume(token)).resolves.toBe('u-1');
    expect(redis.getdel).toHaveBeenCalledWith(passwordResetTokenKey(token));
  });

  it('returns null for an expired or already used token', async () => {
    redis.getdel.mockResolvedValue(null);
    await expect(service.consume('a'.repeat(43))).resolves.toBeNull();
  });

  it.each(['', 'short', 'a'.repeat(44), `${'a'.repeat(42)}!`])(
    'rejects the malformed token %j without asking Redis',
    async (token) => {
      await expect(service.consume(token)).resolves.toBeNull();
      expect(redis.getdel).not.toHaveBeenCalled();
    },
  );
});
