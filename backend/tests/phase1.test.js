import { spawn } from 'node:child_process';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { redactUri, validateEnv } from '../src/config/env.js';
import { getRedisClients } from '../src/config/redis.js';
import { startServer } from '../src/index.js';
import { validate } from '../src/middleware/validate.js';
import { AppError } from '../src/utils/AppError.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const backendRoot = resolve(testDir, '..');

function runEntryProcess(extraEnv, timeoutMs = 15000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['src/index.js'], {
      cwd: backendRoot,
      env: {
        ...process.env,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`Process timed out after ${timeoutMs}ms\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
    }, timeoutMs);

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

describe('Phase 1 — Environment Configuration & Redaction', () => {
  it('validates a complete environment configuration', () => {
    const parsed = validateEnv({
      NODE_ENV: 'development',
      PORT: '4000',
      INSTANCE_ID: 'instance-1',
      MONGO_URI: 'mongodb://127.0.0.1:27017/krikbuzz_live',
      REDIS_URL: 'redis://127.0.0.1:6379',
      JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
      JWT_EXPIRES_IN: '24h',
    });

    expect(parsed).toEqual({
      nodeEnv: 'development',
      port: 4000,
      instanceId: 'instance-1',
      mongoUri: 'mongodb://127.0.0.1:27017/krikbuzz_live',
      redisUrl: 'redis://127.0.0.1:6379',
      jwtSecret: 'test-jwt-secret-at-least-16-chars',
      jwtExpiresIn: '24h',
    });
  });

  it('rejects missing or invalid MONGO_URI and REDIS_URL', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'development',
        PORT: '4000',
        INSTANCE_ID: 'instance-1',
        MONGO_URI: '',
        REDIS_URL: 'http://localhost:6379',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('redacts credentials in connection URIs', () => {
    expect(redactUri('mongodb://admin:s3cr3t@db.example.com:27017/app')).toBe(
      'mongodb://***:***@db.example.com:27017/app',
    );
    expect(redactUri('redis://default:pw@cache.example.com:6379')).toBe(
      'redis://***:***@cache.example.com:6379',
    );
  });
});

describe('Phase 1 — Health, 404, Validation & Error Handling', () => {
  it('GET /api/health returns {"status":"ok"} when MongoDB and Redis are up', async () => {
    const app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /api/health returns 503 with dependency status when MongoDB or Redis is down', async () => {
    const appDbDown = createApp({
      healthDependencies: {
        checkDBHealth: async () => false,
        checkRedisHealth: async () => true,
      },
    });

    const dbDownRes = await request(appDbDown).get('/api/health');
    expect(dbDownRes.status).toBe(503);
    expect(dbDownRes.body).toEqual({
      status: 'degraded',
      dependencies: { mongodb: 'down', redis: 'up' },
    });

    const appRedisDown = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => false,
      },
    });

    const redisDownRes = await request(appRedisDown).get('/api/health');
    expect(redisDownRes.status).toBe(503);
    expect(redisDownRes.body).toEqual({
      status: 'degraded',
      dependencies: { mongodb: 'up', redis: 'down' },
    });
  });

  it('returns HTTP 404 with consistent JSON error for unknown routes', async () => {
    const app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });

    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: 'Route GET /api/does-not-exist not found',
      },
    });
  });

  it('returns HTTP 400 for malformed JSON payloads', async () => {
    const app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });

    const res = await request(app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
      },
    });
  });

  it('validates request data via reusable middleware and returns structured 400 errors', async () => {
    const schema = {
      body: z.object({
        over: z.number().int().min(1),
        bucket: z.enum(['0-5', '6-10', '11+']),
      }),
    };

    const app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
      configureExtraRoutes(expressApp) {
        expressApp.post('/api/_test-validate', validate(schema), (req, res) => {
          res.status(200).json({ ok: true, data: req.validated.body });
        });
        expressApp.get('/api/_test-boom', () => {
          throw new Error('sensitive internal detail');
        });
        expressApp.get('/api/_test-app-error', () => {
          throw AppError.badRequest('Explicit bad request');
        });
      },
    });

    const invalidRes = await request(app)
      .post('/api/_test-validate')
      .send({ over: 0, bucket: 'invalid' });

    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.error.code).toBe('VALIDATION_ERROR');
    expect(invalidRes.body.error.details.length).toBeGreaterThanOrEqual(2);

    const validRes = await request(app)
      .post('/api/_test-validate')
      .send({ over: 5, bucket: '6-10' });

    expect(validRes.status).toBe(200);
    expect(validRes.body).toEqual({ ok: true, data: { over: 5, bucket: '6-10' } });

    const boomRes = await request(app).get('/api/_test-boom');
    expect(boomRes.status).toBe(500);
    expect(boomRes.body).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal error occurred',
      },
    });
    expect(JSON.stringify(boomRes.body)).not.toContain('sensitive internal detail');

    const appErrRes = await request(app).get('/api/_test-app-error');
    expect(appErrRes.status).toBe(400);
    expect(appErrRes.body).toEqual({
      error: {
        code: 'BAD_REQUEST',
        message: 'Explicit bad request',
      },
    });
  });
});

describe('Phase 1 — Startup Failure Handling', () => {
  it('fails cleanly when MongoDB connection fails (never starts HTTP server)', async () => {
    const result = await runEntryProcess({
      PORT: '4099',
      MONGO_URI: 'mongodb://127.0.0.1:27999/krikbuzz_test',
      REDIS_URL: 'redis://127.0.0.1:6379',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[Startup] Initialization failed: MongoDB connection failed');
    expect(result.stdout).not.toContain('Server listening');
  }, 15000);

  it('fails cleanly when Redis connection fails (cleans up MongoDB and never starts HTTP server)', async () => {
    const result = await runEntryProcess({
      PORT: '4099',
      MONGO_URI: 'mongodb://127.0.0.1:27017/krikbuzz_test',
      REDIS_URL: 'redis://127.0.0.1:6399',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[Startup] Initialization failed: Redis connection failed');
    expect(result.stdout).not.toContain('Server listening');
  }, 15000);

  it('starts HTTP server when MongoDB and Redis are reachable, serves /api/health, and shuts down gracefully', async () => {
    let quitCount = 0;
    const respServer = net.createServer((socket) => {
      socket.on('error', () => {});
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (buffer.includes('\r\n')) {
          if (buffer.startsWith('*')) {
            const lines = buffer.split('\r\n');
            const argCount = Number.parseInt(lines[0].slice(1), 10);
            const neededLines = 1 + argCount * 2;
            if (lines.length < neededLines + 1) break;

            const cmd = (lines[2] || '').toUpperCase();
            const consumed = lines.slice(0, neededLines).join('\r\n') + '\r\n';
            buffer = buffer.slice(consumed.length);

            if (cmd === 'HELLO') {
              socket.write('*4\r\n$6\r\nserver\r\n$5\r\nredis\r\n$5\r\nproto\r\n:2\r\n');
            } else if (cmd === 'PING') {
              socket.write('+PONG\r\n');
            } else if (cmd === 'QUIT') {
              quitCount += 1;
              socket.write('+OK\r\n');
              socket.end();
            } else {
              socket.write('+OK\r\n');
            }
          } else {
            const idx = buffer.indexOf('\r\n');
            const cmd = buffer.slice(0, idx).trim().toUpperCase();
            buffer = buffer.slice(idx + 2);
            if (cmd === 'PING') socket.write('+PONG\r\n');
            else if (cmd === 'QUIT') {
              quitCount += 1;
              socket.write('+OK\r\n');
              socket.end();
            } else socket.write('+OK\r\n');
          }
        }
      });
    });

    await new Promise((resolveListen) => respServer.listen(0, '127.0.0.1', resolveListen));
    const redisPort = respServer.address().port;

    const prevEnv = {
      PORT: process.env.PORT,
      MONGO_URI: process.env.MONGO_URI,
      REDIS_URL: process.env.REDIS_URL,
      NODE_ENV: process.env.NODE_ENV,
      INSTANCE_ID: process.env.INSTANCE_ID,
      JWT_SECRET: process.env.JWT_SECRET,
      JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN,
      SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED,
      AI_PROVIDER: process.env.AI_PROVIDER,
    };

    let instance;
    try {
      process.env.NODE_ENV = 'test';
      process.env.PORT = '4098';
      process.env.INSTANCE_ID = 'test-instance';
      process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_test';
      process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
      process.env.JWT_SECRET = 'test-jwt-secret-at-least-16-chars';
      process.env.JWT_EXPIRES_IN = '24h';
      process.env.SIMULATOR_ENABLED = 'false';
      process.env.AI_PROVIDER = 'disabled';

      instance = await startServer({ attachSignalHandlers: false });
      expect(instance.port).toBe(4098);
      expect(mongoose.connection.readyState).toBe(1);
      expect(getRedisClients().pub?.isReady).toBe(true);
      expect(getRedisClients().sub?.isReady).toBe(true);

      const healthRes = await fetch('http://127.0.0.1:4098/api/health');
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: 'ok' });

      const missingRes = await fetch('http://127.0.0.1:4098/api/unknown');
      expect(missingRes.status).toBe(404);

      await instance.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
      expect(mongoose.connection.readyState).toBe(0);
      expect(getRedisClients().pub).toBeNull();
      expect(getRedisClients().sub).toBeNull();
      expect(quitCount).toBe(2);
    } finally {
      Object.assign(process.env, prevEnv);
      await new Promise((resolveClose) => respServer.close(resolveClose));
    }
  }, 15000);
});
