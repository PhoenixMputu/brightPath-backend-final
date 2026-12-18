import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { createHash, randomBytes } from 'node:crypto';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { redisKey } from '../../redis/redis-keys.js';

/** How long the user has to choose a new password once the code is verified. */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 10 * 60;

const TOKEN_BYTES = 32;

/** 32 random bytes in base64url: 43 characters, no padding. */
const TOKEN_PATTERN = /^[\w-]{43}$/;

/**
 * Keyed by a hash of the token, so the token itself is never stored. SHA-256
 * rather than argon2: 256 random bits cannot be brute-forced.
 */
export function passwordResetTokenKey(token: string): string {
  const hash = createHash('sha256').update(token).digest('hex');
  return redisKey('auth', 'password-reset-token', hash);
}

/**
 * The single-use token that proves a password reset code was verified. It
 * links the second step of the reset (verify the code) to the third (choose
 * the new password), so the new password never travels with the code.
 */
@Injectable()
export class PasswordResetTokenService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Returns the plain token, to be sent to the user and never stored. */
  async issue(userId: string): Promise<string> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    await this.redis.set(
      passwordResetTokenKey(token),
      userId,
      'EX',
      PASSWORD_RESET_TOKEN_TTL_SECONDS,
    );
    return token;
  }

  /**
   * Returns the user the token was issued for, or null when it is malformed,
   * expired or already used. GETDEL reads and deletes in one step, so two
   * parallel requests cannot both use it.
   */
  async consume(token: string): Promise<string | null> {
    if (!TOKEN_PATTERN.test(token)) return null;
    return this.redis.getdel(passwordResetTokenKey(token));
  }
}
