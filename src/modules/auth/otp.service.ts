import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomInt } from 'node:crypto';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.constants.js';
import { redisKey } from '../../redis/redis-keys.js';
import { PasswordService } from './password.service.js';

export const OTP_LENGTH = 6;
export const OTP_TTL_SECONDS = 10 * 60;
/** Wrong guesses allowed per code before it is burnt. */
export const OTP_MAX_ATTEMPTS = 5;
/** Minimum delay between two codes sent to the same user. */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
/**
 * Attempts allowed per user over OTP_DAILY_WINDOW_SECONDS, across all codes.
 * Issuing a new code does not reset it, so resends cannot buy more guesses.
 */
export const OTP_DAILY_MAX_ATTEMPTS = 15;
export const OTP_DAILY_WINDOW_SECONDS = 24 * 60 * 60;
/** Codes a user can ask to resend per OTP_RESEND_WINDOW_SECONDS. */
export const OTP_MAX_RESENDS = 5;
export const OTP_RESEND_WINDOW_SECONDS = 60 * 60;

/**
 * When the limits are counted per client (see OtpClient), OTP_MAX_RESENDS and
 * OTP_DAILY_MAX_ATTEMPTS apply to each client of a user, and these higher caps
 * to the user across all clients. They bound brute force from many addresses:
 * at most 20 codes an hour, 5 guesses each, and 100 guesses a day.
 */
export const OTP_USER_MAX_RESENDS = 20;
export const OTP_USER_DAILY_MAX_ATTEMPTS = 100;

/**
 * Identifies who asks for or checks a code, so one client's failures cannot
 * lock the user out on another client. A hash of the IP address: the address
 * itself is personal data and never reaches Redis.
 */
export type OtpClient = string & { readonly __brand: 'OtpClient' };

export function otpClient(ip: string): OtpClient {
  return createHash('sha256')
    .update(ip)
    .digest('hex')
    .slice(0, 16) as OtpClient;
}

/** A counter and the most it may reach. */
interface Budget {
  key: string;
  max: number;
  /** Past it, the current code is revoked too (else only this client stops). */
  revokesCode: boolean;
}

export type OtpCheck =
  'valid' | 'invalid' | 'expired' | 'too_many_attempts' | 'locked';

/**
 * What a code is for. Each purpose has its own code, attempts, cooldown and
 * limits, so a sign-in code can never verify an email, and the reverse.
 */
export type OtpPurpose = 'registration' | 'login' | 'password-reset';

/** Key prefix per purpose. Registration keeps the original key names. */
const KEY_PREFIX: Record<OtpPurpose, string> = {
  registration: 'otp',
  login: 'login-otp',
  'password-reset': 'password-reset-otp',
};

export function otpKey(purpose: OtpPurpose, userId: string): string {
  return redisKey('auth', KEY_PREFIX[purpose], userId);
}

export function otpAttemptsKey(purpose: OtpPurpose, userId: string): string {
  return redisKey('auth', `${KEY_PREFIX[purpose]}-attempts`, userId);
}

export function otpCooldownKey(purpose: OtpPurpose, userId: string): string {
  return redisKey('auth', `${KEY_PREFIX[purpose]}-cooldown`, userId);
}

/** The user's daily budget, or one client's share of it. */
export function otpDailyAttemptsKey(
  purpose: OtpPurpose,
  userId: string,
  client?: OtpClient,
): string {
  return redisKey(
    'auth',
    `${KEY_PREFIX[purpose]}-daily-attempts`,
    userId,
    ...(client ? [client] : []),
  );
}

/** The user's resend counter, or one client's. */
export function otpResendsKey(
  purpose: OtpPurpose,
  userId: string,
  client?: OtpClient,
): string {
  return redisKey(
    'auth',
    `${KEY_PREFIX[purpose]}-resends`,
    userId,
    ...(client ? [client] : []),
  );
}

/**
 * Without a client, one budget for the user. With one, the client's budget
 * plus a higher one for the user: a client past its own only stops that
 * client, and leaves the code to the others.
 */
function dailyBudgets(
  purpose: OtpPurpose,
  userId: string,
  client?: OtpClient,
): Budget[] {
  if (!client) {
    return [
      {
        key: otpDailyAttemptsKey(purpose, userId),
        max: OTP_DAILY_MAX_ATTEMPTS,
        revokesCode: true,
      },
    ];
  }
  return [
    {
      key: otpDailyAttemptsKey(purpose, userId, client),
      max: OTP_DAILY_MAX_ATTEMPTS,
      revokesCode: false,
    },
    {
      key: otpDailyAttemptsKey(purpose, userId),
      max: OTP_USER_DAILY_MAX_ATTEMPTS,
      revokesCode: true,
    },
  ];
}

/**
 * One-time codes, for email verification, sign-in and password reset. Only the argon2id hash is stored,
 * in Redis, with a TTL; issuing a new code replaces the previous one.
 */
@Injectable()
export class OtpService {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly passwordService: PasswordService,
  ) {}

  /**
   * Returns the plain code, to be sent to the user and never stored. Also
   * starts the resend cooldown.
   */
  async issue(purpose: OtpPurpose, userId: string): Promise<string> {
    const code = generateCode();
    const hash = await this.passwordService.hash(code);
    await this.redis
      .multi()
      .set(otpKey(purpose, userId), hash, 'EX', OTP_TTL_SECONDS)
      .del(otpAttemptsKey(purpose, userId))
      .set(
        otpCooldownKey(purpose, userId),
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
      )
      .exec();
    return code;
  }

  /**
   * Claims the right to send a new code. False while the cooldown of the
   * previous code runs; SET NX makes parallel requests claim it only once.
   */
  async tryStartCooldown(
    purpose: OtpPurpose,
    userId: string,
  ): Promise<boolean> {
    const result = await this.redis.set(
      otpCooldownKey(purpose, userId),
      '1',
      'EX',
      OTP_RESEND_COOLDOWN_SECONDS,
      'NX',
    );
    return result === 'OK';
  }

  /** Lets the user ask again at once, e.g. after a failed send. */
  async clearCooldown(purpose: OtpPurpose, userId: string): Promise<void> {
    await this.redis.del(otpCooldownKey(purpose, userId));
  }

  /**
   * Counts a resend request. False once OTP_MAX_RESENDS is exceeded within
   * OTP_RESEND_WINDOW_SECONDS; the window starts at the first resend.
   *
   * With a client, OTP_MAX_RESENDS is counted for that client, and the user
   * also has OTP_USER_MAX_RESENDS across all clients. A client over its own
   * limit is refused without using up the user's.
   */
  async tryCountResend(
    purpose: OtpPurpose,
    userId: string,
    client?: OtpClient,
  ): Promise<boolean> {
    const count = await this.incrementWithin(
      otpResendsKey(purpose, userId, client),
      OTP_RESEND_WINDOW_SECONDS,
    );
    if (count > OTP_MAX_RESENDS) return false;
    if (!client) return true;

    const userCount = await this.incrementWithin(
      otpResendsKey(purpose, userId),
      OTP_RESEND_WINDOW_SECONDS,
    );
    return userCount <= OTP_USER_MAX_RESENDS;
  }

  /**
   * True once the user has used up their daily attempts, or, with a client,
   * once that client has used up its share or the user their higher cap.
   */
  async isLocked(
    purpose: OtpPurpose,
    userId: string,
    client?: OtpClient,
  ): Promise<boolean> {
    const budgets = dailyBudgets(purpose, userId, client);
    const values = await Promise.all(
      budgets.map(({ key }) => this.redis.get(key)),
    );
    return budgets.some(
      ({ max }, i) => values[i] !== null && Number(values[i]) >= max,
    );
  }

  /**
   * Checks `code` against the stored hash. A valid code is consumed. Every
   * check counts as an attempt, both for this code and for the user's daily
   * budget (counted atomically, so parallel guesses cannot exceed either
   * limit). Past either limit the code is deleted: after OTP_MAX_ATTEMPTS a new
   * code is needed, after OTP_DAILY_MAX_ATTEMPTS the user is locked until the
   * daily window ends.
   *
   * With a client, the daily budget is counted per client as well (see
   * dailyBudgets): a client past its share is answered 'locked', but the code
   * is kept for the user's other clients.
   */
  async verify(
    purpose: OtpPurpose,
    userId: string,
    code: string,
    client?: OtpClient,
  ): Promise<OtpCheck> {
    const hash = await this.redis.get(otpKey(purpose, userId));
    if (hash === null) return 'expired';

    const attemptsKey = otpAttemptsKey(purpose, userId);
    const budgets = dailyBudgets(purpose, userId, client);
    const tx = this.redis
      .multi()
      .incr(attemptsKey)
      // Set only on the first attempt, so the window is not extended.
      .expire(attemptsKey, OTP_TTL_SECONDS, 'NX');
    for (const { key } of budgets) {
      tx.incr(key).expire(key, OTP_DAILY_WINDOW_SECONDS, 'NX');
    }
    const results = await tx.exec();
    const attempts = Number(results?.[0]?.[1]);
    const exceeded = budgets.filter(({ max }, i) => {
      const count = Number(results?.[2 + 2 * i]?.[1]);
      // Fail closed: an unreadable counter counts as over the limit.
      return !Number.isFinite(count) || count > max;
    });
    if (exceeded.length > 0) {
      if (exceeded.some(({ revokesCode }) => revokesCode)) {
        await this.revoke(purpose, userId);
      }
      return 'locked';
    }
    if (!Number.isFinite(attempts) || attempts > OTP_MAX_ATTEMPTS) {
      await this.revoke(purpose, userId);
      return 'too_many_attempts';
    }

    if (!(await this.passwordService.verify(hash, code))) return 'invalid';

    // DEL is atomic: when two requests send the right code at once, only the
    // one that actually removes it is valid, so a code opens one session.
    const consumed = await this.redis.del(otpKey(purpose, userId));
    await this.redis.del(attemptsKey);
    return consumed === 1 ? 'valid' : 'expired';
  }

  /**
   * Revokes the current code and its attempts. The daily budget and the
   * resend counter are kept on purpose: they must outlive individual codes.
   */
  async revoke(purpose: OtpPurpose, userId: string): Promise<void> {
    await this.redis.del(
      otpKey(purpose, userId),
      otpAttemptsKey(purpose, userId),
    );
  }

  /** INCR with a TTL set on the first hit only, so the window is fixed. */
  private async incrementWithin(
    key: string,
    ttlSeconds: number,
  ): Promise<number> {
    const results = await this.redis
      .multi()
      .incr(key)
      .expire(key, ttlSeconds, 'NX')
      .exec();
    const count = Number(results?.[0]?.[1]);
    // Fail closed: an unreadable counter counts as over the limit.
    return Number.isFinite(count) ? count : Number.POSITIVE_INFINITY;
  }
}

/** Uniform over 000000-999999, from a CSPRNG. */
function generateCode(): string {
  return randomInt(0, 10 ** OTP_LENGTH)
    .toString()
    .padStart(OTP_LENGTH, '0');
}
