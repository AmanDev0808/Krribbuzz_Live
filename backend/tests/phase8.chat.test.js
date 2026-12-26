import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import bcrypt from 'bcrypt';
import { createClient } from 'redis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { getModerationConfig } from '../src/config/env.js';
import { Ball } from '../src/models/Ball.js';
import { CHAT_MAX_LENGTH, ChatMessage } from '../src/models/ChatMessage.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import {
  createChatRateLimiter,
  SLIDING_WINDOW_RATE_LIMIT_LUA,
} from '../src/services/chatRateLimiter.js';
import {
  configureChatDefaults,
  resetChatDefaults,
  submitChatMessage,
} from '../src/services/chatService.js';
import { getMatchChannel } from '../src/services/eventContracts.js';
import { recordDelivery } from '../src/services/matchService.js';
import { createMatchSubscriptionManager } from '../src/services/matchSubscriptionManager.js';
import {
  createGeminiModerationProvider,
  createModerationService,
  createOpenAIModerationProvider,
} from '../src/services/moderationService.js';
import { createOutboxPublisher } from '../src/services/outboxPublisher.js';
import { createWebSocketService } from '../src/services/wsService.js';

const TEST_JWT_SECRET = 'phase8-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase8_test';

/**
 * In-memory Redis mock supporting Pub/Sub and the atomic Lua sliding-window sorted set script.
 */
function createMockRedisChatBus() {
  const listeners = new Map();
  const zsets = new Map();
  let ready = true;
  let nowOffsetMs = 0;

  function now() {
    return Date.now() + nowOffsetMs;
  }

  const pub = {
    get isReady() {
      return ready;
    },
    async publish(channel, message) {
      if (!ready) throw new Error('Redis disconnected');
      const subs = listeners.get(channel) || new Set();
      for (const fn of subs) fn(message, channel);
      return subs.size;
    },
    async eval(script, { keys = [], arguments: args = [] } = {}) {
      if (!ready) throw new Error('Redis disconnected');
      if (script !== SLIDING_WINDOW_RATE_LIMIT_LUA) {
        throw new Error('Unsupported Lua script in mock');
      }

      const key = keys[0];
      const ts = Number(args[0]);
      const windowMs = Number(args[1]);
      const limit = Number(args[2]);
      const member = String(args[3]);

      let entries = zsets.get(key) || [];
      entries = entries.filter((e) => e.score > ts - windowMs);

      if (entries.length >= limit) {
        entries.sort((a, b) => a.score - b.score);
        const oldestScore = entries[0]?.score ?? ts;
        const retryAfterMs = Math.max(1, Math.floor(oldestScore + windowMs - ts));
        zsets.set(key, entries);
        return [0, entries.length, retryAfterMs];
      }

      entries.push({ score: ts, member });
      zsets.set(key, entries);
      return [1, entries.length, 0];
    },
  };

  const sub = Object.assign(new EventEmitter(), {
    get isReady() {
      return ready;
    },
    get isOpen() {
      return ready;
    },
    async subscribe(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
    },
    async unsubscribe(channel, fn) {
      const set = listeners.get(channel);
      if (!set) return;
      if (fn) set.delete(fn);
      else set.clear();
      if (set.size === 0) listeners.delete(channel);
    },
  });

  return {
    pub,
    sub,
    now,
    setReady(val) {
      ready = val;
    },
    advanceTime(ms) {
      nowOffsetMs += ms;
    },
  };
}

function startInProcessRespPubSubServer() {
  const channelSubscribers = new Map();
  const activeSockets = new Set();

  function encodeBulk(str) {
    return `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.subscribedCount = 0;
    socket.on('error', () => {});
    socket.on('close', () => {
      activeSockets.delete(socket);
      for (const [ch, subs] of channelSubscribers.entries()) {
        subs.delete(socket);
        if (subs.size === 0) channelSubscribers.delete(ch);
      }
    });

    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        if (!buffer.startsWith('*')) {
          const idx = buffer.indexOf('\r\n');
          buffer = buffer.slice(idx + 2);
          socket.write('+OK\r\n');
          continue;
        }
        const lines = buffer.split('\r\n');
        const argCount = Number.parseInt(lines[0].slice(1), 10);
        const neededLines = 1 + argCount * 2;
        if (lines.length < neededLines + 1) break;

        const args = [];
        for (let i = 0; i < argCount; i += 1) args.push(lines[2 + i * 2]);
        buffer = buffer.slice(lines.slice(0, neededLines).join('\r\n').length + 2);

        const cmd = (args[0] || '').toUpperCase();
        if (cmd === 'HELLO') {
          socket.write('%2\r\n$6\r\nserver\r\n$5\r\nredis\r\n$5\r\nproto\r\n:3\r\n');
        } else if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
        } else if (cmd === 'SUBSCRIBE') {
          for (const ch of args.slice(1)) {
            if (!channelSubscribers.has(ch)) channelSubscribers.set(ch, new Set());
            const subs = channelSubscribers.get(ch);
            if (!subs.has(socket)) {
              subs.add(socket);
              socket.subscribedCount += 1;
            }
            socket.write(`>3\r\n$9\r\nsubscribe\r\n${encodeBulk(ch)}:${socket.subscribedCount}\r\n`);
          }
        } else if (cmd === 'PUBLISH') {
          const [ch, msg] = [args[1], args[2] ?? ''];
          const subs = channelSubscribers.get(ch);
          let delivered = 0;
          if (subs) {
            const frame = `>3\r\n$7\r\nmessage\r\n${encodeBulk(ch)}${encodeBulk(msg)}`;
            for (const subSocket of subs) {
              if (!subSocket.destroyed) {
                subSocket.write(frame);
                delivered += 1;
              }
            }
          }
          socket.write(`:${delivered}\r\n`);
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });

  return {
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async close() {
      for (const sock of activeSockets) sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createWsRecorder(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(url, options);
    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString('utf8')));
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

describe('Phase 8 — Real-Time Match Chat', () => {
  let app;
  let bus;
  let prevJwtSecret;
  let prevJwtExpiresIn;
  let adminUser;
  let fan1;
  let fan2;
  let adminToken;
  let fan1Token;
  let fan2Token;

  beforeAll(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await Promise.all([
      User.init(),
      Match.init(),
      Ball.init(),
      Outbox.init(),
      ChatMessage.init(),
    ]);

    app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
      ChatMessage.deleteMany({}),
    ]);

    bus = createMockRedisChatBus();
    configureChatDefaults({
      rateLimiter: createChatRateLimiter({
        getRedisClient: () => bus.pub,
        now: () => bus.now(),
      }),
      moderationService: createModerationService({
        config: getModerationConfig({ MODERATION_PROVIDER: 'local' }),
        logger: () => {},
      }),
    });

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    [adminUser, fan1, fan2] = await User.create([
      { name: 'Scorer Admin', email: 'admin@example.com', passwordHash, role: 'admin' },
      { name: 'Fan One', email: 'fan1@example.com', passwordHash, role: 'fan' },
      { name: 'Fan Two', email: 'fan2@example.com', passwordHash, role: 'fan' },
    ]);

    adminToken = signAuthToken(adminUser);
    fan1Token = signAuthToken(fan1);
    fan2Token = signAuthToken(fan2);
  });

  afterEach(() => {
    resetChatDefaults();
  });

  afterAll(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
      ChatMessage.deleteMany({}),
    ]);
    await disconnectDB();

    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;

    if (prevJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = prevJwtExpiresIn;
  });

  async function createSampleMatch(overrides = {}) {
    return Match.create({
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      ...overrides,
    });
  }

  describe('Message validation & authentication', () => {
    it('accepts valid messages, derives userId from JWT, and rejects invalid inputs and missing auth', async () => {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      // Missing auth -> 401
      const unauth = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .send({ text: 'Hello!' });
      expect(unauth.status).toBe(401);

      // Admin cannot post fan chat -> 403
      const adminRes = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ text: 'Admin message' });
      expect(adminRes.status).toBe(403);

      // Empty, whitespace-only, and over-max-length -> 400
      for (const badText of ['', '   \t\n  ', 'a'.repeat(CHAT_MAX_LENGTH + 1)]) {
        const badRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: badText });
        expect(badRes.status).toBe(400);
        expect(badRes.body.error.code).toBe('VALIDATION_ERROR');
      }

      // Invalid match ID -> 400, non-existent match ID -> 404
      const invalidIdRes = await request(app)
        .post('/api/matches/bad-id/chat')
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({ text: 'Valid text' });
      expect(invalidIdRes.status).toBe(400);

      const missingMatchRes = await request(app)
        .post('/api/matches/507f1f77bcf86cd799439099/chat')
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({ text: 'Valid text' });
      expect(missingMatchRes.status).toBe(404);

      // Valid message; client-supplied userId is ignored
      const validRes = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({
          text: '  What a brilliant six!  ',
          userId: fan2._id.toString(),
        });

      expect(validRes.status).toBe(201);
      expect(validRes.body.message).toMatchObject({
        matchId,
        text: 'What a brilliant six!',
        status: 'accepted',
        user: {
          id: fan1._id.toString(),
          name: 'Fan One',
        },
      });
      expect(validRes.body.message.messageId).toEqual(expect.any(String));
      expect(JSON.stringify(validRes.body)).not.toContain('fan1@example.com');
      expect(JSON.stringify(validRes.body)).not.toContain('passwordHash');
    });
  });

  describe('Distributed rate limiting', () => {
    it('enforces max 5 messages per 10s rolling window, isolates users, and handles concurrent bursts', async () => {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      // Send 8 concurrent requests from Fan 1 -> exactly 5 succeed (201) and 3 get 429
      const burstResults = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          request(app)
            .post(`/api/matches/${matchId}/chat`)
            .set('Authorization', `Bearer ${fan1Token}`)
            .send({ text: `Concurrent msg ${idx + 1}` }),
        ),
      );

      expect(burstResults.filter((r) => r.status === 201)).toHaveLength(5);
      expect(burstResults.filter((r) => r.status === 429)).toHaveLength(3);

      // 6th sequential request from Fan 1 -> 429
      const sixthRes = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({ text: 'Over limit' });
      expect(sixthRes.status).toBe(429);
      expect(sixthRes.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

      // Different user (Fan 2) has an independent limit -> 201
      const fan2Res = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fan2Token}`)
        .send({ text: 'Fan 2 message' });
      expect(fan2Res.status).toBe(201);

      // Advance past 10s rolling window -> Fan 1 can post again
      bus.advanceTime(10_001);
      const afterWindowRes = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({ text: 'After window reset' });
      expect(afterWindowRes.status).toBe(201);
    });

    it('shares rate limits across simulated backend instances and fails closed when Redis is unavailable', async () => {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      const sharedLimiterA = createChatRateLimiter({
        getRedisClient: () => bus.pub,
        now: () => bus.now(),
      });
      const sharedLimiterB = createChatRateLimiter({
        getRedisClient: () => bus.pub,
        now: () => bus.now(),
      });

      // 3 messages via Instance A + 2 via Instance B = 5 total -> 6th via Instance B rejected
      for (let i = 0; i < 3; i += 1) {
        await submitChatMessage(
          matchId,
          { id: fan1._id.toString(), name: 'Fan One' },
          { text: `A-${i}` },
          { rateLimiter: sharedLimiterA },
        );
      }
      for (let i = 0; i < 2; i += 1) {
        await submitChatMessage(
          matchId,
          { id: fan1._id.toString(), name: 'Fan One' },
          { text: `B-${i}` },
          { rateLimiter: sharedLimiterB },
        );
      }

      await expect(
        submitChatMessage(
          matchId,
          { id: fan1._id.toString(), name: 'Fan One' },
          { text: 'B-overflow' },
          { rateLimiter: sharedLimiterB },
        ),
      ).rejects.toMatchObject({ statusCode: 429, code: 'RATE_LIMIT_EXCEEDED' });

      // Redis outage -> fails closed with 503 RATE_LIMIT_UNAVAILABLE
      bus.setReady(false);
      const outageRes = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fan2Token}`)
        .send({ text: 'During Redis outage' });
      expect(outageRes.status).toBe(503);
      expect(outageRes.body.error.code).toBe('RATE_LIMIT_UNAVAILABLE');
    });
  });

  describe('AI Moderation', () => {
    it('rejects abusive content with HTTP 422 without persisting or broadcasting, and fails closed on provider timeout/error', async () => {
      const httpServer = http.createServer(app);
      const subMgr = createMatchSubscriptionManager({ getSubscriberClient: () => bus.sub });
      const wsService = createWebSocketService({ httpServer, subscriptionManager: subMgr });
      const publisher = createOutboxPublisher({
        workerId: 'mod-pub',
        getPublisherClient: () => bus.pub,
        enableChangeStream: false,
        pollIntervalMs: 25,
      });

      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = httpServer.address().port;
      await publisher.start();

      const match = await createSampleMatch();
      const matchId = match._id.toString();

      const client = await createWsRecorder(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fan2Token}` },
      });
      await vi.waitFor(() => {
        expect(client.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      try {
        // 1. Disallowed message -> 422, not persisted, not broadcast
        const rejectedRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'You are an idiot!' });

        expect(rejectedRes.status).toBe(422);
        expect(rejectedRes.body.error.code).toBe('CONTENT_MODERATION_REJECTED');
        expect(await ChatMessage.countDocuments({ matchId })).toBe(0);
        expect(
          await Outbox.countDocuments({ matchId, eventType: 'CHAT_MESSAGE_CREATED' }),
        ).toBe(0);

        // 2. Moderation provider timeout -> fails closed (503), not persisted, not broadcast
        configureChatDefaults({
          moderationService: createModerationService({
            timeoutMs: 30,
            provider: {
              name: 'slow_provider',
              moderate: () => new Promise(() => {}),
            },
            logger: () => {},
          }),
        });

        const timeoutRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during timeout' });

        expect(timeoutRes.status).toBe(503);
        expect(timeoutRes.body.error.code).toBe('MODERATION_UNAVAILABLE');
        expect(JSON.stringify(timeoutRes.body)).not.toContain('slow_provider');

        // 3. Moderation provider error -> fails closed (503)
        configureChatDefaults({
          moderationService: createModerationService({
            provider: {
              name: 'broken_provider',
              moderate: async () => {
                throw new Error('Upstream secret key invalid');
              },
            },
            logger: () => {},
          }),
        });

        const errorRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during error' });

        expect(errorRes.status).toBe(503);
        expect(errorRes.body.error.code).toBe('MODERATION_UNAVAILABLE');
        expect(JSON.stringify(errorRes.body)).not.toContain('Upstream secret key');

        await new Promise((r) => setTimeout(r, 80));
        expect(client.messages.filter((m) => m.type === 'chat_message')).toHaveLength(0);
        expect(await ChatMessage.countDocuments({ matchId })).toBe(0);
      } finally {
        client.ws.close();
        await wsService.close();
        await publisher.stop();
        await subMgr.shutdown();
        await new Promise((resolve) => httpServer.close(resolve));
      }
    });

    it('uses OpenAI moderation provider (mocked SDK client) for accept/reject/fail-closed and validates configuration without local fallback', async () => {
      // 1. Env config validation: openai requires OPENAI_API_KEY; explicit local does not
      expect(() => getModerationConfig({})).toThrow(/OPENAI_API_KEY is required/i);
      expect(() =>
        getModerationConfig({ MODERATION_PROVIDER: 'openai', OPENAI_API_KEY: '' }),
      ).toThrow(/OPENAI_API_KEY is required/i);
      expect(getModerationConfig({ MODERATION_PROVIDER: 'local' })).toEqual({
        provider: 'local',
        openaiApiKey: null,
        geminiApiKey: null,
        model: 'omni-moderation-latest',
        timeoutMs: 3000,
        quotaFallbackEnabled: false,
      });
      expect(
        getModerationConfig({
          MODERATION_PROVIDER: 'openai',
          OPENAI_API_KEY: 'sk-test-key',
        }),
      ).toEqual({
        provider: 'openai',
        openaiApiKey: 'sk-test-key',
        geminiApiKey: null,
        model: 'omni-moderation-latest',
        timeoutMs: 3000,
        quotaFallbackEnabled: false,
      });

      // Missing API key when constructing OpenAI provider directly throws
      expect(() => createOpenAIModerationProvider({ apiKey: '' })).toThrow(
        /OPENAI_API_KEY is required/i,
      );

      // 2. Wire mocked OpenAI SDK client into createOpenAIModerationProvider + WS room
      const httpServer = http.createServer(app);
      const subMgr = createMatchSubscriptionManager({ getSubscriberClient: () => bus.sub });
      const wsService = createWebSocketService({ httpServer, subscriptionManager: subMgr });
      const publisher = createOutboxPublisher({
        workerId: 'openai-mod-pub',
        getPublisherClient: () => bus.pub,
        enableChangeStream: false,
        pollIntervalMs: 25,
      });

      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = httpServer.address().port;
      await publisher.start();

      const match = await createSampleMatch();
      const matchId = match._id.toString();

      const wsClient = await createWsRecorder(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fan2Token}` },
      });
      await vi.waitFor(() => {
        expect(wsClient.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      const mockOpenAIClient = {
        moderations: {
          create: vi.fn(),
        },
      };

      const aiProvider = createOpenAIModerationProvider({
        client: mockOpenAIClient,
        model: 'omni-moderation-latest',
      });
      configureChatDefaults({
        moderationService: createModerationService({
          provider: aiProvider,
          timeoutMs: 40,
          logger: () => {},
        }),
      });

      try {
        // A. AI provider accepts suitable message (flagged: false)
        mockOpenAIClient.moderations.create.mockResolvedValueOnce({
          results: [{ flagged: false }],
        });
        const okRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'What an incredible yorker!' });
        expect(okRes.status).toBe(201);
        expect(mockOpenAIClient.moderations.create).toHaveBeenCalledWith({
          model: 'omni-moderation-latest',
          input: 'What an incredible yorker!',
        });

        await vi.waitFor(() => {
          expect(wsClient.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
        });

        // B. AI provider rejects contextual/abusive content (flagged: true) -> 422, not persisted, no Outbox, no WS
        mockOpenAIClient.moderations.create.mockResolvedValueOnce({
          results: [{ flagged: true }],
        });
        const flaggedRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Subtle harassment message' });
        expect(flaggedRes.status).toBe(422);
        expect(flaggedRes.body.error.code).toBe('CONTENT_MODERATION_REJECTED');

        // C. Invalid provider response -> 503 MODERATION_UNAVAILABLE (never falls back to local pattern approval)
        mockOpenAIClient.moderations.create.mockResolvedValueOnce({ results: [] });
        const invalidRespRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message that local pattern would allow' });
        expect(invalidRespRes.status).toBe(503);
        expect(invalidRespRes.body.error.code).toBe('MODERATION_UNAVAILABLE');

        // D. Provider unavailable / API error -> 503 MODERATION_UNAVAILABLE (no local fallback)
        mockOpenAIClient.moderations.create.mockRejectedValueOnce(
          new Error('401 Incorrect API key provided: sk-secret'),
        );
        const unavailableRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Another clean message' });
        expect(unavailableRes.status).toBe(503);
        expect(unavailableRes.body.error.code).toBe('MODERATION_UNAVAILABLE');
        expect(JSON.stringify(unavailableRes.body)).not.toContain('sk-secret');

        // E. Provider timeout -> 503 MODERATION_UNAVAILABLE
        mockOpenAIClient.moderations.create.mockImplementationOnce(() => new Promise(() => {}));
        const timeoutRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan2Token}`)
          .send({ text: 'Message during AI timeout' });
        expect(timeoutRes.status).toBe(503);
        expect(timeoutRes.body.error.code).toBe('MODERATION_UNAVAILABLE');

        await new Promise((r) => setTimeout(r, 80));
        // Only the 1 accepted message exists in DB, Outbox, and WebSocket
        expect(await ChatMessage.countDocuments({ matchId })).toBe(1);
        expect(
          await Outbox.countDocuments({ matchId, eventType: 'CHAT_MESSAGE_CREATED' }),
        ).toBe(1);
        expect(wsClient.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);

        // F. Explicit local dev/test provider works when explicitly selected
        const localModService = createModerationService({
          config: getModerationConfig({ MODERATION_PROVIDER: 'local' }),
          logger: () => {},
        });
        expect(localModService.providerName).toBe('local_pattern');
        await expect(localModService.evaluateMessage('Great match!')).resolves.toEqual({
          allowed: true,
          source: 'local_pattern',
        });
        await expect(localModService.evaluateMessage('You are an idiot')).rejects.toMatchObject({
          statusCode: 422,
          code: 'CONTENT_MODERATION_REJECTED',
        });
      } finally {
        wsClient.ws.close();
        await wsService.close();
        await publisher.stop();
        await subMgr.shutdown();
        await new Promise((resolve) => httpServer.close(resolve));
      }
    });
  });

  describe('Persistence, Outbox & Multi-Instance WebSocket Distribution', () => {
    it('delivers chat messages across two backend instances, deduplicates replays, and leaves ball sequencing intact (in-process RESP Pub/Sub server)', async () => {
      const respServer = startInProcessRespPubSubServer();
      const redisPort = await respServer.listen();
      const redisUrl = `redis://127.0.0.1:${redisPort}`;

      const pubA = createClient({ url: redisUrl });
      const subA = createClient({ url: redisUrl });
      const subB = createClient({ url: redisUrl });
      await Promise.all([pubA.connect(), subA.connect(), subB.connect()]);

      const appA = createApp();
      const httpA = http.createServer(appA);
      const subMgrA = createMatchSubscriptionManager({ getSubscriberClient: () => subA });
      const wsA = createWebSocketService({ httpServer: httpA, subscriptionManager: subMgrA });
      const publisherA = createOutboxPublisher({
        workerId: 'chat-backend-a',
        getPublisherClient: () => pubA,
        enableChangeStream: false,
        pollIntervalMs: 25,
      });

      const appB = createApp();
      const httpB = http.createServer(appB);
      const subMgrB = createMatchSubscriptionManager({ getSubscriberClient: () => subB });
      const wsB = createWebSocketService({ httpServer: httpB, subscriptionManager: subMgrB });

      await Promise.all([
        new Promise((resolve) => httpA.listen(0, '127.0.0.1', resolve)),
        new Promise((resolve) => httpB.listen(0, '127.0.0.1', resolve)),
      ]);
      await publisherA.start();

      const portA = httpA.address().port;
      const portB = httpB.address().port;

      try {
        const match = await createSampleMatch();
        const matchId = match._id.toString();

        const fanA = await createWsRecorder(`ws://127.0.0.1:${portA}/ws?matchId=${matchId}`, {
          headers: { Authorization: `Bearer ${fan1Token}` },
        });
        const fanB = await createWsRecorder(`ws://127.0.0.1:${portB}/ws?matchId=${matchId}`, {
          headers: { Authorization: `Bearer ${fan2Token}` },
        });

        await vi.waitFor(() => {
          expect(fanA.messages.some((m) => m.type === 'sync_complete')).toBe(true);
          expect(fanB.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        });

        // Submit chat via Backend A
        const chatRes = await request(appA)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Great bowling!' });
        expect(chatRes.status).toBe(201);

        // Both Fan A (Backend A) and Fan B (Backend B) receive the chat_message event
        await vi.waitFor(
          () => {
            expect(fanA.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
            expect(fanB.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
          },
          { timeout: 3000 },
        );

        const msgId = chatRes.body.message.messageId;
        expect(fanB.messages.find((m) => m.type === 'chat_message')).toMatchObject({
          type: 'chat_message',
          matchId,
          data: {
            messageId: msgId,
            text: 'Great bowling!',
            status: 'accepted',
            user: { id: fan1._id.toString(), name: 'Fan One' },
          },
        });

        // Duplicate Outbox/Redis delivery does not duplicate client-visible message
        const outboxDoc = await Outbox.findOne({ matchId, eventType: 'CHAT_MESSAGE_CREATED' });
        await pubA.publish(
          getMatchChannel(matchId),
          JSON.stringify({
            eventId: 'dup-chat-evt-id',
            eventType: 'CHAT_MESSAGE_CREATED',
            matchId,
            timestamp: new Date().toISOString(),
            payload: outboxDoc.payload,
          }),
        );
        await new Promise((r) => setTimeout(r, 60));
        expect(fanA.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
        expect(fanB.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);

        // Existing ball event delivery remains unaffected (starts cleanly at seq=1)
        const ballRes = await recordDelivery(matchId, {
          bowler: 'Starc',
          deliveryType: 'normal',
          batterRuns: 4,
        });
        expect(ballRes.ball.seq).toBe(1);

        await vi.waitFor(
          () => {
            expect(fanA.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
            expect(fanB.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
          },
          { timeout: 3000 },
        );
        expect(fanB.messages.find((m) => m.type === 'ball').seq).toBe(1);

        fanA.ws.close();
        fanB.ws.close();
      } finally {
        await wsA.close();
        await wsB.close();
        await publisherA.stop();
        await subMgrA.shutdown();
        await subMgrB.shutdown();
        await new Promise((resolve) => httpA.close(resolve));
        await new Promise((resolve) => httpB.close(resolve));
        await Promise.allSettled([pubA.quit(), subA.quit(), subB.quit()]);
        await respServer.close();
      }
    });
  });

  describe('Chat History API', () => {
    it('returns match-specific chronological history with stable cursor pagination and no private fields', async () => {
      const match1 = await createSampleMatch();
      const match2 = await createSampleMatch({ teamA: 'England', teamB: 'NZ', battingTeam: 'England', bowlingTeam: 'NZ' });
      const m1Id = match1._id.toString();
      const m2Id = match2._id.toString();

      // Unauthenticated -> 401
      expect((await request(app).get(`/api/matches/${m1Id}/chat`)).status).toBe(401);

      // Invalid matchId and invalid cursor -> 400
      expect(
        (
          await request(app)
            .get('/api/matches/invalid-id/chat')
            .set('Authorization', `Bearer ${fan1Token}`)
        ).status,
      ).toBe(400);

      expect(
        (
          await request(app)
            .get(`/api/matches/${m1Id}/chat?cursor=not-valid-base64`)
            .set('Authorization', `Bearer ${fan1Token}`)
        ).status,
      ).toBe(400);

      // Create 4 messages in Match 1 (with distinct timestamps) and 1 in Match 2
      const baseTime = Date.now() - 10_000;
      for (let i = 1; i <= 4; i += 1) {
        await ChatMessage.create({
          matchId: m1Id,
          userId: i % 2 === 1 ? fan1._id : fan2._id,
          text: `Msg ${i}`,
          status: 'accepted',
          createdAt: new Date(baseTime + i * 100),
        });
      }
      await ChatMessage.create({
        matchId: m2Id,
        userId: fan1._id,
        text: 'Other match msg',
        status: 'accepted',
        createdAt: new Date(baseTime + 500),
      });

      // Page 1 (limit=2) -> Msg 1, Msg 2
      const page1 = await request(app)
        .get(`/api/matches/${m1Id}/chat?limit=2`)
        .set('Authorization', `Bearer ${fan1Token}`);
      expect(page1.status).toBe(200);
      expect(page1.body.messages.map((m) => m.text)).toEqual(['Msg 1', 'Msg 2']);
      expect(page1.body.hasMore).toBe(true);
      expect(typeof page1.body.nextCursor).toBe('string');

      // New message arrives AFTER page 1 was fetched -> must NOT shift or break page 2
      await request(app)
        .post(`/api/matches/${m1Id}/chat`)
        .set('Authorization', `Bearer ${fan2Token}`)
        .send({ text: 'Msg 5 (arrived during pagination)' });

      // Page 2 -> Msg 3, Msg 4 (stable cursor, no duplicates or skips)
      const page2 = await request(app)
        .get(`/api/matches/${m1Id}/chat?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`)
        .set('Authorization', `Bearer ${fan1Token}`);
      expect(page2.status).toBe(200);
      expect(page2.body.messages.map((m) => m.text)).toEqual(['Msg 3', 'Msg 4']);
      expect(page2.body.hasMore).toBe(true);

      // Page 3 -> Msg 5
      const page3 = await request(app)
        .get(`/api/matches/${m1Id}/chat?limit=2&cursor=${encodeURIComponent(page2.body.nextCursor)}`)
        .set('Authorization', `Bearer ${fan1Token}`);
      expect(page3.status).toBe(200);
      expect(page3.body.messages.map((m) => m.text)).toEqual([
        'Msg 5 (arrived during pagination)',
      ]);
      expect(page3.body.hasMore).toBe(false);
      expect(page3.body.nextCursor).toBeNull();

      // No private user fields exposed
      const serialized = JSON.stringify([page1.body, page2.body, page3.body]);
      expect(serialized).not.toContain('passwordHash');
      expect(serialized).not.toContain('@example.com');
    });

    it('supports explicit MODERATION_PROVIDER=disabled without OPENAI_API_KEY', async () => {
      const cfg = getModerationConfig({ MODERATION_PROVIDER: 'disabled' });
      expect(cfg).toEqual({
        provider: 'disabled',
        openaiApiKey: null,
        geminiApiKey: null,
        model: 'omni-moderation-latest',
        timeoutMs: 3000,
        quotaFallbackEnabled: false,
      });

      const mod = createModerationService({ config: cfg, logger: () => {} });
      expect(mod.providerName).toBe('disabled');
      await expect(mod.evaluateMessage('Clean cricket chat')).resolves.toEqual({
        allowed: true,
        source: 'disabled',
      });
    });

    it('uses Gemini moderation provider (mocked SDK client) for accept/reject/422, fail-closed 503 on timeout/error/malformed JSON, and validates GEMINI_API_KEY', async () => {
      // 1. Env config validation for MODERATION_PROVIDER=gemini
      expect(() =>
        getModerationConfig({ MODERATION_PROVIDER: 'gemini', GEMINI_API_KEY: '' }),
      ).toThrow(/GEMINI_API_KEY is required/i);

      const gemCfg = getModerationConfig({
        MODERATION_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'gem-mod-test-key',
      });
      expect(gemCfg).toEqual({
        provider: 'gemini',
        openaiApiKey: null,
        geminiApiKey: 'gem-mod-test-key',
        model: 'gemini-3.5-flash-lite',
        timeoutMs: 3000,
        quotaFallbackEnabled: false,
      });

      expect(() => createGeminiModerationProvider({ apiKey: '' })).toThrow(
        /GEMINI_API_KEY is required/i,
      );

      // 2. Wire mocked @google/genai client with WS room + Outbox
      const httpServer = http.createServer(app);
      const subMgr = createMatchSubscriptionManager({ getSubscriberClient: () => bus.sub });
      const wsService = createWebSocketService({ httpServer, subscriptionManager: subMgr });
      const publisher = createOutboxPublisher({
        workerId: 'gemini-mod-pub',
        getPublisherClient: () => bus.pub,
        enableChangeStream: false,
        pollIntervalMs: 25,
      });

      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = httpServer.address().port;
      await publisher.start();

      const match = await createSampleMatch();
      const matchId = match._id.toString();

      const client = await createWsRecorder(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fan2Token}` },
      });
      await vi.waitFor(() => {
        expect(client.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });
      try {
        let mode = 'allow';
        let capturedAbortSignal = null;
        const fakeGeminiClient = {
          models: {
            generateContent: vi.fn(async ({ config }) => {
              expect(config.responseMimeType).toBe('application/json');
              expect(config.responseSchema).toMatchObject({
                type: 'OBJECT',
                required: ['allowed'],
              });
              capturedAbortSignal = config.abortSignal;

              if (mode === 'allow') {
                return { text: JSON.stringify({ allowed: true }) };
              }
              if (mode === 'reject') {
                return { text: JSON.stringify({ allowed: false }) };
              }
              if (mode === 'malformed_json') {
                return { text: 'not valid json {' };
              }
              if (mode === 'missing_boolean') {
                return { text: JSON.stringify({ allowed: 'yes' }) };
              }
              if (mode === 'api_error') {
                throw new Error('Gemini upstream 503 unavailable');
              }
              if (mode === 'timeout') {
                return new Promise((_resolve, reject) => {
                  config.abortSignal.addEventListener(
                    'abort',
                    () => {
                      const abortErr = new Error('Aborted');
                      abortErr.name = 'AbortError';
                      reject(abortErr);
                    },
                    { once: true },
                  );
                });
              }
              return { text: '' };
            }),
          },
        };

        const geminiProvider = createGeminiModerationProvider({
          client: fakeGeminiClient,
          model: 'gemini-3.5-flash-lite',
          timeoutMs: 60,
        });

        configureChatDefaults({
          rateLimiter: createChatRateLimiter({
            getRedisClient: () => bus.pub,
            limit: 20,
            windowMs: 10_000,
          }),
          moderationService: createModerationService({
            provider: geminiProvider,
            timeoutMs: 60,
            logger: () => {},
          }),
        });

        // Clean message -> 201, persisted, broadcast over WS
        mode = 'allow';
        const okRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Brilliant yorker by Bumrah!' });
        expect(okRes.status).toBe(201);
        expect(okRes.body.message.text).toBe('Brilliant yorker by Bumrah!');

        await vi.waitFor(() => {
          expect(client.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
        });
        expect(await ChatMessage.countDocuments({ matchId })).toBe(1);

        // Abusive message -> 422, not saved in MongoDB, not broadcast over WS
        mode = 'reject';
        const rejectRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Abusive toxic insult' });
        expect(rejectRes.status).toBe(422);
        expect(rejectRes.body.error.code).toBe('CONTENT_MODERATION_REJECTED');

        // Malformed JSON -> 503 fail closed
        mode = 'malformed_json';
        const badJsonRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during bad JSON' });
        expect(badJsonRes.status).toBe(503);
        expect(badJsonRes.body.error.code).toBe('MODERATION_UNAVAILABLE');

        // Invalid schema (non-boolean allowed) -> 503 fail closed
        mode = 'missing_boolean';
        const badSchemaRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during bad schema' });
        expect(badSchemaRes.status).toBe(503);
        expect(badSchemaRes.body.error.code).toBe('MODERATION_UNAVAILABLE');

        // API error -> 503 fail closed
        mode = 'api_error';
        const apiErrRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during API error' });
        expect(apiErrRes.status).toBe(503);
        expect(apiErrRes.body.error.code).toBe('MODERATION_UNAVAILABLE');

        // Timeout -> aborts request and returns 503 fail closed
        mode = 'timeout';
        const timeoutRes = await request(app)
          .post(`/api/matches/${matchId}/chat`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ text: 'Clean message during timeout' });
        expect(timeoutRes.status).toBe(503);
        expect(timeoutRes.body.error.code).toBe('MODERATION_UNAVAILABLE');
        expect(capturedAbortSignal?.aborted).toBe(true);

        // Ensure none of the rejected/failed messages were persisted or broadcast
        await new Promise((r) => setTimeout(r, 80));
        expect(client.messages.filter((m) => m.type === 'chat_message')).toHaveLength(1);
        expect(await ChatMessage.countDocuments({ matchId })).toBe(1);
      } finally {
        client.ws.close();
        await wsService.close();
        await publisher.stop();
        await subMgr.shutdown();
        await new Promise((resolve) => httpServer.close(resolve));
      }
    });

    it('supports conservative quota fallback on Gemini 429, keeps uncertain/timeout fail-closed, and recovers when Gemini succeeds', async () => {
      const cfg = getModerationConfig({
        MODERATION_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'gem-mod-test-key',
        MODERATION_QUOTA_FALLBACK_ENABLED: 'true',
      });
      expect(cfg.quotaFallbackEnabled).toBe(true);

      let mode = 'quota';
      const modService = createModerationService({
        fallbackOnQuota: true,
        timeoutMs: 40,
        logger: () => {},
        provider: {
          name: 'gemini',
          async moderate(text) {
            if (mode === 'quota') {
              const err = new Error('RESOURCE_EXHAUSTED quota exceeded');
              err.status = 429;
              throw err;
            }
            if (mode === 'timeout') {
              return new Promise(() => {});
            }
            if (mode === 'ok') {
              return { allowed: !/bad/i.test(text) };
            }
            throw new Error('Unexpected mode');
          },
        },
      });

      // 1. Safe cricket message during 429 quota exhaustion -> allowed with deterministic_fallback source
      await expect(modService.evaluateMessage('What a cracking cover drive!')).resolves.toEqual({
        allowed: true,
        source: 'deterministic_fallback',
      });

      // 2. Clearly disallowed message during 429 -> rejected with 422
      await expect(modService.evaluateMessage('You are an idiot')).rejects.toMatchObject({
        statusCode: 422,
        code: 'CONTENT_MODERATION_REJECTED',
      });

      // 3. Uncertain context message during 429 -> fail closed with 503
      await expect(modService.evaluateMessage('Stop cheating or shut up')).rejects.toMatchObject({
        statusCode: 503,
        code: 'MODERATION_UNAVAILABLE',
      });

      // 4. Non-ASCII / obfuscated message during 429 -> fail closed with 503
      await expect(modService.evaluateMessage('Nice shot \u202e hidden')).rejects.toMatchObject({
        statusCode: 503,
        code: 'MODERATION_UNAVAILABLE',
      });

      // 5. Timeout NEVER falls back even when fallbackOnQuota=true -> fail closed with 503
      mode = 'timeout';
      await expect(modService.evaluateMessage('Great match!')).rejects.toMatchObject({
        statusCode: 503,
        code: 'MODERATION_UNAVAILABLE',
      });

      // 6. Recovery when Gemini becomes available again -> source returns 'gemini'
      mode = 'ok';
      await expect(modService.evaluateMessage('Brilliant yorker!')).resolves.toEqual({
        allowed: true,
        source: 'gemini',
      });
    });
  });
});
