import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { createClient } from 'redis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import { getMatchChannel } from '../src/services/eventContracts.js';
import { recordDelivery } from '../src/services/matchService.js';
import { createMatchSubscriptionManager } from '../src/services/matchSubscriptionManager.js';
import { createOutboxPublisher } from '../src/services/outboxPublisher.js';
import { createWebSocketService } from '../src/services/wsService.js';
import {
  clearUsedWebSocketTickets,
  issueWebSocketTicket,
} from '../src/services/wsTicketService.js';

const TEST_JWT_SECRET = 'phase5-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase5_test';

function startInProcessRespPubSubServer() {
  const channelSubscribers = new Map();
  const activeSockets = new Set();

  function encodeBulk(str) {
    return `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }

  function removeSocketFromAllChannels(socket) {
    for (const [channel, subs] of channelSubscribers.entries()) {
      subs.delete(socket);
      if (subs.size === 0) channelSubscribers.delete(channel);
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
          for (const ch of args.slice(1)) {
            const subs = channelSubscribers.get(ch);
            if (subs?.delete(socket)) {
              socket.subscribedCount = Math.max(0, socket.subscribedCount - 1);
              if (subs.size === 0) channelSubscribers.delete(ch);
            }
            socket.write(
              `>3\r\n$11\r\nunsubscribe\r\n${encodeBulk(ch)}:${socket.subscribedCount}\r\n`,
            );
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
    async close() {
      for (const sock of activeSockets) sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createMockRedisBus() {
  const listeners = new Map();

  const pub = {
    isReady: true,
    async publish(channel, message) {
      const subs = listeners.get(channel) || new Set();
      for (const fn of subs) {
        fn(message, channel);
      }
      return subs.size;
    },
  };

  const subEmitter = new EventEmitter();
  const sub = Object.assign(subEmitter, {
    isReady: true,
    isOpen: true,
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

  return { pub, sub };
}

function createWsRecorder(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(url, options);

    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString('utf8')));
    });

    ws.once('open', () => {
      resolve({ ws, messages });
    });

    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      res.on('end', () => {
        let parsedBody = body;
        try {
          parsedBody = JSON.parse(body);
        } catch {
          // leave as string
        }
        const err = new Error(`Unexpected server response: ${res.statusCode}`);
        err.statusCode = res.statusCode;
        err.body = parsedBody;
        reject(err);
      });
    });

    ws.once('error', (err) => {
      reject(err);
    });
  });
}

function buildSyntheticBallEvent(matchId, seq, totalRuns = seq * 2, eventId = `evt-${seq}`) {
  return {
    eventId,
    eventType: 'DELIVERY_RECORDED',
    matchId,
    seq,
    timestamp: new Date().toISOString(),
    payload: {
      ball: {
        id: `ball-${seq}`,
        matchId,
        innings: 1,
        seq,
        over: Math.floor((seq - 1) / 6),
        ballNumber: ((seq - 1) % 6) + 1,
        batter: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        bowler: 'Mitchell Starc',
        batterRuns: 2,
        extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
        totalRuns: 2,
        isLegal: true,
        deliveryType: 'normal',
        wicket: { isWicket: false, kind: null, dismissedBatter: null, newBatter: null },
        timestamp: new Date().toISOString(),
      },
      scoreboard: {
        matchId,
        teamA: 'India',
        teamB: 'Australia',
        oversLimit: 20,
        status: 'live',
        currentInnings: 1,
        battingTeam: 'India',
        bowlingTeam: 'Australia',
        totalRuns,
        wickets: 0,
        legalBalls: seq,
        currentOver: Math.floor(seq / 6),
        ballInOver: seq % 6,
        overs: `${Math.floor(seq / 6)}.${seq % 6}`,
        striker: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        lastSeq: seq,
        target: null,
        winner: null,
        result: null,
      },
    },
  };
}

describe('Phase 5 — WebSocket & Live Scoreboard', () => {
  let prevJwtSecret;
  let prevJwtExpiresIn;
  let adminUser;
  let fanUser;
  let adminToken;
  let fanToken;

  beforeAll(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await Promise.all([User.init(), Match.init(), Ball.init(), Outbox.init()]);
  });

  beforeEach(async () => {
    clearUsedWebSocketTickets();
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    [adminUser, fanUser] = await User.create([
      { name: 'Scorer Admin', email: 'admin@example.com', passwordHash, role: 'admin' },
      { name: 'Cricket Fan', email: 'fan@example.com', passwordHash, role: 'fan' },
    ]);

    adminToken = signAuthToken(adminUser);
    fanToken = signAuthToken(fanUser);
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

  async function createTestServer({ wsOptions = {}, bus = createMockRedisBus() } = {}) {
    const app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });
    const httpServer = http.createServer(app);
    const subscriptionManager = createMatchSubscriptionManager({
      getSubscriberClient: () => bus.sub,
    });
    const wsService = createWebSocketService({
      httpServer,
      subscriptionManager,
      ...wsOptions,
    });
    const publisher = createOutboxPublisher({
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      pollIntervalMs: 25,
    });

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    await publisher.start();

    return {
      app,
      port,
      wsBaseUrl: `ws://127.0.0.1:${port}/ws`,
      bus,
      subscriptionManager,
      wsService,
      publisher,
      async stop() {
        await wsService.close();
        await publisher.stop();
        await subscriptionManager.shutdown();
        await new Promise((resolve) => httpServer.close(resolve));
      },
    };
  }

  async function createSampleMatch(overrides = {}) {
    const match = await Match.create({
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
    return match;
  }

  it('authenticates WebSocket via single-use ticket and rejects invalid/missing/expired credentials and bad params', async () => {
    const srv = await createTestServer();
    try {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      // 1. Issue short-lived ticket over authenticated HTTP endpoint
      const ticketRes = await request(srv.app)
        .post('/api/auth/ws-ticket')
        .set('Authorization', `Bearer ${fanToken}`);
      expect(ticketRes.status).toBe(200);
      expect(typeof ticketRes.body.ticket).toBe('string');
      expect(ticketRes.body.expiresInSeconds).toBe(30);

      // 2. Successful authenticated connection with ticket
      const { ws, messages } = await createWsRecorder(
        `${srv.wsBaseUrl}?matchId=${matchId}&since=0&ticket=${encodeURIComponent(ticketRes.body.ticket)}`,
      );
      await vi.waitFor(() => {
        expect(messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(messages.some((m) => m.type === 'match_status')).toBe(true);
      });
      ws.close();

      // 3. Reusing the same single-use ticket is rejected
      await expect(
        createWsRecorder(
          `${srv.wsBaseUrl}?matchId=${matchId}&since=0&ticket=${encodeURIComponent(ticketRes.body.ticket)}`,
        ),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 4. Missing credentials rejected
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&since=0`),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 5. Long-lived access JWT in query param rejected
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&token=${encodeURIComponent(fanToken)}`),
      ).rejects.toMatchObject({ statusCode: 401 });
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&ticket=${encodeURIComponent(fanToken)}`),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 6. Invalid JWT in Authorization header rejected
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}`, {
          headers: { Authorization: 'Bearer invalid.jwt.token' },
        }),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 7. Expired JWT in Authorization header & expired ticket rejected
      const expiredJwt = jwt.sign({ sub: fanUser._id.toString(), role: 'fan' }, TEST_JWT_SECRET, {
        expiresIn: '-1s',
      });
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}`, {
          headers: { Authorization: `Bearer ${expiredJwt}` },
        }),
      ).rejects.toMatchObject({ statusCode: 401 });

      const expiredTicket = issueWebSocketTicket(
        { id: fanUser._id.toString(), role: 'fan' },
        { ttlSeconds: -1 },
      );
      await expect(
        createWsRecorder(
          `${srv.wsBaseUrl}?matchId=${matchId}&ticket=${encodeURIComponent(expiredTicket.ticket)}`,
        ),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 8. Invalid matchId and non-existent matchId rejected
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=not-valid`, {
          headers: { Authorization: `Bearer ${fanToken}` },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=507f1f77bcf86cd799439099`, {
          headers: { Authorization: `Bearer ${fanToken}` },
        }),
      ).rejects.toMatchObject({ statusCode: 404 });

      // 9. Invalid since value rejected
      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&since=-5`, {
          headers: { Authorization: `Bearer ${fanToken}` },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&since=abc`, {
          headers: { Authorization: `Bearer ${fanToken}` },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    } finally {
      await srv.stop();
    }
  });

  it('broadcasts live deliveries with match isolation, multiple clients, duplicate filtering, and client ping/error handling (mocked Redis)', async () => {
    const srv = await createTestServer();
    try {
      const match1 = await createSampleMatch({ teamA: 'India', teamB: 'Australia' });
      const match2 = await createSampleMatch({ teamA: 'England', teamB: 'New Zealand', battingTeam: 'England', bowlingTeam: 'New Zealand' });
      const id1 = match1._id.toString();
      const id2 = match2._id.toString();

      const fanA = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${id1}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      const fanB = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${id1}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      const fanC = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${id2}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });

      await vi.waitFor(() => {
        expect(fanA.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(fanB.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(fanC.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      // Score a delivery on Match 1 -> Fan A & Fan B receive it; Fan C does not
      const res1 = await request(srv.app)
        .post(`/api/matches/${id1}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 });
      expect(res1.status).toBe(201);

      await vi.waitFor(() => {
        expect(fanA.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
        expect(fanB.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
      });

      expect(fanA.messages.find((m) => m.type === 'ball')).toMatchObject({
        type: 'ball',
        matchId: id1,
        seq: 1,
        data: {
          ball: expect.objectContaining({ batterRuns: 4, totalRuns: 4 }),
          scoreboard: expect.objectContaining({ totalRuns: 4, overs: '0.1' }),
        },
      });
      expect(fanC.messages.filter((m) => m.type === 'ball')).toHaveLength(0);

      // Duplicate Redis event with same seq/eventId is filtered out
      const dupEnvelope = buildSyntheticBallEvent(id1, 1, 4, 'dup-evt-1');
      await srv.bus.pub.publish(getMatchChannel(id1), JSON.stringify(dupEnvelope));
      await new Promise((r) => setTimeout(r, 50));
      expect(fanA.messages.filter((m) => m.type === 'ball')).toHaveLength(1);

      // Client ping -> pong, invalid client message -> error
      fanA.ws.send(JSON.stringify({ type: 'ping' }));
      fanA.ws.send('not-json');
      await vi.waitFor(() => {
        expect(fanA.messages.some((m) => m.type === 'pong')).toBe(true);
        expect(fanA.messages.some((m) => m.type === 'error')).toBe(true);
      });

      fanA.ws.close();
      fanB.ws.close();
      fanC.ws.close();
    } finally {
      await srv.stop();
    }
  });

  it('replays missed deliveries in ascending order and handles buffered live events without loss or duplicates (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const match = await createSampleMatch();
    const matchId = match._id.toString();

    // Record 3 historical deliveries before client connects
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 });
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 });
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 6 });

    // Inject a hook that fires AFTER Redis subscription is active and BEFORE MongoDB replay query:
    // - Re-emits seq=3 (overlapping with replay -> must NOT duplicate)
    // - Emits seq=4 (new live event arriving mid-replay -> must NOT be lost)
    let injectedDuringReplay = false;
    const srv = await createTestServer({
      bus,
      wsOptions: {
        async beforeReplayQuery() {
          if (injectedDuringReplay) return;
          injectedDuringReplay = true;
          await bus.pub.publish(
            getMatchChannel(matchId),
            JSON.stringify(buildSyntheticBallEvent(matchId, 3, 11, 'overlap-3')),
          );
          await bus.pub.publish(
            getMatchChannel(matchId),
            JSON.stringify(buildSyntheticBallEvent(matchId, 4, 13, 'live-4')),
          );
        },
      },
    });

    try {
      const client = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&since=1`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });

      await vi.waitFor(() => {
        expect(client.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      const ballSeqs = client.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
      expect(ballSeqs).toEqual([2, 3, 4]);

      const syncMsg = client.messages.find((m) => m.type === 'sync_complete');
      expect(syncMsg.data).toEqual({
        since: 1,
        lastSyncedSeq: 4,
        replayedCount: 3,
      });

      client.ws.close();
    } finally {
      await srv.stop();
    }
  });

  it('orders out-of-order events and recovers missing sequence gaps from MongoDB history (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const srv = await createTestServer({ bus });
    try {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 });

      const client = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}&since=0`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      await vi.waitFor(() => {
        expect(client.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      // Persist seq=2 and seq=3 directly in MongoDB without going through publisher,
      // then publish seq=4 over Redis -> server detects gap (lastSent=1, received=4)
      // and recovers 2 and 3 from MongoDB before delivering 4 in order.
      await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 2 });
      await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 });
      await Outbox.updateMany({ matchId }, { $set: { status: 'published', publishedAt: new Date() } });

      await bus.pub.publish(
        getMatchChannel(matchId),
        JSON.stringify(buildSyntheticBallEvent(matchId, 4, 9, 'gap-4')),
      );

      await vi.waitFor(() => {
        expect(client.messages.filter((m) => m.type === 'ball')).toHaveLength(4);
      });
      expect(client.messages.filter((m) => m.type === 'ball').map((m) => m.seq)).toEqual([
        1, 2, 3, 4,
      ]);

      // Out-of-order Redis arrivals without DB persistence yet: 6 arrives before 5 -> holds 6 until 5 arrives
      await bus.pub.publish(
        getMatchChannel(matchId),
        JSON.stringify(buildSyntheticBallEvent(matchId, 6, 13, 'ooo-6')),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(client.messages.filter((m) => m.type === 'ball').map((m) => m.seq)).toEqual([
        1, 2, 3, 4,
      ]);

      await bus.pub.publish(
        getMatchChannel(matchId),
        JSON.stringify(buildSyntheticBallEvent(matchId, 5, 11, 'ooo-5')),
      );

      await vi.waitFor(() => {
        expect(client.messages.filter((m) => m.type === 'ball')).toHaveLength(6);
      });
      expect(client.messages.filter((m) => m.type === 'ball').map((m) => m.seq)).toEqual([
        1, 2, 3, 4, 5, 6,
      ]);

      client.ws.close();
    } finally {
      await srv.stop();
    }
  });

  it('cleans up disconnected clients, enforces heartbeat timeouts, isolates slow clients, and shuts down gracefully (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    let simulatedBufferedAmount = 0;

    const srv = await createTestServer({
      bus,
      wsOptions: {
        heartbeatIntervalMs: 0,
        maxBufferedAmountBytes: 100,
        getBufferedAmount(ws, conn) {
          return conn?.user?.role === 'admin' ? simulatedBufferedAmount : ws.bufferedAmount;
        },
      },
    });

    try {
      const match = await createSampleMatch();
      const matchId = match._id.toString();

      const healthyClient = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      const slowClient = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      await vi.waitFor(() => {
        expect(healthyClient.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(slowClient.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(srv.wsService.getStats().totalConnections).toBe(2);
      });

      // 1. Slow-client exceeds send-buffer limit -> terminated without blocking healthyClient
      simulatedBufferedAmount = 500;
      const slowClosed = new Promise((resolve) => slowClient.ws.once('close', resolve));

      await bus.pub.publish(
        getMatchChannel(matchId),
        JSON.stringify(buildSyntheticBallEvent(matchId, 1, 2, 'slow-test-1')),
      );

      await slowClosed;
      await vi.waitFor(() => {
        expect(healthyClient.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
        expect(srv.wsService.getStats().totalConnections).toBe(1);
      });

      // 2. Heartbeat timeout removes unresponsive client and deletes empty room
      const silentWs = new WebSocket(`${srv.wsBaseUrl}?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      // Prevent automatic pong replies by closing socket transport silently? Actually ws auto-replies to ping,
      // so verify runHeartbeatCheck marks isAlive=false on 1st tick and terminates if no pong arrives before 2nd tick.
      await new Promise((resolve) => silentWs.once('open', resolve));
      await vi.waitFor(() => {
        expect(srv.wsService.getStats().totalConnections).toBe(2);
      });

      // Drop outgoing PONG frames from silentWs so server heartbeat detects dead connection
      silentWs._socket.write = () => true;
      const silentClosed = new Promise((resolve) => silentWs.once('close', resolve));
      srv.wsService.runHeartbeatCheck(); // marks isAlive=false and sends ping
      await new Promise((r) => setTimeout(r, 30));
      srv.wsService.runHeartbeatCheck(); // no pong received -> terminates silentWs
      await silentClosed;

      await vi.waitFor(() => {
        expect(srv.wsService.getStats().totalConnections).toBe(1);
      });

      // 3. Disconnect remaining client -> empty room deleted & Redis unsubscribed
      const healthyClosed = new Promise((resolve) => healthyClient.ws.once('close', resolve));
      healthyClient.ws.close();
      await healthyClosed;

      await vi.waitFor(() => {
        expect(srv.wsService.getStats()).toEqual({
          roomCount: 0,
          totalConnections: 0,
          roomCounts: {},
        });
        expect(srv.subscriptionManager.getActiveChannels()).toEqual([]);
      });

      // 4. Graceful server shutdown closes active connections
      const activeClient = await createWsRecorder(`${srv.wsBaseUrl}?matchId=${matchId}`, {
        headers: { Authorization: `Bearer ${fanToken}` },
      });
      await vi.waitFor(() => {
        expect(srv.wsService.getStats().totalConnections).toBe(1);
      });
      const shutdownClosed = new Promise((resolve) => activeClient.ws.once('close', resolve));
      await srv.wsService.close();
      await shutdownClosed;
      expect(srv.wsService.getStats().totalConnections).toBe(0);
    } finally {
      await srv.stop();
    }
  });

  it('broadcasts deliveries across two independent HTTP/WebSocket backend instances via RESP Pub/Sub server', async () => {
    const respServer = startInProcessRespPubSubServer();
    const redisPort = await respServer.listen();
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    const pubA = createClient({ url: redisUrl });
    const subA = createClient({ url: redisUrl });
    const pubB = createClient({ url: redisUrl });
    const subB = createClient({ url: redisUrl });

    await Promise.all([pubA.connect(), subA.connect(), pubB.connect(), subB.connect()]);

    const appA = createApp();
    const httpA = http.createServer(appA);
    const subMgrA = createMatchSubscriptionManager({ getSubscriberClient: () => subA });
    const wsA = createWebSocketService({ httpServer: httpA, subscriptionManager: subMgrA });
    const publisherA = createOutboxPublisher({
      workerId: 'backend-a',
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

      // Fan A connects to Backend A; Fan B connects to Backend B (using tickets issued by respective/different instances)
      const ticketA = await request(appA)
        .post('/api/auth/ws-ticket')
        .set('Authorization', `Bearer ${fanToken}`);
      const ticketB = await request(appB)
        .post('/api/auth/ws-ticket')
        .set('Authorization', `Bearer ${fanToken}`);

      const fanA = await createWsRecorder(
        `ws://127.0.0.1:${portA}/ws?matchId=${matchId}&ticket=${encodeURIComponent(ticketA.body.ticket)}`,
      );
      const fanB = await createWsRecorder(
        `ws://127.0.0.1:${portB}/ws?matchId=${matchId}&ticket=${encodeURIComponent(ticketB.body.ticket)}`,
      );

      await vi.waitFor(() => {
        expect(fanA.messages.some((m) => m.type === 'sync_complete')).toBe(true);
        expect(fanB.messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      // Scoring request hits Backend A ONLY
      const scoreRes = await request(appA)
        .post(`/api/matches/${matchId}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ bowler: 'Mitchell Starc', deliveryType: 'normal', batterRuns: 6 });
      expect(scoreRes.status).toBe(201);

      // Both Fan A (on Backend A) and Fan B (on Backend B) receive the live ball event
      await vi.waitFor(
        () => {
          expect(fanA.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
          expect(fanB.messages.filter((m) => m.type === 'ball')).toHaveLength(1);
        },
        { timeout: 3000 },
      );

      expect(fanA.messages.find((m) => m.type === 'ball')).toMatchObject({
        type: 'ball',
        matchId,
        seq: 1,
        data: {
          ball: expect.objectContaining({ batterRuns: 6, totalRuns: 6 }),
          scoreboard: expect.objectContaining({ totalRuns: 6, overs: '0.1' }),
        },
      });
      expect(fanB.messages.find((m) => m.type === 'ball')).toMatchObject({
        type: 'ball',
        matchId,
        seq: 1,
        data: {
          ball: expect.objectContaining({ batterRuns: 6, totalRuns: 6 }),
          scoreboard: expect.objectContaining({ totalRuns: 6, overs: '0.1' }),
        },
      });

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
      await Promise.allSettled([pubA.quit(), subA.quit(), pubB.quit(), subB.quit()]);
      await respServer.close();
    }
  });
});
