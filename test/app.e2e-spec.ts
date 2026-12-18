import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Boots the real AppModule (config validation, logger, filters, throttler,
 * cache, controllers) with in-memory fakes for the database and Redis, so the
 * suite needs no external service.
 */

// Set before AppModule is imported: ConfigModule validates the env on load.
// Real env vars win over .env, so a local .env does not leak into the suite.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/e2e',
  REDIS_URL: 'redis://localhost:6379',
  RESEND_API_KEY: 're_e2e',
  MAIL_FROM: 'BrightPath <noreply@example.com>',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'e2e-access-secret-at-least-32-characters',
  JWT_REFRESH_SECRET: 'e2e-refresh-secret-at-least-32-characters',
});

const { AppModule } = await import('../src/app.module.js');
const { configureApp, setTrustProxy } = await import('../src/app.setup.js');
const { PrismaService } = await import('../src/prisma/prisma.service.js');
const { REDIS_CLIENT } = await import('../src/redis/redis.constants.js');
const { EmailService, EmailRecipientRejectedError } =
  await import('../src/integrations/resend/email.service.js');
const { JwtService } = await import('@nestjs/jwt');
const { Prisma } = await import('../src/generated/prisma/client.js');
const { setupSwagger } = await import('../src/swagger.js');
const { REVOKE_SESSION_SCRIPT, ROTATE_SESSION_SCRIPT } =
  await import('../src/modules/auth/token.service.js');
const { otpClient } = await import('../src/modules/auth/otp.service.js');

interface Province {
  id: string;
  name: string;
}

/** Just enough of the Prisma client for the province and health routes. */
function fakePrisma(rows: Province[]) {
  const matches = (where: { name?: { contains: string } }) => (p: Province) =>
    !where.name ||
    p.name.toLowerCase().includes(where.name.contains.toLowerCase());
  return {
    $connect: vi.fn(),
    $disconnect: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ ok: 1 }]),
    province: {
      create: vi.fn(({ data }: { data: { name: string } }) => {
        const row = { id: `id-${rows.length + 1}`, name: data.name };
        rows.push(row);
        return Promise.resolve(row);
      }),
      count: vi.fn(({ where }) =>
        Promise.resolve(rows.filter(matches(where)).length),
      ),
      findMany: vi.fn(({ where, skip, take }) =>
        Promise.resolve(
          rows
            .filter(matches(where))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(skip, skip + take),
        ),
      ),
    },
  };
}

/** Map-backed Redis with the commands the app uses. TTLs are not simulated. */
function fakeRedis() {
  const store = new Map<string, string>();
  const removeKeys = (keys: string[]) =>
    keys.filter((key) => store.delete(key)).length;
  const incr = (key: string) => {
    const next = Number(store.get(key) ?? '0') + 1;
    store.set(key, String(next));
    return next;
  };
  return {
    store,
    status: 'ready',
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string, ...options: unknown[]) => {
      // SET ... NX writes only when the key is missing, like Redis.
      if (options.includes('NX') && store.has(key)) {
        return Promise.resolve(null);
      }
      // SET ... GET answers the previous value.
      const previous = store.get(key) ?? null;
      store.set(key, value);
      return Promise.resolve(options.includes('GET') ? previous : 'OK');
    }),
    del: vi.fn((...keys: string[]) => Promise.resolve(removeKeys(keys))),
    getdel: vi.fn((key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return Promise.resolve(value);
    }),
    eval: vi.fn(
      (script: string, _n: number, key: string, ...args: unknown[]) => {
        if (script === REVOKE_SESSION_SCRIPT) {
          const [currentKey, sessionId] = args as string[];
          store.delete(key);
          if (store.get(currentKey) === sessionId) store.delete(currentKey);
          return Promise.resolve(1);
        }
        if (script === ROTATE_SESSION_SCRIPT) {
          // Same checks as the Lua script (KEYS[2] is the current session).
          const [currentKey, userId, hash, next, , sessionId] =
            args as string[];
          const active = store.get(currentKey);
          if (active !== undefined && active !== sessionId) {
            store.delete(key);
            return Promise.resolve(0);
          }
          const current = store.get(key);
          if (current === undefined) {
            store.delete(currentKey);
            return Promise.resolve(0);
          }
          const session = JSON.parse(current) as {
            userId: string;
            refreshTokenHash: string;
          };
          if (session.userId !== userId || session.refreshTokenHash !== hash) {
            store.delete(key);
            store.delete(currentKey);
            return Promise.resolve(-1);
          }
          store.set(key, next);
          store.set(currentKey, sessionId);
          return Promise.resolve(1);
        }
        // Throttler script: [totalHits, ttlMs, isBlocked, blockTtlMs].
        return Promise.resolve([incr(key), 60_000, 0, 0]);
      },
    ),
    multi: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const chain = {
        incr: (key: string) => (ops.push(() => incr(key)), chain),
        expire: () => (ops.push(() => 1), chain),
        set: (key: string, value: string) => (
          ops.push(() => (store.set(key, value), 'OK')),
          chain
        ),
        del: (...keys: string[]) => (ops.push(() => removeKeys(keys)), chain),
        exec: () => Promise.resolve(ops.map((op) => [null, op()])),
      };
      return chain;
    }),
    quit: vi.fn().mockResolvedValue('OK'),
    disconnect: vi.fn(),
  };
}

describe('Provinces (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: ReturnType<typeof fakePrisma>;
  let redis: ReturnType<typeof fakeRedis>;

  beforeEach(async () => {
    prisma = fakePrisma([
      { id: 'id-1', name: 'Kinshasa' },
      { id: 'id-2', name: 'Kasaï' },
    ]);
    redis = fakeRedis();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(REDIS_CLIENT)
      .useValue(redis)
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  /** An access_token cookie of the user's current session. */
  const signedIn = async () => {
    redis.store.set('brightpath:auth:current-session:u-1', 's-1');
    const token = await new JwtService({}).signAsync(
      { sub: 'u-1', sid: 's-1', typ: 'access' },
      {
        secret: process.env.JWT_ACCESS_SECRET,
        expiresIn: 900,
        algorithm: 'HS256',
      },
    );
    return `access_token=${token}`;
  };

  it('GET /api/v1/health reports the database and Redis as up', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);

    expect(res.body.details).toEqual({
      database: { status: 'up' },
      redis: { status: 'up' },
    });
  });

  it('GET /api/v1/provinces lists, searches and caches pages', async () => {
    const first = await request(app.getHttpServer())
      .get('/api/v1/provinces?search=kin')
      .expect(200);

    expect(first.body).toMatchObject({
      message: 'Provinces retrieved successfully.',
      data: [{ id: 'id-1', name: 'Kinshasa' }],
      meta: { total: 1, page: 1 },
    });
    expect(first.headers['x-ratelimit-limit']).toBe('100');
    expect(first.headers['x-content-type-options']).toBe('nosniff');

    await request(app.getHttpServer())
      .get('/api/v1/provinces?search=KIN')
      .expect(200);
    expect(prisma.province.findMany).toHaveBeenCalledTimes(1);
  });

  it('POST /api/v1/provinces creates a province and invalidates the cache', async () => {
    await request(app.getHttpServer()).get('/api/v1/provinces').expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/provinces')
      .set('Cookie', await signedIn())
      .send({ name: 'Lualaba' })
      .expect(201)
      .expect((res) =>
        expect(res.body.data).toEqual({ id: 'id-3', name: 'Lualaba' }),
      );

    const res = await request(app.getHttpServer())
      .get('/api/v1/provinces')
      .expect(200);
    expect(res.body.meta.total).toBe(3);
    expect(prisma.province.findMany).toHaveBeenCalledTimes(2);
  });

  it('POST /api/v1/provinces requires a signed-in user', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/provinces')
      .send({ name: 'Lualaba' })
      .expect(401);

    expect(res.body).toEqual({
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      message: 'Authentication required',
    });
    expect(prisma.province.create).not.toHaveBeenCalled();
  });

  it('rejects invalid input with VALIDATION_FAILED', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/provinces')
      .set('Cookie', await signedIn())
      .send({ name: '', extra: 1 })
      .expect(400);

    expect(res.body).toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      errors: expect.arrayContaining(['property extra should not exist']),
    });
    expect(prisma.province.create).not.toHaveBeenCalled();
  });

  it('answers unknown routes with NOT_FOUND and echoes the request id', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/nope')
      .set('x-request-id', 'e2e-request-1')
      .expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(res.headers['x-request-id']).toBe('e2e-request-1');
  });
});

interface UserRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  provinceId: string;
  city: string;
  passwordHash: string;
  status: 'INACTIVE' | 'ACTIVE';
  createdAt: Date;
}

/**
 * Just enough of the Prisma user model for registration and verification,
 * with the province foreign key and relation.
 */
function fakeUsers(provinces: Province[]) {
  const rows: UserRow[] = [];
  const withProvince = (row: UserRow | undefined) =>
    row && {
      ...row,
      province: provinces.find((p) => p.id === row.provinceId),
    };
  return {
    rows,
    create: vi.fn(
      ({ data }: { data: Omit<UserRow, 'id' | 'status' | 'createdAt'> }) => {
        // Unique indexes are not modelled; the error is shaped like the pg
        // adapter's foreign key violation.
        if (!provinces.some((p) => p.id === data.provinceId)) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError(
              'Foreign key constraint violated',
              {
                code: 'P2003',
                clientVersion: 'e2e',
                meta: {
                  driverAdapterError: {
                    cause: { constraint: { index: 'users_province_id_fkey' } },
                  },
                },
              },
            ),
          );
        }
        const row: UserRow = {
          id: `019a7d2e-4b1c-7a3f-9e2d-00000000000${rows.length + 1}`,
          ...data,
          status: 'INACTIVE',
          createdAt: new Date('2026-11-21T10:00:00.000Z'),
        };
        rows.push(row);
        return Promise.resolve(withProvince(row));
      },
    ),
    findUnique: vi.fn(({ where }: { where: { email?: string; id?: string } }) =>
      Promise.resolve(
        withProvince(
          rows.find((row) =>
            where.id ? row.id === where.id : row.email === where.email,
          ),
        ) ?? null,
      ),
    ),
    update: vi.fn(
      ({
        where,
        data,
      }: {
        where: { id: string; status?: string };
        data: Partial<UserRow>;
      }) => {
        const row = rows.find(
          (r) =>
            r.id === where.id &&
            (where.status === undefined || r.status === where.status),
        );
        if (!row) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Record not found', {
              code: 'P2025',
              clientVersion: 'e2e',
            }),
          );
        }
        Object.assign(row, data);
        return Promise.resolve(withProvince(row));
      },
    ),
    delete: vi.fn(),
  };
}

describe('Email verification (e2e)', () => {
  let app: INestApplication<App>;
  let redis: ReturnType<typeof fakeRedis>;
  let users: ReturnType<typeof fakeUsers>;
  const sentEmails: Array<{ to: string; text: string }> = [];

  const province = {
    id: '019a6b1c-2d3e-7f40-8a51-6b7c8d9e0f12',
    name: 'Haut-Katanga',
  };
  const profile = {
    firstName: 'Victory',
    lastName: 'Deo',
    email: 'victory.deo@example.com',
    phone: '+243812345678',
    provinceId: province.id,
    city: 'Lubumbashi',
    password: 'Str0ngPassword',
  };

  beforeEach(async () => {
    sentEmails.length = 0;
    redis = fakeRedis();
    users = fakeUsers([province]);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({ ...fakePrisma([province]), user: users })
      .overrideProvider(REDIS_CLIENT)
      .useValue(redis)
      .overrideProvider(EmailService)
      .useValue({
        send: vi.fn((email: { to: string; text: string }) => {
          sentEmails.push(email);
          return Promise.resolve('email-id');
        }),
      })
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (path: string, body: object) =>
    request(app.getHttpServer()).post(`/api/v1/auth/${path}`).send(body);

  /** The 6-digit code of the last verification email. */
  const lastCode = () => /\b(\d{6})\b/.exec(sentEmails.at(-1)?.text ?? '')?.[1];

  const cookiesOf = (res: request.Response) =>
    Object.fromEntries(
      ([] as string[]).concat(res.headers['set-cookie'] ?? []).map((line) => {
        const [pair, ...attributes] = line.split('; ');
        const [name, value] = pair.split('=');
        return [name, { value, attributes }];
      }),
    );

  it('signs the user in with httpOnly cookies once the email is verified', async () => {
    await post('register', profile).expect(201);
    const code = lastCode();
    expect(code).toMatch(/^\d{6}$/);

    const wrong = code === '000000' ? '111111' : '000000';
    const rejected = await post('verify-email', {
      email: profile.email,
      code: wrong,
    }).expect(400);
    expect(rejected.body.code).toBe('OTP_INVALID');
    expect(rejected.headers['set-cookie']).toBeUndefined();

    const res = await post('verify-email', {
      email: profile.email,
      code,
    }).expect(200);

    expect(res.body).toMatchObject({
      message: 'Email verified successfully.',
      data: {
        email: profile.email,
        province,
        city: 'Lubumbashi',
        status: 'ACTIVE',
      },
    });
    expect(res.body.data).not.toHaveProperty('provinceId');
    expect(res.body.data).not.toHaveProperty('passwordHash');
    expect(res.headers['cache-control']).toBe('no-store');

    const { access_token: access, refresh_token: refresh } = cookiesOf(res);
    expect(access.attributes).toEqual(
      expect.arrayContaining([
        'Path=/',
        'HttpOnly',
        'Secure',
        'SameSite=Strict',
      ]),
    );
    expect(refresh.attributes).toEqual(
      expect.arrayContaining([
        'Path=/api/v1/auth',
        'HttpOnly',
        'Secure',
        'SameSite=Strict',
      ]),
    );
    expect(res.text).not.toContain(access.value);
    expect(res.text).not.toContain(refresh.value);

    const jwt = new JwtService({});
    const claims = await jwt.verifyAsync<{
      sub: string;
      sid: string;
      typ: string;
    }>(access.value, { secret: process.env.JWT_ACCESS_SECRET });
    expect(claims).toMatchObject({ sub: users.rows[0].id, typ: 'access' });
    await expect(
      jwt.verifyAsync(refresh.value, {
        secret: process.env.JWT_REFRESH_SECRET,
      }),
    ).resolves.toMatchObject({ sid: claims.sid, typ: 'refresh' });

    const session = redis.store.get(`brightpath:auth:session:${claims.sid}`);
    expect(session).toBeDefined();
    expect(session).not.toContain(refresh.value);

    const again = await post('verify-email', { email: profile.email, code });
    expect(again.status).toBe(409);
    expect(again.headers['set-cookie']).toBeUndefined();

    // The access cookie now identifies the user on protected routes.
    const me = await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${access.value}`)
      .expect(200);
    expect(me.body).toMatchObject({
      message: 'User retrieved successfully.',
      data: { id: users.rows[0].id, email: profile.email, status: 'ACTIVE' },
    });
    expect(me.body.data).not.toHaveProperty('passwordHash');

    // The refresh token cannot stand in for the access token (its secret
    // differs; the typ check is covered in jwt-auth.guard.spec.ts).
    const swapped = await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${refresh.value}`)
      .expect(401);
    expect(swapped.body.code).toBe('UNAUTHENTICATED');
  });

  /** Registers and verifies the profile; returns its cookies and session id. */
  const signUp = async () => {
    await post('register', profile).expect(201);
    const res = await post('verify-email', {
      email: profile.email,
      code: lastCode(),
    }).expect(200);
    const { access_token: access, refresh_token: refresh } = cookiesOf(res);
    const { sid } = await new JwtService({}).verifyAsync<{ sid: string }>(
      access.value,
      { secret: process.env.JWT_ACCESS_SECRET },
    );
    return { access: access.value, refresh: refresh.value, sid };
  };

  const refreshWith = (refreshToken?: string) => {
    const req = request(app.getHttpServer()).post('/api/v1/auth/refresh');
    return refreshToken
      ? req.set('Cookie', `refresh_token=${refreshToken}`)
      : req;
  };

  it('signs a verified user in with the password, then the emailed code', async () => {
    await signUp();
    const credentials = { email: profile.email, password: profile.password };

    const wrong = await post('login', {
      ...credentials,
      password: 'Wr0ngPassword',
    }).expect(401);
    const unknown = await post('login', {
      ...credentials,
      email: 'nobody@example.com',
    }).expect(401);
    // Same answer, so the endpoint does not reveal which accounts exist.
    expect(unknown.body).toEqual(wrong.body);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');

    const emailsBefore = sentEmails.length;
    const sent = await post('login', {
      ...credentials,
      email: ' Victory.DEO@Example.com ',
    }).expect(200);
    expect(sent.body).toEqual({
      message: 'A sign-in code has been sent by email.',
    });
    expect(sent.headers['set-cookie']).toBeUndefined();
    expect(sentEmails).toHaveLength(emailsBefore + 1);
    expect(sentEmails.at(-1)?.to).toBe(profile.email);
    const code = lastCode();

    // A second code within the cooldown is refused.
    const tooSoon = await post('login', credentials).expect(429);
    expect(tooSoon.body.code).toBe('OTP_RESEND_TOO_SOON');

    const res = await post('verify-login', {
      email: profile.email,
      code,
    }).expect(200);
    expect(res.body).toMatchObject({
      message: 'Signed in successfully.',
      data: { email: profile.email, status: 'ACTIVE' },
    });
    expect(res.body.data).not.toHaveProperty('passwordHash');
    const { access_token: access } = cookiesOf(res);
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${access.value}`)
      .expect(200);

    // The code is single-use.
    const reused = await post('verify-login', {
      email: profile.email,
      code,
    }).expect(400);
    expect(reused.body.code).toBe('OTP_EXPIRED');
    expect(reused.headers['set-cookie']).toBeUndefined();
  });

  it('refuses to sign in before the email is verified, and keeps the codes apart', async () => {
    await post('register', profile).expect(201);
    const registrationCode = lastCode();

    const res = await post('login', {
      email: profile.email,
      password: profile.password,
    }).expect(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');

    // A registration code cannot open a session through verify-login.
    const rejected = await post('verify-login', {
      email: profile.email,
      code: registrationCode,
    }).expect(400);
    expect(rejected.body.code).toBe('OTP_INVALID');
  });

  it('answers 400 EMAIL_UNDELIVERABLE and keeps no user when the address is refused', async () => {
    const send = app.get(EmailService).send as ReturnType<typeof vi.fn>;
    send.mockRejectedValueOnce(
      new EmailRecipientRejectedError('validation_error'),
    );

    const res = await post('register', profile).expect(400);

    expect(res.body).toEqual({
      statusCode: 400,
      code: 'EMAIL_UNDELIVERABLE',
      message: 'This email address cannot receive emails, use another one',
    });
    expect(users.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: users.rows[0].id } }),
    );
  });

  it('refuses to register with an unknown province, and sends no email', async () => {
    const res = await post('register', {
      ...profile,
      provinceId: '019a6b1c-2d3e-7f40-8a51-000000000000',
    }).expect(400);

    expect(res.body).toEqual({
      statusCode: 400,
      code: 'PROVINCE_NOT_FOUND',
      message: 'Province not found',
    });
    expect(users.rows).toHaveLength(0);
    expect(sentEmails).toHaveLength(0);
  });

  it('rotates the refresh token and revokes the session when an old one is reused', async () => {
    const first = await signUp();
    const sessionKey = `brightpath:auth:session:${first.sid}`;

    const res = await refreshWith(first.refresh).expect(200);
    expect(res.body).toEqual({ message: 'Session refreshed successfully.' });
    expect(res.headers['cache-control']).toBe('no-store');
    const { access_token: access, refresh_token: refresh } = cookiesOf(res);
    expect(refresh.attributes).toEqual(
      expect.arrayContaining(['Path=/api/v1/auth', 'HttpOnly', 'Secure']),
    );
    expect(refresh.value).not.toBe(first.refresh);
    expect(res.text).not.toContain(refresh.value);

    // Same session, new tokens; the new access token works.
    const claims = await new JwtService({}).verifyAsync<{ sid: string }>(
      access.value,
      { secret: process.env.JWT_ACCESS_SECRET },
    );
    expect(claims.sid).toBe(first.sid);
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${access.value}`)
      .expect(200);

    // The rotated token is still usable once more...
    const second = cookiesOf(await refreshWith(refresh.value).expect(200));
    expect(redis.store.has(sessionKey)).toBe(true);

    // ...but replaying an old one kills the whole session.
    const replay = await refreshWith(first.refresh).expect(401);
    expect(replay.body).toEqual({
      statusCode: 401,
      code: 'REFRESH_TOKEN_INVALID',
      message: 'Session expired, please sign in again',
    });
    expect(replay.headers['set-cookie']).toBeUndefined();
    expect(redis.store.has(sessionKey)).toBe(false);

    // Including for whoever holds the latest token.
    const latest = await refreshWith(second.refresh_token.value).expect(401);
    expect(latest.body.code).toBe('REFRESH_TOKEN_INVALID');
  });

  it('refuses to refresh without the refresh cookie or with the access token', async () => {
    const { access } = await signUp();

    expect((await refreshWith().expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );
    expect((await refreshWith(access).expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );
  });

  it('refuses to refresh once the account is no longer active, and revokes the session', async () => {
    const { refresh, sid } = await signUp();
    users.rows[0].status = 'INACTIVE';

    expect((await refreshWith(refresh).expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );
    expect(redis.store.has(`brightpath:auth:session:${sid}`)).toBe(false);
  });

  it('resets a forgotten password in three steps, signs out everywhere and signs in here', async () => {
    const before = await signUp();
    const newPassword = 'N3wStr0ngPassword';

    // Step 1: same answer for an unknown email, and no email is sent.
    const emailsBefore = sentEmails.length;
    const unknown = await post('forgot-password', {
      email: 'nobody@example.com',
    }).expect(200);
    const known = await post('forgot-password', {
      email: ' Victory.DEO@Example.com ',
    }).expect(200);
    expect(known.body).toEqual(unknown.body);
    expect(known.body).toEqual({
      message:
        'If this email belongs to an active account, a reset code has been sent.',
    });
    // The code is emailed in the background, after the response.
    await vi.waitFor(() => expect(sentEmails).toHaveLength(emailsBefore + 1));
    expect(sentEmails.at(-1)?.to).toBe(profile.email);
    const code = lastCode();

    // Within the cooldown: still 200, but no new email.
    await post('forgot-password', { email: profile.email }).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentEmails).toHaveLength(emailsBefore + 1);

    // Step 2: the code is exchanged for the reset cookie.
    const verified = await post('verify-reset-code', {
      email: profile.email,
      code,
    }).expect(200);
    expect(verified.body).toEqual({
      message: 'Code verified. You can now choose a new password.',
    });
    const { password_reset_token: reset } = cookiesOf(verified);
    expect(reset.attributes).toEqual(
      expect.arrayContaining([
        'Path=/api/v1/auth/reset-password',
        'HttpOnly',
        'Secure',
        'SameSite=Strict',
      ]),
    );
    expect(verified.text).not.toContain(reset.value);
    // The code is single-use, and a used code looks like an unknown email.
    const reusedCode = await post('verify-reset-code', {
      email: profile.email,
      code,
    }).expect(400);
    const unknownEmail = await post('verify-reset-code', {
      email: 'nobody@example.com',
      code,
    }).expect(400);
    expect(reusedCode.body).toEqual(unknownEmail.body);
    expect(reusedCode.body.code).toBe('RESET_CODE_INVALID');

    // Step 3: a weak password is refused and keeps the token usable.
    const resetWith = (body: object) =>
      request(app.getHttpServer())
        .post('/api/v1/auth/reset-password')
        .set('Cookie', `password_reset_token=${reset.value}`)
        .send(body);
    const weak = await resetWith({ newPassword: 'weak' }).expect(400);
    expect(weak.body.code).toBe('VALIDATION_FAILED');

    const done = await resetWith({ newPassword }).expect(200);
    expect(done.body).toMatchObject({
      message: 'Password reset successfully. You are now signed in.',
      data: { email: profile.email, status: 'ACTIVE' },
    });
    expect(done.body.data).not.toHaveProperty('passwordHash');
    const afterReset = cookiesOf(done);
    expect(afterReset.password_reset_token.value).toBe('');
    expect(done.text).not.toContain(afterReset.access_token.value);
    expect(done.text).not.toContain(afterReset.refresh_token.value);

    // The new session works at once, and it is the user's only session.
    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${afterReset.access_token.value}`)
      .expect(200);
    await refreshWith(afterReset.refresh_token.value).expect(200);
    await vi.waitFor(() =>
      expect(sentEmails.at(-1)?.text).toContain(
        'password has just been changed',
      ),
    );

    // The token is single-use.
    const replay = await resetWith({ newPassword }).expect(401);
    expect(replay.body.code).toBe('RESET_TOKEN_INVALID');

    // The session opened before the reset is gone.
    expect(redis.store.has(`brightpath:auth:session:${before.sid}`)).toBe(
      false,
    );
    expect((await refreshWith(before.refresh).expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );

    // Only the new password signs in.
    const old = await post('login', {
      email: profile.email,
      password: profile.password,
    }).expect(401);
    expect(old.body.code).toBe('INVALID_CREDENTIALS');
    await post('login', { email: profile.email, password: newPassword }).expect(
      200,
    );
  });

  it('keeps a user signed in on one device: signing in elsewhere ends the old session', async () => {
    const first = await signUp();
    const me = (access: string) =>
      request(app.getHttpServer())
        .get('/api/v1/users/me')
        .set('Cookie', `access_token=${access}`);
    await me(first.access).expect(200);

    // Sign in on a second device.
    await post('login', {
      email: profile.email,
      password: profile.password,
    }).expect(200);
    const second = cookiesOf(
      await post('verify-login', {
        email: profile.email,
        code: lastCode(),
      }).expect(200),
    );

    // The first device is signed out at once, without waiting for its
    // access token to expire.
    const revoked = await me(first.access).expect(401);
    expect(revoked.body).toEqual({
      statusCode: 401,
      code: 'SESSION_REVOKED',
      message: 'Signed out: this account signed in on another device',
    });
    expect(redis.store.has(`brightpath:auth:session:${first.sid}`)).toBe(false);
    expect((await refreshWith(first.refresh).expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );

    // The second device keeps working, refresh included.
    await me(second.access_token.value).expect(200);
    const refreshed = cookiesOf(
      await refreshWith(second.refresh_token.value).expect(200),
    );
    await me(refreshed.access_token.value).expect(200);
  });

  it('signs out: both tokens stop working and the cookies are cleared', async () => {
    const { access, refresh, sid } = await signUp();
    const logout = (cookie?: string) => {
      const req = request(app.getHttpServer()).post('/api/v1/auth/logout');
      return cookie ? req.set('Cookie', cookie) : req;
    };

    const res = await logout(
      `access_token=${access}; refresh_token=${refresh}`,
    ).expect(200);
    const cleared = cookiesOf(res);
    expect(cleared.access_token.value).toBe('');
    expect(cleared.refresh_token.value).toBe('');
    expect(redis.store.has(`brightpath:auth:session:${sid}`)).toBe(false);

    const me = await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${access}`)
      .expect(401);
    expect(me.body.code).not.toBe('SESSION_REVOKED');
    expect((await refreshWith(refresh).expect(401)).body.code).toBe(
      'REFRESH_TOKEN_INVALID',
    );

    // Signing out again, or with no cookie, still succeeds.
    await logout(`refresh_token=${refresh}`).expect(200);
    await logout().expect(200);
  });

  it('does not sign out a newer session with an old token', async () => {
    const first = await signUp();
    await post('login', {
      email: profile.email,
      password: profile.password,
    }).expect(200);
    const second = cookiesOf(
      await post('verify-login', {
        email: profile.email,
        code: lastCode(),
      }).expect(200),
    );

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Cookie', `refresh_token=${first.refresh}`)
      .expect(200);

    await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .set('Cookie', `access_token=${second.access_token.value}`)
      .expect(200);
  });

  it('adopts a session opened before single sessions on its next refresh', async () => {
    const { access, refresh } = await signUp();
    const currentKey =
      'brightpath:auth:current-session:019a7d2e-4b1c-7a3f-9e2d-000000000001';
    const me = (token: string) =>
      request(app.getHttpServer())
        .get('/api/v1/users/me')
        .set('Cookie', `access_token=${token}`);
    // A session opened before the current-session key existed.
    redis.store.delete(currentKey);

    // Told to refresh, not signed out.
    expect((await me(access).expect(401)).body.code).toBe(
      'ACCESS_TOKEN_EXPIRED',
    );
    const refreshed = cookiesOf(await refreshWith(refresh).expect(200));
    await me(refreshed.access_token.value).expect(200);
    expect(redis.store.has(currentKey)).toBe(true);
  });

  it('ends the access tokens of a session whose refresh token was reused', async () => {
    const { refresh } = await signUp();
    const me = (token: string) =>
      request(app.getHttpServer())
        .get('/api/v1/users/me')
        .set('Cookie', `access_token=${token}`);
    const rotated = cookiesOf(await refreshWith(refresh).expect(200));
    await me(rotated.access_token.value).expect(200);

    // The old refresh token comes back: it was stolen.
    await refreshWith(refresh).expect(401);
    expect((await me(rotated.access_token.value).expect(401)).body.code).toBe(
      'ACCESS_TOKEN_EXPIRED',
    );
    await refreshWith(rotated.refresh_token.value).expect(401);
  });

  it("does not let another IP's failures stop a user from resetting", async () => {
    await signUp();
    const userId = users.rows[0].id;
    // Behind one load balancer: the client IP is the last X-Forwarded-For
    // entry.
    setTrustProxy(app as unknown as NestExpressApplication, 1);
    const from = (ip: string, path: string, body: object) =>
      request(app.getHttpServer())
        .post(`/api/v1/auth/${path}`)
        .set('X-Forwarded-For', ip)
        .send(body);
    const attacker = '198.51.100.9';
    const victim = '203.0.113.7';
    // The attacker has used up their daily guesses on this account.
    redis.store.set(
      `brightpath:auth:password-reset-otp-daily-attempts:${userId}:${otpClient(attacker)}`,
      '15',
    );

    const emailsBefore = sentEmails.length;
    await from(attacker, 'forgot-password', { email: profile.email }).expect(
      200,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentEmails).toHaveLength(emailsBefore);

    // The user, from their own address, still gets and uses a code.
    await from(victim, 'forgot-password', { email: profile.email }).expect(200);
    await vi.waitFor(() => expect(sentEmails).toHaveLength(emailsBefore + 1));
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';

    // A locked-out attacker's guess neither counts nor burns the code.
    await from(attacker, 'verify-reset-code', {
      email: profile.email,
      code: wrong,
    }).expect(400);
    await from(victim, 'verify-reset-code', {
      email: profile.email,
      code,
    }).expect(200);
  });

  it('refuses to reset without the cookie, and keeps the reset and sign-in codes apart', async () => {
    await signUp();

    const missing = await post('reset-password', {
      newPassword: 'N3wStr0ngPassword',
    }).expect(401);
    expect(missing.body.code).toBe('RESET_TOKEN_INVALID');

    // A sign-in code cannot be used as a reset code.
    await post('login', {
      email: profile.email,
      password: profile.password,
    }).expect(200);
    const rejected = await post('verify-reset-code', {
      email: profile.email,
      code: lastCode(),
    }).expect(400);
    expect(rejected.body.code).toBe('RESET_CODE_INVALID');
    expect(rejected.headers['set-cookie']).toBeUndefined();
  });

  it('GET /api/v1/users/me answers 401 without the access cookie', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/users/me')
      .expect(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });
});

describe('Swagger (e2e)', () => {
  it('documents cookie auth on protected routes only', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(fakePrisma([]))
      .overrideProvider(REDIS_CLIENT)
      .useValue(fakeRedis())
      .compile();
    const app = configureApp(moduleRef.createNestApplication());
    setupSwagger(app);
    await app.init();

    try {
      const { body: spec } = await request(app.getHttpServer())
        .get('/docs-json')
        .expect(200);

      expect(spec.components.securitySchemes.access_token).toEqual({
        type: 'apiKey',
        in: 'cookie',
        name: 'access_token',
        description: 'httpOnly cookie set when the user signs in.',
      });
      const cookieAuth = [{ access_token: [] }];
      expect(spec.paths['/api/v1/users/me'].get.security).toEqual(cookieAuth);
      expect(spec.paths['/api/v1/provinces'].post.security).toEqual(cookieAuth);
      expect(spec.paths['/api/v1/provinces'].get.security).toBeUndefined();
      expect(
        spec.paths['/api/v1/auth/verify-email'].post.security,
      ).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
