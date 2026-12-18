import { Redis } from 'ioredis';
import {
  OTP_DAILY_MAX_ATTEMPTS,
  OTP_DAILY_WINDOW_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_RESEND_WINDOW_SECONDS,
  OTP_TTL_SECONDS,
  OTP_USER_DAILY_MAX_ATTEMPTS,
  OTP_USER_MAX_RESENDS,
  otpClient,
  OtpService,
} from './otp.service.js';
import { PasswordService } from './password.service.js';

describe('OtpService', () => {
  const tx = {
    set: vi.fn(),
    del: vi.fn(),
    incr: vi.fn(),
    expire: vi.fn(),
    exec: vi.fn(),
  };
  const redis = { get: vi.fn(), set: vi.fn(), del: vi.fn(), multi: vi.fn() };
  const passwordService = new PasswordService();
  const service = new OtpService(redis as unknown as Redis, passwordService);

  const KEY = 'brightpath:auth:otp:u-1';
  const ATTEMPTS_KEY = 'brightpath:auth:otp-attempts:u-1';
  const COOLDOWN_KEY = 'brightpath:auth:otp-cooldown:u-1';
  const DAILY_KEY = 'brightpath:auth:otp-daily-attempts:u-1';
  const RESENDS_KEY = 'brightpath:auth:otp-resends:u-1';

  beforeEach(() => {
    vi.resetAllMocks();
    redis.multi.mockReturnValue(tx);
    for (const cmd of [tx.set, tx.del, tx.incr, tx.expire]) {
      cmd.mockReturnValue(tx);
    }
    // DEL reports one key removed unless a test says otherwise.
    redis.del.mockResolvedValue(1);
  });

  /** Makes the next attempt read `n` on this code and `daily` for the user. */
  const attempt = (n: number, daily = n) =>
    tx.exec.mockResolvedValue([
      [null, n],
      [null, 1],
      [null, daily],
      [null, 1],
    ]);

  describe('issue', () => {
    it('returns a 6-digit code, stores only its hash with a TTL and resets attempts', async () => {
      const code = await service.issue('registration', 'u-1');

      expect(code).toMatch(/^\d{6}$/);
      expect(tx.set).toHaveBeenCalledWith(
        KEY,
        expect.stringMatching(/^\$argon2id\$/),
        'EX',
        OTP_TTL_SECONDS,
      );
      expect(tx.del).toHaveBeenCalledWith(ATTEMPTS_KEY);
      expect(tx.set).toHaveBeenCalledWith(
        COOLDOWN_KEY,
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
      );
      const stored = tx.set.mock.calls[0][1] as string;
      expect(stored).not.toContain(code);
      await expect(passwordService.verify(stored, code)).resolves.toBe(true);
    });

    it('generates a different code each time', async () => {
      const codes = new Set(
        await Promise.all(
          Array.from({ length: 5 }, () => service.issue('registration', 'u-1')),
        ),
      );
      expect(codes.size).toBeGreaterThan(1);
    });

    it('does not reset the daily attempts, so a new code buys no extra guesses', async () => {
      await service.issue('registration', 'u-1');

      const touched = [
        ...tx.del.mock.calls,
        ...tx.set.mock.calls,
        ...redis.del.mock.calls,
        ...redis.set.mock.calls,
      ].flat();
      expect(touched).not.toContain(DAILY_KEY);
      expect(touched).not.toContain(RESENDS_KEY);
    });

    it('fails when Redis cannot store the code', async () => {
      tx.exec.mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(service.issue('registration', 'u-1')).rejects.toThrow(
        'ECONNREFUSED',
      );
    });
  });

  describe('verify', () => {
    let hash: string;
    beforeAll(async () => {
      hash = await passwordService.hash('042137');
    });

    it('accepts the right code and consumes it', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('valid');
      expect(redis.get).toHaveBeenCalledWith(KEY);
      expect(redis.del).toHaveBeenCalledWith(KEY);
      expect(redis.del).toHaveBeenCalledWith(ATTEMPTS_KEY);
    });

    it('lets only one of two concurrent right guesses through', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1);
      // The other request deleted the code between our check and our DEL.
      redis.del.mockResolvedValueOnce(0);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('expired');
    });

    it('counts the attempt with a TTL that is not extended', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1);

      await service.verify('registration', 'u-1', '042137');
      expect(tx.incr).toHaveBeenCalledWith(ATTEMPTS_KEY);
      expect(tx.expire).toHaveBeenCalledWith(
        ATTEMPTS_KEY,
        OTP_TTL_SECONDS,
        'NX',
      );
    });

    it('rejects a wrong code and keeps it for another try', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(OTP_MAX_ATTEMPTS);

      await expect(
        service.verify('registration', 'u-1', '000000'),
      ).resolves.toBe('invalid');
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('reports a missing code as expired without counting an attempt', async () => {
      redis.get.mockResolvedValue(null);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('expired');
      expect(redis.multi).not.toHaveBeenCalled();
    });

    it('burns the code past the attempt limit, even if the guess is right', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(OTP_MAX_ATTEMPTS + 1);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('too_many_attempts');
      expect(redis.del).toHaveBeenCalledWith(KEY, ATTEMPTS_KEY);
    });

    it('fails closed when the attempt counters cannot be read', async () => {
      redis.get.mockResolvedValue(hash);
      tx.exec.mockResolvedValue(null);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('locked');
      expect(redis.del).toHaveBeenCalledWith(KEY, ATTEMPTS_KEY);
    });

    it('counts the attempt in the daily budget with a 24-hour TTL that is not extended', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1);

      await service.verify('registration', 'u-1', '042137');
      expect(tx.incr).toHaveBeenCalledWith(DAILY_KEY);
      expect(tx.expire).toHaveBeenCalledWith(
        DAILY_KEY,
        OTP_DAILY_WINDOW_SECONDS,
        'NX',
      );
    });

    it('accepts the last attempt of the daily budget', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1, OTP_DAILY_MAX_ATTEMPTS);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('valid');
    });

    it('locks the user past the daily budget, even on a fresh code with a right guess', async () => {
      redis.get.mockResolvedValue(hash);
      attempt(1, OTP_DAILY_MAX_ATTEMPTS + 1);

      await expect(
        service.verify('registration', 'u-1', '042137'),
      ).resolves.toBe('locked');
      expect(redis.del).toHaveBeenCalledWith(KEY, ATTEMPTS_KEY);
    });
  });

  it('revokes a code and its attempts, but keeps the daily budget', async () => {
    await service.revoke('registration', 'u-1');
    expect(redis.del).toHaveBeenCalledOnce();
    expect(redis.del).toHaveBeenCalledWith(KEY, ATTEMPTS_KEY);
  });

  describe('isLocked', () => {
    it.each([
      [null, false],
      [String(OTP_DAILY_MAX_ATTEMPTS - 1), false],
      [String(OTP_DAILY_MAX_ATTEMPTS), true],
    ])('with %s daily attempts is %s', async (stored, expected) => {
      redis.get.mockResolvedValue(stored);

      await expect(service.isLocked('registration', 'u-1')).resolves.toBe(
        expected,
      );
      expect(redis.get).toHaveBeenCalledWith(DAILY_KEY);
    });
  });

  describe('resend limit', () => {
    const count = (n: number) =>
      tx.exec.mockResolvedValue([
        [null, n],
        [null, 1],
      ]);

    it('counts resends in a fixed one-hour window', async () => {
      count(1);

      await expect(service.tryCountResend('registration', 'u-1')).resolves.toBe(
        true,
      );
      expect(tx.incr).toHaveBeenCalledWith(RESENDS_KEY);
      expect(tx.expire).toHaveBeenCalledWith(
        RESENDS_KEY,
        OTP_RESEND_WINDOW_SECONDS,
        'NX',
      );
    });

    it('allows exactly OTP_MAX_RESENDS per window', async () => {
      count(OTP_MAX_RESENDS);
      await expect(service.tryCountResend('registration', 'u-1')).resolves.toBe(
        true,
      );

      count(OTP_MAX_RESENDS + 1);
      await expect(service.tryCountResend('registration', 'u-1')).resolves.toBe(
        false,
      );
    });

    it('fails closed when the counter cannot be read', async () => {
      tx.exec.mockResolvedValue(null);
      await expect(service.tryCountResend('registration', 'u-1')).resolves.toBe(
        false,
      );
    });
  });

  describe('resend cooldown', () => {
    it('is claimed atomically with SET NX and a TTL', async () => {
      redis.set.mockResolvedValue('OK');

      await expect(
        service.tryStartCooldown('registration', 'u-1'),
      ).resolves.toBe(true);
      expect(redis.set).toHaveBeenCalledWith(
        COOLDOWN_KEY,
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
        'NX',
      );
    });

    it('cannot be claimed while it runs', async () => {
      redis.set.mockResolvedValue(null);
      await expect(
        service.tryStartCooldown('registration', 'u-1'),
      ).resolves.toBe(false);
    });

    it('can be cleared', async () => {
      await service.clearCooldown('registration', 'u-1');
      expect(redis.del).toHaveBeenCalledWith(COOLDOWN_KEY);
    });
  });

  describe('per-client limits', () => {
    const client = otpClient('203.0.113.7');
    const CLIENT_DAILY_KEY = `brightpath:auth:password-reset-otp-daily-attempts:u-1:${client}`;
    const USER_DAILY_KEY =
      'brightpath:auth:password-reset-otp-daily-attempts:u-1';
    const CLIENT_RESENDS_KEY = `brightpath:auth:password-reset-otp-resends:u-1:${client}`;
    const USER_RESENDS_KEY = 'brightpath:auth:password-reset-otp-resends:u-1';
    const RESET_KEY = 'brightpath:auth:password-reset-otp:u-1';
    let hash: string;

    beforeAll(async () => {
      hash = await passwordService.hash('042137');
    });

    /** This code's attempts, then the client's and the user's daily counts. */
    const attemptFrom = (n: number, clientDaily: number, userDaily: number) =>
      tx.exec.mockResolvedValue([
        [null, n],
        [null, 1],
        [null, clientDaily],
        [null, 1],
        [null, userDaily],
        [null, 1],
      ]);

    it('hashes the IP: the address never reaches a key', () => {
      expect(client).toMatch(/^[0-9a-f]{16}$/);
      expect(otpClient('203.0.113.7')).toBe(client);
      expect(otpClient('203.0.113.8')).not.toBe(client);
    });

    it("counts an attempt in the client's budget and the user's", async () => {
      redis.get.mockResolvedValue(hash);
      attemptFrom(1, 1, 1);

      await expect(
        service.verify('password-reset', 'u-1', '042137', client),
      ).resolves.toBe('valid');
      expect(tx.incr).toHaveBeenCalledWith(CLIENT_DAILY_KEY);
      expect(tx.incr).toHaveBeenCalledWith(USER_DAILY_KEY);
      expect(tx.expire).toHaveBeenCalledWith(
        CLIENT_DAILY_KEY,
        OTP_DAILY_WINDOW_SECONDS,
        'NX',
      );
    });

    it('stops a client past its share, but keeps the code for the others', async () => {
      redis.get.mockResolvedValue(hash);
      attemptFrom(1, OTP_DAILY_MAX_ATTEMPTS + 1, 20);

      await expect(
        service.verify('password-reset', 'u-1', '042137', client),
      ).resolves.toBe('locked');
      expect(redis.del).not.toHaveBeenCalled();
    });

    it("locks the user and burns the code past the user's cap", async () => {
      redis.get.mockResolvedValue(hash);
      attemptFrom(1, 1, OTP_USER_DAILY_MAX_ATTEMPTS + 1);

      await expect(
        service.verify('password-reset', 'u-1', '042137', client),
      ).resolves.toBe('locked');
      expect(redis.del).toHaveBeenCalledWith(
        RESET_KEY,
        'brightpath:auth:password-reset-otp-attempts:u-1',
      );
    });

    it.each([
      [null, null, false],
      [String(OTP_DAILY_MAX_ATTEMPTS), '20', true],
      ['3', String(OTP_USER_DAILY_MAX_ATTEMPTS), true],
      ['3', String(OTP_USER_DAILY_MAX_ATTEMPTS - 1), false],
    ])(
      'with %s client and %s user attempts, isLocked is %s',
      async (clientDaily, userDaily, expected) => {
        redis.get.mockImplementation((key: string) =>
          Promise.resolve(key === CLIENT_DAILY_KEY ? clientDaily : userDaily),
        );

        await expect(
          service.isLocked('password-reset', 'u-1', client),
        ).resolves.toBe(expected);
      },
    );

    it('allows OTP_MAX_RESENDS per client and OTP_USER_MAX_RESENDS per user', async () => {
      const counts: Record<string, number> = {};
      tx.incr.mockImplementation((key: string) => {
        counts[key] = (counts[key] ?? 0) + 1;
        tx.exec.mockResolvedValueOnce([
          [null, counts[key]],
          [null, 1],
        ]);
        return tx;
      });

      const results = [];
      for (let i = 0; i < OTP_MAX_RESENDS + 1; i++) {
        results.push(
          await service.tryCountResend('password-reset', 'u-1', client),
        );
      }
      expect(results.slice(0, OTP_MAX_RESENDS).every(Boolean)).toBe(true);
      expect(results.at(-1)).toBe(false);
      // The refused request did not use up the user's limit.
      expect(counts[CLIENT_RESENDS_KEY]).toBe(OTP_MAX_RESENDS + 1);
      expect(counts[USER_RESENDS_KEY]).toBe(OTP_MAX_RESENDS);
    });

    it("refuses a client within its limit once the user's is used up", async () => {
      tx.exec
        .mockResolvedValueOnce([
          [null, 1],
          [null, 1],
        ])
        .mockResolvedValueOnce([
          [null, OTP_USER_MAX_RESENDS + 1],
          [null, 1],
        ]);

      await expect(
        service.tryCountResend('password-reset', 'u-1', client),
      ).resolves.toBe(false);
    });
  });

  describe('password-reset purpose', () => {
    it('keeps reset codes apart from the other codes', async () => {
      await service.issue('password-reset', 'u-1');

      expect(tx.set).toHaveBeenCalledWith(
        'brightpath:auth:password-reset-otp:u-1',
        expect.stringMatching(/^\$argon2id\$/),
        'EX',
        OTP_TTL_SECONDS,
      );
      expect(tx.set).toHaveBeenCalledWith(
        'brightpath:auth:password-reset-otp-cooldown:u-1',
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
      );
      const touched = [...tx.set.mock.calls, ...tx.del.mock.calls].flat();
      expect(touched).not.toContain(KEY);
      expect(touched).not.toContain('brightpath:auth:login-otp:u-1');
    });
  });

  describe('login purpose', () => {
    it('keeps sign-in codes apart from registration codes', async () => {
      await service.issue('login', 'u-1');

      expect(tx.set).toHaveBeenCalledWith(
        'brightpath:auth:login-otp:u-1',
        expect.stringMatching(/^\$argon2id\$/),
        'EX',
        OTP_TTL_SECONDS,
      );
      expect(tx.del).toHaveBeenCalledWith(
        'brightpath:auth:login-otp-attempts:u-1',
      );
      expect(tx.set).toHaveBeenCalledWith(
        'brightpath:auth:login-otp-cooldown:u-1',
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
      );
      const touched = [...tx.set.mock.calls, ...tx.del.mock.calls].flat();
      expect(touched).not.toContain(KEY);
    });

    it('checks a sign-in code against its own key and budget', async () => {
      redis.get.mockResolvedValue(null);
      await expect(service.verify('login', 'u-1', '042137')).resolves.toBe(
        'expired',
      );
      expect(redis.get).toHaveBeenCalledWith('brightpath:auth:login-otp:u-1');

      redis.get.mockResolvedValue(String(OTP_DAILY_MAX_ATTEMPTS));
      await expect(service.isLocked('login', 'u-1')).resolves.toBe(true);
      expect(redis.get).toHaveBeenLastCalledWith(
        'brightpath:auth:login-otp-daily-attempts:u-1',
      );
    });
  });
});
