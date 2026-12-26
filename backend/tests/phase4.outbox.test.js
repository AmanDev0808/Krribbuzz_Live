import { EventEmitter } from 'node:events';
import net from 'node:net';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { createClient } from 'redis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import {
  getMatchChannel,
  parseAndValidateEventMessage,
} from '../src/services/eventContracts.js';
import { recordDelivery } from '../src/services/matchService.js';
import { createMatchSubscriptionManager } from '../src/services/matchSubscriptionManager.js';
import { createOutboxPublisher } from '../src/services/outboxPublisher.js';

const TEST_JWT_SECRET = 'phase4-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase4_test';

/**
 * Lightweight in-process RESP2 Pub/Sub TCP server for testing real node-redis
 * pub/sub serialization, channel delivery, and socket disconnect/reconnect behavior.
 */
function startInProcessRespPubSubServer() {
  const channelSubscribers = new Map();
  const activeSockets = new Set();

  function encodeBulk(str) {
    const buf = Buffer.from(str, 'utf8');
    return `$${buf.length}\r\n${str}\r\n`;
  }

  function removeSocketFromAllChannels(socket) {
    for (const [channel, subs] of channelSubscribers.entries()) {
      subs.delete(socket);
      if (subs.size === 0) {
        channelSubscribers.delete(channel);
      }
    }
  }

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.subscribedCount = 0;

    socket.on('error', () => {});
    socket.on('close', () => {
      activeSockets.delete(socket);
      removeSocketFromAllChannels(socket);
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
        for (let i = 0; i < argCount; i += 1) {
          args.push(lines[2 + i * 2]);
        }
        const consumed = lines.slice(0, neededLines).join('\r\n') + '\r\n';
        buffer = buffer.slice(consumed.length);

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
            if (!channelSubscribers.has(ch)) {
              channelSubscribers.set(ch, new Set());
            }
            const subs = channelSubscribers.get(ch);
            if (!subs.has(socket)) {
              subs.add(socket);
              socket.subscribedCount += 1;
            }
            socket.write(`>3\r\n$9\r\nsubscribe\r\n${encodeBulk(ch)}:${socket.subscribedCount}\r\n`);
          }
        } else if (cmd === 'UNSUBSCRIBE') {
          const targets = args.slice(1);
          for (const ch of targets) {
            const subs = channelSubscribers.get(ch);
            if (subs?.delete(socket)) {
              socket.subscribedCount = Math.max(0, socket.subscribedCount - 1);
              if (subs.size === 0) channelSubscribers.delete(ch);
            }
            socket.write(`>3\r\n$11\r\nunsubscribe\r\n${encodeBulk(ch)}:${socket.subscribedCount}\r\n`);
          }
        } else if (cmd === 'PUBLISH') {
          const channel = args[1];
          const message = args[2] ?? '';
          const subs = channelSubscribers.get(channel);
          let delivered = 0;
          if (subs) {
            const frame = `>3\r\n$7\r\nmessage\r\n${encodeBulk(channel)}${encodeBulk(message)}`;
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
    dropSubscriberSockets() {
      for (const sock of activeSockets) {
        if (sock.subscribedCount > 0) {
          sock.destroy();
        }
      }
    },
    async close() {
      for (const sock of activeSockets) {
        sock.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createMockRedisBus() {
  const listeners = new Map();
  let pubReady = true;
  let subReady = true;
  let failPublishRemaining = 0;
  let publishError = new Error('Redis connection lost');

  const pub = {
    get isReady() {
      return pubReady;
    },
    async publish(channel, message) {
      if (!pubReady) {
        throw new Error('Redis client is disconnected');
      }
      if (failPublishRemaining > 0) {
        failPublishRemaining -= 1;
        throw publishError;
      }
      const subs = listeners.get(channel) || new Set();
      for (const fn of subs) {
        fn(message, channel);
      }
      return subs.size;
    },
  };

  const subEmitter = new EventEmitter();
  const sub = Object.assign(subEmitter, {
    get isReady() {
      return subReady;
    },
    get isOpen() {
      return subReady;
    },
    async subscribe(channel, fn) {
      if (!listeners.has(channel)) {
        listeners.set(channel, new Set());
      }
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
    setPubReady(val) {
      pubReady = val;
    },
    setSubReady(val) {
      subReady = val;
    },
    failNextPublishes(count, err) {
      failPublishRemaining = count;
      if (err) publishError = err;
    },
    emitRaw(channel, rawMessage) {
      const subs = listeners.get(channel) || new Set();
      for (const fn of subs) {
        fn(rawMessage, channel);
      }
    },
  };
}

describe('Phase 4 — Transactional Outbox, Publisher & Redis Pub/Sub', () => {
  let app;
  let adminToken;
  let prevJwtSecret;
  let prevJwtExpiresIn;

  beforeAll(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await Promise.all([User.init(), Match.init(), Ball.init(), Outbox.init()]);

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
    ]);

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    const adminUser = await User.create({
      name: 'Scorer Admin',
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });
    adminToken = signAuthToken(adminUser);
  });

  afterAll(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
    ]);
    await disconnectDB();

    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;

    if (prevJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = prevJwtExpiresIn;
  });

  async function createTestMatch() {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        teamA: 'India',
        teamB: 'England',
        battingTeam: 'India',
        oversLimit: 20,
        striker: 'Rohit Sharma',
        nonStriker: 'Yashasvi Jaiswal',
      });
    expect(res.status).toBe(201);
    return res.body.match;
  }

  it('creates an Outbox event atomically when a delivery is recorded', async () => {
    const match = await createTestMatch();

    const deliveryRes = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Jofra Archer', deliveryType: 'normal', batterRuns: 4 });

    expect(deliveryRes.status).toBe(201);

    const outboxEvents = await Outbox.find({
      matchId: match.id,
      eventType: 'DELIVERY_RECORDED',
    });
    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0]).toMatchObject({
      eventType: 'DELIVERY_RECORDED',
      seq: 1,
      status: 'pending',
      retryCount: 0,
      lastError: null,
      publishedAt: null,
    });
    expect(outboxEvents[0].eventId).toEqual(expect.any(String));
    expect(outboxEvents[0].payload.ball).toMatchObject({
      id: deliveryRes.body.ball.id,
      matchId: match.id,
      seq: 1,
      batterRuns: 4,
      totalRuns: 4,
    });
    expect(outboxEvents[0].payload.scoreboard).toMatchObject({
      matchId: match.id,
      totalRuns: 4,
      legalBalls: 1,
      overs: '0.1',
      lastSeq: 1,
    });
  });

  it('maintains Ball, Match, and Outbox atomicity on Outbox or Match failure', async () => {
    const match = await createTestMatch();

    // Case 1: Failure before Outbox insertion -> Ball is rolled back, Match untouched
    await expect(
      recordDelivery(
        match.id,
        { bowler: 'Archer', deliveryType: 'normal', batterRuns: 6 },
        {
          onBeforeOutboxCreate() {
            throw new Error('Simulated Outbox failure');
          },
        },
      ),
    ).rejects.toThrow('Simulated Outbox failure');

    expect(await Ball.countDocuments({ matchId: match.id })).toBe(0);
    expect(await Outbox.countDocuments({ matchId: match.id })).toBe(0);
    expect((await Match.findById(match.id)).lastSeq).toBe(0);

    // Case 2: Failure after Ball + Outbox insert, before Match update -> both Ball & Outbox rolled back
    await expect(
      recordDelivery(
        match.id,
        { bowler: 'Archer', deliveryType: 'normal', batterRuns: 4 },
        {
          onBeforeMatchUpdate() {
            throw new Error('Simulated Match failure after Outbox');
          },
        },
      ),
    ).rejects.toThrow('Simulated Match failure after Outbox');

    expect(await Ball.countDocuments({ matchId: match.id })).toBe(0);
    expect(await Outbox.countDocuments({ matchId: match.id })).toBe(0);
    const untouchedMatch = await Match.findById(match.id);
    expect(untouchedMatch.lastSeq).toBe(0);
    expect(untouchedMatch.totalRuns).toBe(0);

    // Case 3: Duplicate (matchId, seq, eventType) protection at Outbox index level
    const saved = await recordDelivery(match.id, {
      bowler: 'Archer',
      deliveryType: 'normal',
      batterRuns: 1,
    });
    await expect(
      Outbox.create({
        eventId: 'different-event-id-same-seq',
        eventType: 'DELIVERY_RECORDED',
        matchId: match.id,
        seq: saved.ball.seq,
        payload: saved.outboxEvent.payload,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('publishes pending events to Redis (mocked Redis) and updates status to published', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();
    await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 4 });

    const receivedEvents = [];
    const subManager = createMatchSubscriptionManager({
      getSubscriberClient: () => bus.sub,
    });
    await subManager.subscribe(match.id, (event) => {
      receivedEvents.push(event);
    });

    const publisher = createOutboxPublisher({
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      pollIntervalMs: 50,
    });

    await publisher.start();
    await publisher.stop();
    await subManager.shutdown();

    const deliveryEvents = receivedEvents.filter((e) => e.eventType === 'DELIVERY_RECORDED');
    expect(deliveryEvents).toHaveLength(1);
    expect(deliveryEvents[0]).toMatchObject({
      eventType: 'DELIVERY_RECORDED',
      matchId: match.id,
      seq: 1,
    });
    expect(deliveryEvents[0].payload.scoreboard.totalRuns).toBe(4);

    const outbox = await Outbox.findOne({ matchId: match.id, seq: 1, eventType: 'DELIVERY_RECORDED' });
    expect(outbox.status).toBe('published');
    expect(outbox.publishedAt).toBeInstanceOf(Date);
    expect(outbox.lockedBy).toBeNull();
    expect(outbox.lockedUntil).toBeNull();
  });

  it('tracks Redis publication failures, retries with backoff, and succeeds after Redis recovers (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    bus.failNextPublishes(1, new Error('Redis temporary outage'));

    const match = await createTestMatch();
    await recordDelivery(
      match.id,
      { bowler: 'Wood', deliveryType: 'normal', batterRuns: 2 },
      { emitPredictionEvents: false },
    );

    const publisher = createOutboxPublisher({
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      baseRetryDelayMs: 20,
      maxRetryDelayMs: 50,
      pollIntervalMs: 500,
      onError: () => {},
    });

    const firstCount = await publisher.processOnce();
    expect(firstCount).toBeGreaterThanOrEqual(1);

    const afterFail = await Outbox.findOne({
      matchId: match.id,
      seq: 1,
      eventType: 'DELIVERY_RECORDED',
    });
    expect(afterFail.status).toBe('pending');
    expect(afterFail.retryCount).toBe(1);
    expect(afterFail.lastError).toBe('Redis temporary outage');
    expect(afterFail.publishedAt).toBeNull();
    expect(afterFail.lockedBy).toBeNull();

    // Wait past retry backoff and process again -> succeeds
    await new Promise((r) => setTimeout(r, 40));
    await publisher.processOnce();

    const afterRecover = await Outbox.findOne({
      matchId: match.id,
      seq: 1,
      eventType: 'DELIVERY_RECORDED',
    });
    expect(afterRecover.status).toBe('published');
    expect(afterRecover.publishedAt).toBeInstanceOf(Date);
    expect(afterRecover.lastError).toBeNull();
  });

  it('recovers pending events on publisher restart (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();

    // Record 2 deliveries while no publisher is running (simulating restart/downtime)
    await recordDelivery(match.id, { bowler: 'Wood', deliveryType: 'normal', batterRuns: 1 });
    await recordDelivery(match.id, { bowler: 'Wood', deliveryType: 'normal', batterRuns: 6 });

    expect(
      await Outbox.countDocuments({
        matchId: match.id,
        status: 'pending',
        eventType: 'DELIVERY_RECORDED',
      }),
    ).toBe(2);

    const received = [];
    const subManager = createMatchSubscriptionManager({
      getSubscriberClient: () => bus.sub,
    });
    await subManager.subscribe(match.id, (ev) => {
      if (ev.eventType === 'DELIVERY_RECORDED') received.push(ev);
    });

    const restartedPublisher = createOutboxPublisher({
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      pollIntervalMs: 200,
    });

    await restartedPublisher.start();
    await restartedPublisher.stop();
    await subManager.shutdown();

    expect(received.map((e) => e.seq)).toEqual([1, 2]);
    expect(
      await Outbox.countDocuments({
        matchId: match.id,
        status: 'published',
        eventType: 'DELIVERY_RECORDED',
      }),
    ).toBe(2);
  });

  it('handles publish succeeding while DB mark-published fails, with consumer deduplication (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();
    await recordDelivery(match.id, { bowler: 'Wood', deliveryType: 'normal', batterRuns: 4 });

    const received = [];
    const duplicates = [];
    const subManager = createMatchSubscriptionManager({
      getSubscriberClient: () => bus.sub,
      onDuplicateEvent: (ev) => duplicates.push(ev),
    });
    await subManager.subscribe(match.id, (ev) => received.push(ev));

    // Wrap OutboxModel so the 2nd findOneAndUpdate (marking published) fails once
    let updateCall = 0;
    const flakyOutboxModel = {
      findOneAndUpdate: vi.fn(async (filter, update, opts) => {
        updateCall += 1;
        if (updateCall === 2) {
          throw new Error('MongoDB transient failure when marking published');
        }
        return Outbox.findOneAndUpdate(filter, update, opts);
      }),
    };

    const publisher = createOutboxPublisher({
      OutboxModel: flakyOutboxModel,
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      batchSize: 1,
      onError: () => {},
    });

    await publisher.processOnce();
    // Event was published to Redis once, but DB mark-published failed -> still pending
    expect(received).toHaveLength(1);
    expect((await Outbox.findOne({ matchId: match.id, seq: 1 })).status).toBe('pending');

    // Second pass republishes to Redis and marks published; consumer ignores duplicate
    await publisher.processOnce();
    await subManager.shutdown();

    expect(received).toHaveLength(1);
    expect(duplicates).toHaveLength(1);
    expect((await Outbox.findOne({ matchId: match.id, seq: 1 })).status).toBe('published');
  });

  it('validates event payloads and filters duplicate events on the subscriber (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();

    const invalidEvents = [];
    const duplicateEvents = [];
    const acceptedEvents = [];

    const subManager = createMatchSubscriptionManager({
      getSubscriberClient: () => bus.sub,
      onInvalidEvent: (err) => invalidEvents.push(err.message),
      onDuplicateEvent: (ev) => duplicateEvents.push(ev),
    });

    await subManager.subscribe(match.id, (ev) => acceptedEvents.push(ev));
    const channel = getMatchChannel(match.id);

    // Malformed JSON and invalid schema are ignored safely
    bus.emitRaw(channel, '{broken-json');
    bus.emitRaw(channel, JSON.stringify({ eventId: 'e1', matchId: match.id }));

    const validEnvelope = {
      eventId: 'evt-100',
      eventType: 'DELIVERY_RECORDED',
      matchId: match.id,
      seq: 1,
      timestamp: new Date().toISOString(),
      payload: {
        ball: {
          id: 'ball-1',
          matchId: match.id,
          seq: 1,
          totalRuns: 4,
          isLegal: true,
          deliveryType: 'normal',
        },
        scoreboard: {
          matchId: match.id,
          totalRuns: 4,
          wickets: 0,
          legalBalls: 1,
          lastSeq: 1,
          status: 'live',
        },
      },
    };

    expect(parseAndValidateEventMessage(validEnvelope).valid).toBe(true);

    // Emit same event twice (exact duplicate) AND a third with different eventId but same (matchId, seq)
    bus.emitRaw(channel, JSON.stringify(validEnvelope));
    bus.emitRaw(channel, JSON.stringify(validEnvelope));
    bus.emitRaw(channel, JSON.stringify({ ...validEnvelope, eventId: 'evt-101' }));

    await subManager.shutdown();

    expect(invalidEvents).toHaveLength(2);
    expect(acceptedEvents).toHaveLength(1);
    expect(duplicateEvents).toHaveLength(2);
  });

  it('coordinates multiple publisher workers safely and reclaims expired leases after worker crash (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();

    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 1 });
    }

    // Simulate a crashed worker holding an expired lease on seq=1
    await Outbox.updateOne(
      { matchId: match.id, seq: 1 },
      {
        $set: {
          lockedBy: 'crashed-worker-99',
          lockedUntil: new Date(Date.now() - 5_000),
        },
      },
    );

    const publishedLog = [];
    const worker1 = createOutboxPublisher({
      workerId: 'worker-1',
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      leaseDurationMs: 5_000,
      onEventPublished: ({ envelope }) => {
        if (envelope.eventType === 'DELIVERY_RECORDED') publishedLog.push(`w1:${envelope.seq}`);
      },
    });
    const worker2 = createOutboxPublisher({
      workerId: 'worker-2',
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      leaseDurationMs: 5_000,
      onEventPublished: ({ envelope }) => {
        if (envelope.eventType === 'DELIVERY_RECORDED') publishedLog.push(`w2:${envelope.seq}`);
      },
    });

    await Promise.all([worker1.processOnce(), worker2.processOnce()]);

    expect(publishedLog).toHaveLength(6);
    const publishedSeqs = publishedLog.map((entry) => Number(entry.split(':')[1])).sort((a, b) => a - b);
    expect(publishedSeqs).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      await Outbox.countDocuments({
        matchId: match.id,
        status: 'published',
        eventType: 'DELIVERY_RECORDED',
      }),
    ).toBe(6);
  });

  it('falls back cleanly to polling when MongoDB Change Streams are unavailable (mocked watch + mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createTestMatch();
    await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 2 });

    const fakeStream = new EventEmitter();
    fakeStream.close = vi.fn(async () => {});

    const watchSpy = vi.spyOn(Outbox, 'watch').mockImplementation(() => fakeStream);

    const publisher = createOutboxPublisher({
      getPublisherClient: () => bus.pub,
      enableChangeStream: true,
      pollIntervalMs: 30,
      onError: () => {},
    });

    try {
      await publisher.start();
      // Simulate MongoDB standalone Change Stream error (code 40573)
      fakeStream.emit('error', Object.assign(new Error('ChangeStream not supported'), { code: 40573 }));
      await new Promise((r) => setTimeout(r, 30));

      expect(publisher.getStatus().changeStreamActive).toBe(false);

      // Record another delivery; polling fallback should still publish it
      await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 4 });
      await new Promise((r) => setTimeout(r, 120));

      expect(
      await Outbox.countDocuments({
        matchId: match.id,
        status: 'published',
        eventType: 'DELIVERY_RECORDED',
      }),
    ).toBe(2);
    } finally {
      await publisher.stop();
      watchSpy.mockRestore();
    }
  });

  it('delivers events across multiple instances and survives Redis disconnect/reconnect (in-process RESP Pub/Sub server)', async () => {
    const respServer = startInProcessRespPubSubServer();
    const port = await respServer.listen();
    const redisUrl = `redis://127.0.0.1:${port}`;

    const pubClient = createClient({ url: redisUrl });
    const subInstanceA = createClient({
      url: redisUrl,
      socket: { reconnectStrategy: () => 25 },
    });
    const subInstanceB = createClient({
      url: redisUrl,
      socket: { reconnectStrategy: () => 25 },
    });

    pubClient.on('error', () => {});
    subInstanceA.on('error', () => {});
    subInstanceB.on('error', () => {});

    await Promise.all([pubClient.connect(), subInstanceA.connect(), subInstanceB.connect()]);

    const receivedA = [];
    const receivedB = [];

    const managerA = createMatchSubscriptionManager({ getSubscriberClient: () => subInstanceA });
    const managerB = createMatchSubscriptionManager({ getSubscriberClient: () => subInstanceB });

    const publisher = createOutboxPublisher({
      workerId: 'instance-a',
      getPublisherClient: () => pubClient,
      enableChangeStream: false,
      pollIntervalMs: 30,
    });

    try {
      const match = await createTestMatch();
      await managerA.subscribe(match.id, (ev) => {
        if (ev.eventType === 'DELIVERY_RECORDED') receivedA.push(ev);
      });
      await managerB.subscribe(match.id, (ev) => {
        if (ev.eventType === 'DELIVERY_RECORDED') receivedB.push(ev);
      });

      await publisher.start();

      await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 4 });

      await vi.waitFor(
        () => {
          expect(receivedA).toHaveLength(1);
          expect(receivedB).toHaveLength(1);
        },
        { timeout: 3000 },
      );

      // Force subscriber TCP disconnects and wait for node-redis automatic reconnect + resubscribe
      respServer.dropSubscriberSockets();

      await vi.waitFor(
        () => {
          expect(managerA.getStats().reconnectCount).toBeGreaterThanOrEqual(1);
          expect(managerB.getStats().reconnectCount).toBeGreaterThanOrEqual(1);
          expect(subInstanceA.isReady).toBe(true);
          expect(subInstanceB.isReady).toBe(true);
        },
        { timeout: 3000 },
      );

      await recordDelivery(match.id, { bowler: 'Archer', deliveryType: 'normal', batterRuns: 6 });

      await vi.waitFor(
        () => {
          expect(receivedA.map((e) => e.seq)).toEqual([1, 2]);
          expect(receivedB.map((e) => e.seq)).toEqual([1, 2]);
        },
        { timeout: 3000 },
      );

      expect(receivedA[1].payload.scoreboard.totalRuns).toBe(10);
      expect(receivedB[1].payload.scoreboard.totalRuns).toBe(10);
    } finally {
      await publisher.stop();
      await managerA.shutdown();
      await managerB.shutdown();
      await Promise.allSettled([
        pubClient.quit(),
        subInstanceA.quit(),
        subInstanceB.quit(),
      ]);
      await respServer.close();
    }
  });
});
