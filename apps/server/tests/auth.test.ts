import { compare } from 'bcryptjs';
import { count, eq } from 'drizzle-orm';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { matches, users } from '../src/db/schema.js';
import {
  DEMO_ADMIN_ACCOUNT,
  DEMO_FAN_ACCOUNT,
  seedDemoMatch,
  seedDemoUsers,
} from '../src/db/seed.js';
import { env } from '../src/env.js';
import {
  createRequireAuth,
  getAuthUser,
  requireRole,
} from '../src/modules/auth/auth.middleware.js';
import { createAuthService } from '../src/modules/auth/auth.service.js';
import { createAuthRouter } from '../src/modules/auth/auth.routes.js';
import { createSlidingWindowRateLimiter } from '../src/http/rate-limit.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createTestApp() {
  return createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
  });
}

function expectErrorEnvelope(body: unknown, requestId: string, code: string, error: string): void {
  expect(body).toEqual({ error, code, requestId });
  expect(Object.keys(body as Record<string, unknown>).sort()).toEqual([
    'code',
    'error',
    'requestId',
  ]);
}

async function countUsers(): Promise<number> {
  const rows = await db.select({ value: count() }).from(users);
  return rows[0]?.value ?? 0;
}

async function countMatches(): Promise<number> {
  const rows = await db.select({ value: count() }).from(matches);
  return rows[0]?.value ?? 0;
}

describe('auth', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('signs up a fan with a normalized email, hashed password and public user shape', async () => {
    const app = createTestApp();
    const response = await request(app)
      .post('/api/auth/signup')
      .send({
        email: '  Fan.User@Example.COM  ',
        password: 'CorrectHorse1!',
        name: '  Test Fan  ',
      })
      .expect(201);

    expect(response.body).toEqual({
      token: expect.any(String),
      user: {
        id: expect.stringMatching(UUID_PATTERN),
        email: 'fan.user@example.com',
        name: 'Test Fan',
        role: 'fan',
      },
    });
    expect(Object.keys(response.body).sort()).toEqual(['token', 'user']);
    expect(Object.keys(response.body.user).sort()).toEqual(['email', 'id', 'name', 'role']);
    expect(typeof response.body.token).toBe('string');
    expect(JSON.stringify(response.body)).not.toContain('passwordHash');
    expect(JSON.stringify(response.body)).not.toContain('CorrectHorse1!');

    const [stored] = await db.select().from(users).where(eq(users.email, 'fan.user@example.com'));
    expect(stored).toBeDefined();
    expect(stored?.passwordHash).not.toBe('CorrectHorse1!');
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(await compare('CorrectHorse1!', stored?.passwordHash ?? '')).toBe(true);

    const decoded = jwt.decode(response.body.token, { complete: true });
    expect(decoded?.header.alg).toBe('HS256');
    expect(decoded?.payload).toMatchObject({ sub: response.body.user.id });
    const payload = decoded?.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'sub']);
    expect(typeof payload.sub).toBe('string');
    expect(typeof payload.iat).toBe('number');
    expect(typeof payload.exp).toBe('number');

    const me = await request(app)
      .get('/api/auth/me')
      .set('authorization', `Bearer ${response.body.token}`)
      .expect(200);

    expect(me.body).toEqual({ user: response.body.user });
  });

  it('rejects invalid signup bodies and extra fields including role', async () => {
    const app = createTestApp();
    const valid = {
      email: 'valid@example.com',
      password: 'Password123!',
      name: 'Valid Name',
    };
    const invalidBodies: Array<Record<string, unknown>> = [
      { ...valid, email: 'not-an-email' },
      { ...valid, password: '1234567' },
      { ...valid, password: 'a'.repeat(73) },
      { ...valid, name: '   ' },
      { ...valid, name: 'a'.repeat(81) },
      { email: valid.email, password: valid.password },
      { ...valid, role: 'admin' },
      { ...valid, extra: true },
    ];

    for (const body of invalidBodies) {
      const response = await request(app)
        .post('/api/auth/signup')
        .set('x-request-id', 'invalid-signup-request')
        .send(body)
        .expect(400);

      expectErrorEnvelope(
        response.body,
        'invalid-signup-request',
        'INVALID_BODY',
        'Invalid request body',
      );
    }

    expect(await countUsers()).toBe(0);
  });

  it('accepts signup validation boundaries', async () => {
    const app = createTestApp();

    const minResponse = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'min@example.com',
        password: 'a'.repeat(8),
        name: 'a'.repeat(80),
      })
      .expect(201);

    expect(minResponse.body.user).toMatchObject({
      email: 'min@example.com',
      name: 'a'.repeat(80),
      role: 'fan',
    });

    const maxResponse = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'max@example.com',
        password: 'b'.repeat(72),
        name: 'b',
      })
      .expect(201);

    expect(maxResponse.body.user).toMatchObject({
      email: 'max@example.com',
      name: 'b',
      role: 'fan',
    });
  });

  it('rejects duplicate emails case-insensitively through the database unique error', async () => {
    const app = createTestApp();

    await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'Duplicate@Example.com',
        password: 'Password123!',
        name: 'First User',
      })
      .expect(201);

    const response = await request(app)
      .post('/api/auth/signup')
      .set('x-request-id', 'duplicate-email-request')
      .send({
        email: '  duplicate@example.com ',
        password: 'Password456!',
        name: 'Second User',
      })
      .expect(409);

    expectErrorEnvelope(
      response.body,
      'duplicate-email-request',
      'EMAIL_TAKEN',
      'Email already registered',
    );
    expect(await countUsers()).toBe(1);
  });

  it('logs in with normalized email and returns identical errors for unknown email and wrong password', async () => {
    const app = createTestApp();

    await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'login@example.com',
        password: 'LoginPassword1!',
        name: 'Login User',
      })
      .expect(201);

    const login = await request(app)
      .post('/api/auth/login')
      .send({
        email: '  LOGIN@Example.COM ',
        password: 'LoginPassword1!',
      })
      .expect(200);

    expect(login.body).toEqual({
      token: expect.any(String),
      user: {
        id: expect.stringMatching(UUID_PATTERN),
        email: 'login@example.com',
        name: 'Login User',
        role: 'fan',
      },
    });

    const unknownEmail = await request(app)
      .post('/api/auth/login')
      .set('x-request-id', 'same-login-error-id')
      .send({ email: 'unknown@example.com', password: 'LoginPassword1!' })
      .expect(401);

    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .set('x-request-id', 'same-login-error-id')
      .send({ email: 'login@example.com', password: 'WrongPassword1!' })
      .expect(401);

    expect(unknownEmail.body).toEqual(wrongPassword.body);
    expectErrorEnvelope(
      unknownEmail.body,
      'same-login-error-id',
      'INVALID_CREDENTIALS',
      'Invalid email or password',
    );
  });

  it('rate limits login and signup attempts with Retry-After', async () => {
    const loginLimiter = createSlidingWindowRateLimiter({ max: 2, windowMs: 60_000 });
    const signupLimiter = createSlidingWindowRateLimiter({ max: 1, windowMs: 60_000 });
    const authService = createAuthService(db);
    const app = createApp({
      corsOrigin: TEST_CORS_ORIGIN,
      readinessProbe: async () => true,
      authRouter: createAuthRouter({
        authService,
        loginRateLimiter: loginLimiter,
        signupRateLimiter: signupLimiter,
      }),
    });

    await request(app)
      .post('/api/auth/login')
      .send({ email: 'limit-login@example.com', password: 'WrongPassword1!' })
      .expect(401);
    await request(app)
      .post('/api/auth/login')
      .send({ email: 'limit-login@example.com', password: 'WrongPassword1!' })
      .expect(401);
    const limitedLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'limit-login@example.com', password: 'WrongPassword1!' })
      .expect(429);
    expect(limitedLogin.headers['retry-after']).toBeTruthy();
    expect(limitedLogin.body.code).toBe('RATE_LIMITED');

    await request(app)
      .post('/api/auth/signup')
      .send({ email: 'limit-signup@example.com', password: 'Password123!', name: 'Limit Fan' })
      .expect(201);
    const limitedSignup = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'limit-signup@example.com', password: 'Password123!', name: 'Limit Fan' })
      .expect(429);
    expect(limitedSignup.headers['retry-after']).toBeTruthy();
    expect(limitedSignup.body.code).toBe('RATE_LIMITED');
  });

  it('rejects invalid login bodies and extra fields', async () => {
    const app = createTestApp();
    const valid = { email: 'login@example.com', password: 'LoginPassword1!' };

    for (const body of [
      { ...valid, email: 'bad-email' },
      { ...valid, password: '' },
      { ...valid, password: 'a'.repeat(73) },
      { ...valid, role: 'admin' },
      { email: valid.email },
    ]) {
      const response = await request(app)
        .post('/api/auth/login')
        .set('x-request-id', 'invalid-login-request')
        .send(body)
        .expect(400);

      expectErrorEnvelope(
        response.body,
        'invalid-login-request',
        'INVALID_BODY',
        'Invalid request body',
      );
    }
  });

  it('rejects missing, malformed, invalid and expired tokens on /me', async () => {
    const app = createTestApp();
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'me@example.com',
        password: 'MePassword1!',
        name: 'Me User',
      })
      .expect(201);

    const userId = signup.body.user.id as string;
    const expiredToken = jwt.sign({ sub: userId }, env.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: -10,
    });
    const wrongSecretToken = jwt.sign(
      { sub: userId },
      'another-test-secret-that-is-at-least-32-chars',
      {
        algorithm: 'HS256',
        expiresIn: '1h',
      },
    );

    const cases: Array<Record<string, string>> = [
      {},
      { authorization: 'Basic abc123' },
      { authorization: 'Bearer' },
      { authorization: 'Bearer not-a-jwt' },
      { authorization: `Bearer ${expiredToken}` },
      { authorization: `Bearer ${wrongSecretToken}` },
    ];

    for (const headers of cases) {
      const pending = request(app).get('/api/auth/me').set('x-request-id', 'me-auth-failure');
      for (const [name, value] of Object.entries(headers)) {
        pending.set(name, value);
      }
      const response = await pending.expect(401);

      expectErrorEnvelope(response.body, 'me-auth-failure', 'UNAUTHORIZED', 'Unauthorized');
    }
  });

  it('enforces roles from the database on every request and rejects deleted-user tokens', async () => {
    const app = createTestApp();
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({
        email: 'fan@example.com',
        password: 'FanPassword1!',
        name: 'Fan User',
      })
      .expect(201);

    const token = signup.body.token as string;
    const userId = signup.body.user.id as string;
    const authService = createAuthService(db);
    const roleRouter = Router();

    roleRouter.get(
      '/admin-only',
      createRequireAuth(authService),
      requireRole('admin'),
      (_req, res) => {
        res.status(200).json({ user: getAuthUser(res) });
      },
    );

    const roleApp = createApp({
      corsOrigin: TEST_CORS_ORIGIN,
      readinessProbe: async () => true,
      authRouter: roleRouter,
    });

    const denied = await request(roleApp)
      .get('/api/auth/admin-only')
      .set('authorization', `Bearer ${token}`)
      .set('x-request-id', 'role-denied')
      .expect(403);

    expectErrorEnvelope(denied.body, 'role-denied', 'FORBIDDEN', 'Forbidden');

    const tokenWithAdminRoleClaim = jwt.sign({ sub: userId, role: 'admin' }, env.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });

    await request(roleApp)
      .get('/api/auth/admin-only')
      .set('authorization', `Bearer ${tokenWithAdminRoleClaim}`)
      .expect(403);

    await db.update(users).set({ role: 'admin' }).where(eq(users.id, userId));

    const allowed = await request(roleApp)
      .get('/api/auth/admin-only')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(allowed.body.user).toEqual({ ...signup.body.user, role: 'admin' });

    await db.delete(users).where(eq(users.id, userId));

    const deletedUserResponse = await request(roleApp)
      .get('/api/auth/admin-only')
      .set('authorization', `Bearer ${token}`)
      .set('x-request-id', 'deleted-user-token')
      .expect(401);

    expectErrorEnvelope(
      deletedUserResponse.body,
      'deleted-user-token',
      'UNAUTHORIZED',
      'Unauthorized',
    );
  });

  it('seeds demo users idempotently and their credentials can log in', async () => {
    const app = createTestApp();

    await seedDemoMatch(db);
    await seedDemoUsers(db);
    await seedDemoMatch(db);
    await seedDemoUsers(db);

    expect(await countMatches()).toBe(1);
    expect(await countUsers()).toBe(2);

    const seeded = await db
      .select({
        email: users.email,
        name: users.name,
        role: users.role,
        passwordHash: users.passwordHash,
      })
      .from(users);
    expect(seeded.map((user) => user.email).sort()).toEqual([
      'admin@demo.krikbuzz',
      'fan@demo.krikbuzz',
    ]);
    expect(seeded.find((user) => user.email === DEMO_ADMIN_ACCOUNT.email)).toMatchObject({
      name: DEMO_ADMIN_ACCOUNT.name,
      role: 'admin',
    });
    expect(seeded.find((user) => user.email === DEMO_FAN_ACCOUNT.email)).toMatchObject({
      name: DEMO_FAN_ACCOUNT.name,
      role: 'fan',
    });

    await db
      .update(users)
      .set({ name: 'Changed Name', role: 'fan', passwordHash: 'broken-hash' })
      .where(eq(users.email, DEMO_ADMIN_ACCOUNT.email));

    await seedDemoUsers(db);

    expect(await countUsers()).toBe(2);
    const [reseededAdmin] = await db
      .select()
      .from(users)
      .where(eq(users.email, DEMO_ADMIN_ACCOUNT.email));
    expect(reseededAdmin).toMatchObject({
      email: DEMO_ADMIN_ACCOUNT.email,
      name: DEMO_ADMIN_ACCOUNT.name,
      role: 'admin',
    });
    expect(await compare(DEMO_ADMIN_ACCOUNT.password, reseededAdmin?.passwordHash ?? '')).toBe(
      true,
    );

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: DEMO_ADMIN_ACCOUNT.email.toUpperCase(),
        password: DEMO_ADMIN_ACCOUNT.password,
      })
      .expect(200);
    expect(adminLogin.body.user).toMatchObject({
      email: DEMO_ADMIN_ACCOUNT.email,
      name: DEMO_ADMIN_ACCOUNT.name,
      role: 'admin',
    });

    const fanLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: DEMO_FAN_ACCOUNT.email, password: DEMO_FAN_ACCOUNT.password })
      .expect(200);
    expect(fanLogin.body.user).toMatchObject({
      email: DEMO_FAN_ACCOUNT.email,
      name: DEMO_FAN_ACCOUNT.name,
      role: 'fan',
    });
  });
});
