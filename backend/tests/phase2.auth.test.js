import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { getJwtConfig } from '../src/config/env.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { authorizeRoles } from '../src/middleware/authorizeRoles.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';

const TEST_JWT_SECRET = 'phase2-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase2_test';

function buildTestApp() {
  return createApp({
    healthDependencies: {
      checkDBHealth: async () => true,
      checkRedisHealth: async () => true,
    },
    configureExtraRoutes(app) {
      app.get('/api/_test/protected', authenticate, (req, res) => {
        res.status(200).json({ user: req.user });
      });

      app.post(
        '/api/_test/admin-only',
        authenticate,
        authorizeRoles('admin'),
        (req, res) => {
          res.status(200).json({ ok: true, user: req.user });
        },
      );

      app.get('/api/_test/role-without-auth', authorizeRoles('admin'), (_req, res) => {
        res.status(200).json({ ok: true });
      });
    },
  });
}

describe('Phase 2 — Authentication & Authorization', () => {
  let app;
  let prevJwtSecret;
  let prevJwtExpiresIn;

  beforeAll(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await User.init();
    app = buildTestApp();
  });

  beforeEach(async () => {
    await User.deleteMany({});
  });

  afterAll(async () => {
    await User.deleteMany({});
    await disconnectDB();

    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;

    if (prevJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = prevJwtExpiresIn;
  });

  it('requires JWT_SECRET without an insecure fallback', () => {
    expect(() => getJwtConfig({ JWT_SECRET: '', JWT_EXPIRES_IN: '24h' })).toThrow(
      /Invalid JWT configuration/,
    );
    expect(() => getJwtConfig({ JWT_SECRET: 'short', JWT_EXPIRES_IN: '24h' })).toThrow(
      /Invalid JWT configuration/,
    );
  });

  it('registers a new user on POST /api/auth/signup, hashes password, and omits passwordHash', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      name: '  Aman Mishra  ',
      email: '  AMAN@Example.COM ',
      password: 'StrongPassword123',
    });

    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toEqual({
      id: expect.any(String),
      name: 'Aman Mishra',
      email: 'aman@example.com',
      role: 'fan',
    });
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('StrongPassword123');

    const stored = await User.findOne({ email: 'aman@example.com' }).select('+passwordHash');
    expect(stored).not.toBeNull();
    expect(stored.passwordHash).not.toBe('StrongPassword123');
    expect(stored.passwordHash.startsWith('$2b$')).toBe(true);
    expect(await bcrypt.compare('StrongPassword123', stored.passwordHash)).toBe(true);
    expect(stored.toJSON().passwordHash).toBeUndefined();
  });

  it('ignores client-supplied admin role during signup and assigns fan', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      name: 'Attacker',
      email: 'attacker@example.com',
      password: 'StrongPassword123',
      role: 'admin',
    });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('fan');

    const stored = await User.findOne({ email: 'attacker@example.com' });
    expect(stored.role).toBe('fan');
  });

  it('rejects duplicate email registration with HTTP 409', async () => {
    await request(app).post('/api/auth/signup').send({
      name: 'Aman',
      email: 'aman@example.com',
      password: 'StrongPassword123',
    });

    const dupRes = await request(app).post('/api/auth/signup').send({
      name: 'Aman Duplicate',
      email: '  AMAN@example.com ',
      password: 'AnotherPassword123',
    });

    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');
  });

  it('rejects invalid signup data with HTTP 400 validation error', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      name: 'A',
      email: 'not-an-email',
      password: '123',
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.length).toBe(3);
  });

  it('authenticates an existing user on POST /api/auth/login and issues signed JWT', async () => {
    await request(app).post('/api/auth/signup').send({
      name: 'Aman',
      email: 'aman@example.com',
      password: 'StrongPassword123',
    });

    const res = await request(app).post('/api/auth/login').send({
      email: '  AMAN@example.com ',
      password: 'StrongPassword123',
    });

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toEqual({
      id: expect.any(String),
      name: 'Aman',
      email: 'aman@example.com',
      role: 'fan',
    });
    expect(res.body.user.passwordHash).toBeUndefined();

    const decoded = jwt.verify(res.body.token, TEST_JWT_SECRET);
    expect(decoded.sub).toBe(res.body.user.id);
    expect(decoded.role).toBe('fan');
    expect(decoded.exp).toBeGreaterThan(decoded.iat);
  });

  it('rejects invalid login credentials identically for wrong email vs wrong password', async () => {
    await request(app).post('/api/auth/signup').send({
      name: 'Aman',
      email: 'aman@example.com',
      password: 'StrongPassword123',
    });

    const wrongPassRes = await request(app).post('/api/auth/login').send({
      email: 'aman@example.com',
      password: 'WrongPassword123',
    });

    const wrongEmailRes = await request(app).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'StrongPassword123',
    });

    expect(wrongPassRes.status).toBe(401);
    expect(wrongEmailRes.status).toBe(401);
    expect(wrongPassRes.body).toEqual({
      error: {
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      },
    });
    expect(wrongEmailRes.body).toEqual(wrongPassRes.body);
  });

  it('rejects missing, malformed, invalid, and expired Bearer tokens with HTTP 401', async () => {
    const missingRes = await request(app).get('/api/_test/protected');
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe('UNAUTHORIZED');

    const malformedRes = await request(app)
      .get('/api/_test/protected')
      .set('Authorization', 'Basic abc123');
    expect(malformedRes.status).toBe(401);
    expect(malformedRes.body.error.code).toBe('UNAUTHORIZED');

    const emptyBearerRes = await request(app)
      .get('/api/_test/protected')
      .set('Authorization', 'Bearer   ');
    expect(emptyBearerRes.status).toBe(401);
    expect(emptyBearerRes.body.error.code).toBe('UNAUTHORIZED');

    const badSigToken = jwt.sign({ sub: '123', role: 'fan' }, 'wrong-secret-key-for-test');
    const invalidRes = await request(app)
      .get('/api/_test/protected')
      .set('Authorization', `Bearer ${badSigToken}`);
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.body.error.code).toBe('INVALID_TOKEN');

    const expiredToken = jwt.sign({ sub: '123', role: 'fan' }, TEST_JWT_SECRET, {
      expiresIn: '-1s',
    });
    const expiredRes = await request(app)
      .get('/api/_test/protected')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('attaches authenticated user info on valid JWT requests', async () => {
    const signupRes = await request(app).post('/api/auth/signup').send({
      name: 'Fan User',
      email: 'fan@example.com',
      password: 'StrongPassword123',
    });

    const res = await request(app)
      .get('/api/_test/protected')
      .set('Authorization', `Bearer ${signupRes.body.token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({
      id: signupRes.body.user.id,
      email: 'fan@example.com',
      name: 'Fan User',
      role: 'fan',
    });
  });

  it('denies fan access to admin-only route with HTTP 403 and allows admin access', async () => {
    const fanRes = await request(app).post('/api/auth/signup').send({
      name: 'Regular Fan',
      email: 'regularfan@example.com',
      password: 'StrongPassword123',
    });

    const deniedRes = await request(app)
      .post('/api/_test/admin-only')
      .set('Authorization', `Bearer ${fanRes.body.token}`);

    expect(deniedRes.status).toBe(403);
    expect(deniedRes.body.error.code).toBe('FORBIDDEN');

    const adminHash = await bcrypt.hash('AdminPassword123', 12);
    const adminUser = await User.create({
      name: 'Match Admin',
      email: 'admin@example.com',
      passwordHash: adminHash,
      role: 'admin',
    });
    const adminToken = signAuthToken(adminUser);

    const allowedRes = await request(app)
      .post('/api/_test/admin-only')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(allowedRes.status).toBe(200);
    expect(allowedRes.body).toEqual({
      ok: true,
      user: {
        id: adminUser._id.toString(),
        email: 'admin@example.com',
        name: 'Match Admin',
        role: 'admin',
      },
    });
  });

  it('returns HTTP 401 when authorizeRoles runs without prior authentication', async () => {
    const res = await request(app).get('/api/_test/role-without-auth');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});
