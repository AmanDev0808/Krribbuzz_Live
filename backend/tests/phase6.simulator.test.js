import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import bcrypt from 'bcrypt';
import { createClient } from 'redis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { getSimulatorConfig } from '../src/config/env.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import { createDeliveryGenerator, pickNextBatter } from '../src/services/deliveryGenerator.js';
import {
  createLeaderElection,
  RELEASE_LEASE_LUA,
  RENEW_LEASE_LUA,
} from '../src/services/leaderElection.js';
import {
  recordDelivery,
  registerMatchFencingToken,
  startNewDemoCycle,
} from '../src/services/matchService.js';
import { createMatchSubscriptionManager } from '../src/services/matchSubscriptionManager.js';
import { createOutboxPublisher } from '../src/services/outboxPublisher.js';
import { calculateNextDeliveryState } from '../src/services/scoringEngine.js';
import { createSimulatorService } from '../src/services/simulatorService.js';
import { createWebSocketService } from '../src/services/wsService.js';

const TEST_JWT_SECRET = 'phase6-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase6_test';

/**
 * In-memory Redis store supporting atomic SET NX PX, INCR, INCRBY, GET,
 * and exact ownership-aware Lua scripts for RENEW_LEASE_LUA / RELEASE_LEASE_LUA.
 */
function createMockRedisLeaderStore() {
  const store = new Map();
  let ready = true;
  let nowOffsetMs = 0;

  function now() {
    return Date.now() + nowOffsetMs;
  }

  function getEntry(key) {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      store.delete(key);
      return null;
    }
    return entry;
  }

  const client = {
    get isReady() {
      return ready;
    },
    async get(key) {
      if (!ready) throw new Error('Redis disconnected');
      const entry = getEntry(key);
      return entry ? String(entry.value) : null;
    },
    async set(key, value, opts = {}) {
      if (!ready) throw new Error('Redis disconnected');
      const existing = getEntry(key);
      if (opts.NX && existing) {
        return null;
      }
      const expiresAt = opts.PX ? now() + opts.PX : null;
      store.set(key, { value: String(value), expiresAt });
      return 'OK';
    },
    async incr(key) {
      return this.incrBy(key, 1);
    },
    async incrBy(key, delta) {
      if (!ready) throw new Error('Redis disconnected');
      const existing = getEntry(key);
      const current = existing ? Number(existing.value) : 0;
      const next = current + delta;
      store.set(key, { value: String(next), expiresAt: existing?.expiresAt ?? null });
      return next;
    },
    async eval(script, { keys = [], arguments: args = [] } = {}) {
      if (!ready) throw new Error('Redis disconnected');
      const key = keys[0];
      const existing = getEntry(key);

      if (script === RENEW_LEASE_LUA) {
        const [owner, ttlMs] = args;
        if (existing && String(existing.value) === String(owner)) {
          store.set(key, { value: existing.value, expiresAt: now() + Number(ttlMs) });
          return 1;
        }
        return 0;
      }

      if (script === RELEASE_LEASE_LUA) {
        const [owner] = args;
        if (existing && String(existing.value) === String(owner)) {
          store.delete(key);
          return 1;
        }
        return 0;
      }

      throw new Error('Unsupported Lua script in mock');
    },
  };

  return {
    client,
    setReady(val) {
      ready = val;
    },
    advanceTime(ms) {
      nowOffsetMs += ms;
    },
    peek(key) {
      return getEntry(key)?.value ?? null;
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

describe('Phase 6 — Continuous Match Simulator, Leadership & Fencing Tokens', () => {
  let prevJwtSecret;
  let prevJwtExpiresIn;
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
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    const fan = await User.create({
      name: 'Demo Fan',
      email: 'demofan@example.com',
      passwordHash,
      role: 'fan',
    });
    fanToken = signAuthToken(fan);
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

  async function createDemoMatch(overrides = {}) {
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
      cycleNumber: 1,
      fencingToken: 0,
      isDemo: true,
      ...overrides,
    });
  }

  it('validates simulator environment configuration safely', () => {
    expect(getSimulatorConfig({})).toEqual({
      enabled: false,
      matchId: null,
      deliveryIntervalMs: 2500,
      leaseDurationMs: 10000,
      renewIntervalMs: 3000,
    });

    expect(() =>
      getSimulatorConfig({
        SIMULATOR_ENABLED: 'true',
        SIMULATOR_LEASE_DURATION_MS: '5000',
        SIMULATOR_RENEW_INTERVAL_MS: '5000',
      }),
    ).toThrow(/shorter than SIMULATOR_LEASE_DURATION_MS/i);

    expect(() =>
      getSimulatorConfig({
        SIMULATOR_ENABLED: 'true',
        SIMULATOR_DELIVERY_INTERVAL_MS: '5000',
      }),
    ).toThrow(/at most 3000ms/i);

    expect(() =>
      getSimulatorConfig({
        SIMULATOR_MATCH_ID: 'bad-id',
      }),
    ).toThrow(/valid 24-character ObjectId/i);
  });

  it('enforces exclusive Redis lease acquisition, ownership-aware renewal/release, and lease expiry takeover (mocked Redis)', async () => {
    const redisStore = createMockRedisLeaderStore();
    const matchId = '507f1f77bcf86cd799439011';

    const leaderA = createLeaderElection({
      matchId,
      instanceId: 'backend-a',
      leaseDurationMs: 1000,
      getRedisClient: () => redisStore.client,
    });
    const leaderB = createLeaderElection({
      matchId,
      instanceId: 'backend-b',
      leaseDurationMs: 1000,
      getRedisClient: () => redisStore.client,
    });

    // Instance A acquires lease -> token 1
    const acqA = await leaderA.acquire();
    expect(acqA).toMatchObject({ acquired: true, fencingToken: 1, instanceId: 'backend-a' });
    expect(await leaderA.isOwner()).toBe(true);
    expect(await leaderB.isOwner()).toBe(false);

    // Instance B cannot acquire active lease
    const acqB = await leaderB.acquire();
    expect(acqB).toMatchObject({ acquired: false, reason: 'lease_held_by_other' });

    // Renewal succeeds for owner A, fails for non-owner B
    expect(await leaderA.renew()).toBe(true);
    expect(await leaderB.renew()).toBe(false);

    // Non-owner B cannot release A's lease
    expect(await leaderB.release()).toBe(false);
    expect(await leaderA.isOwner()).toBe(true);

    // Simulate lease expiration -> Instance B acquires with strictly newer token 2
    redisStore.advanceTime(1200);
    expect(await leaderA.isOwner()).toBe(false);

    const takeoverB = await leaderB.acquire();
    expect(takeoverB).toMatchObject({ acquired: true, fencingToken: 2, instanceId: 'backend-b' });
    expect(await leaderB.isOwner()).toBe(true);

    // Owner B releases cleanly -> now A can re-acquire with token 3
    expect(await leaderB.release()).toBe(true);
    const reAcqA = await leaderA.acquire();
    expect(reAcqA).toMatchObject({ acquired: true, fencingToken: 3 });

    // Redis disconnection causes ownership check to return false
    redisStore.setReady(false);
    expect(await leaderA.isOwner()).toBe(false);
  });

  it('registers fencing tokens in MongoDB and rejects stale-leader and mid-flight takeover writes', async () => {
    const match = await createDemoMatch();
    const matchId = match._id.toString();

    // Register token 1 for backend-a
    const reg1 = await registerMatchFencingToken(matchId, {
      leaderId: 'backend-a',
      fencingToken: 1,
    });
    expect(reg1.fencingToken).toBe(1);
    expect(reg1.leaderId).toBe('backend-a');

    // Token 1 can persist a delivery
    const res1 = await recordDelivery(
      matchId,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
      { fencingToken: 1 },
    );
    expect(res1.ball.seq).toBe(1);

    // Takeover: backend-b registers newer token 2
    const reg2 = await registerMatchFencingToken(matchId, {
      leaderId: 'backend-b',
      fencingToken: 2,
    });
    expect(reg2.fencingToken).toBe(2);
    expect(reg2.leaderId).toBe('backend-b');

    // Stale token 1 cannot register again and cannot persist a delivery
    await expect(
      registerMatchFencingToken(matchId, { leaderId: 'backend-a', fencingToken: 1 }),
    ).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN', statusCode: 409 });

    await expect(
      recordDelivery(
        matchId,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 6 },
        { fencingToken: 1 },
      ),
    ).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN', statusCode: 409 });

    // Simulate concurrent takeover mid-flight: backend-a read token 2, then backend-b registered token 3 before match update
    await expect(
      recordDelivery(
        matchId,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 2 },
        {
          fencingToken: 2,
          async onBeforeMatchUpdate() {
            await registerMatchFencingToken(matchId, {
              leaderId: 'backend-c',
              fencingToken: 3,
            });
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN', statusCode: 409 });

    // Only seq 1 should exist; stale mid-flight write rolled back Ball and Outbox cleanly
    expect(await Ball.countDocuments({ matchId })).toBe(1);
    expect(
      await Outbox.countDocuments({ matchId, eventType: 'DELIVERY_RECORDED' }),
    ).toBe(1);
    expect((await Match.findById(matchId)).fencingToken).toBe(3);
  });

  it('generates valid varied deliveries and supports deterministic injection compatible with Phase 3', () => {
    const matchObj = {
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      totalRuns: 10,
      wickets: 2,
      legalBalls: 12,
      currentOver: 2,
      ballInOver: 0,
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      lastSeq: 12,
      target: null,
    };

    // Exercise randomized generator across 200 samples with varied RNG rolls
    const gen = createDeliveryGenerator();
    for (let i = 0; i < 200; i += 1) {
      const delivery = gen.generateDelivery(matchObj);
      const result = calculateNextDeliveryState(matchObj, delivery);
      expect(result.ball.seq).toBe(13);
    }

    // Deterministic scripted delivery sequence
    const scripted = createDeliveryGenerator({
      scriptedDeliveries: [
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 },
        { bowler: 'Starc', deliveryType: 'wide', extraRuns: 0 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 6 },
      ],
    });
    expect(scripted.generateDelivery(matchObj)).toMatchObject({ deliveryType: 'normal', batterRuns: 0 });
    expect(scripted.generateDelivery(matchObj)).toMatchObject({ deliveryType: 'wide', extraRuns: 0 });
    expect(scripted.generateDelivery(matchObj)).toMatchObject({ deliveryType: 'normal', batterRuns: 6 });
  });

  it('selects team-specific batters, excludes dismissed batters, and handles exhausted rosters safely', () => {
    const indianBatters = new Set([
      'Rohit Sharma',
      'Shubman Gill',
      'Virat Kohli',
      'Suryakumar Yadav',
      'KL Rahul',
      'Hardik Pandya',
      'Ravindra Jadeja',
      'Axar Patel',
      'Kuldeep Yadav',
      'Jasprit Bumrah',
      'Mohammed Siraj',
    ]);
    const australianBatters = new Set([
      'Travis Head',
      'Mitchell Marsh',
      'Steve Smith',
      'Marnus Labuschagne',
      'Josh Inglis',
      'Glenn Maxwell',
      'Marcus Stoinis',
      'Pat Cummins',
      'Mitchell Starc',
      'Adam Zampa',
      'Josh Hazlewood',
    ]);

    // 1. Australia never selects an Indian batter and never re-selects dismissed batters
    const ausGen = createDeliveryGenerator({ rng: () => 0.01 });
    let ausMatch = {
      id: 'aus-match-1',
      cycleNumber: 1,
      currentInnings: 2,
      battingTeam: 'Australia',
      bowlingTeam: 'India',
      striker: 'Travis Head',
      nonStriker: 'Mitchell Marsh',
      wickets: 0,
      legalBalls: 0,
      oversLimit: 20,
      currentOver: 0,
    };

    const selectedAus = new Set(['Travis Head', 'Mitchell Marsh']);
    for (let w = 0; w < 9; w += 1) {
      const delivery = ausGen.generateDelivery(ausMatch);
      expect(delivery.wicket?.dismissedBatter).toBeDefined();
      const nextBatter = delivery.wicket?.newBatter;
      expect(nextBatter).toBeDefined();
      expect(indianBatters.has(nextBatter)).toBe(false);
      expect(australianBatters.has(nextBatter)).toBe(true);
      expect(selectedAus.has(nextBatter)).toBe(false);

      selectedAus.add(nextBatter);
      ausMatch = {
        ...ausMatch,
        striker: nextBatter,
        wickets: ausMatch.wickets + 1,
        legalBalls: ausMatch.legalBalls + 1,
      };
    }

    // 2. India still selects valid Indian batters without duplicates
    const indGen = createDeliveryGenerator({ rng: () => 0.01 });
    let indMatch = {
      id: 'ind-match-1',
      cycleNumber: 1,
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      wickets: 0,
      legalBalls: 0,
      oversLimit: 20,
      currentOver: 0,
    };

    const selectedInd = new Set(['Rohit Sharma', 'Shubman Gill']);
    for (let w = 0; w < 9; w += 1) {
      const delivery = indGen.generateDelivery(indMatch);
      const nextBatter = delivery.wicket?.newBatter;
      expect(indianBatters.has(nextBatter)).toBe(true);
      expect(selectedInd.has(nextBatter)).toBe(false);
      selectedInd.add(nextBatter);
      indMatch = {
        ...indMatch,
        striker: nextBatter,
        wickets: indMatch.wickets + 1,
        legalBalls: indMatch.legalBalls + 1,
      };
    }

    // 3. Exhausted batting roster falls back safely to unique team-prefixed batter name
    const exhausted = pickNextBatter(
      {
        battingTeam: 'Australia',
        striker: 'Josh Hazlewood',
        nonStriker: 'Adam Zampa',
        wickets: 9,
      },
      australianBatters,
    );
    expect(exhausted).toBe('Australia Batter 12');
    expect(indianBatters.has(exhausted)).toBe(false);
  });

  it('handles innings transitions and continuous demo cycles while keeping global seq monotonic and leader-gated (mocked Redis)', async () => {
    const redisStore = createMockRedisLeaderStore();
    const match = await createDemoMatch({ oversLimit: 1 });
    const matchId = match._id.toString();

    // Script 1st innings (6 legal fours -> 24 runs -> innings_break), then 2nd innings (chased in 5 balls: 4+4+4+4+6=22? Make 5 sixes=30 -> completed)
    const scripted = createDeliveryGenerator({
      scriptedDeliveries: [
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 }, // seq 6 -> innings_break (target 25)
        // Next tick transitions to innings 2!
        { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 }, // seq 7
        { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 }, // seq 8
        { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 }, // seq 9
        { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 }, // seq 10
        { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 }, // seq 11 -> 30 >= 25 -> completed!
        // Next tick starts cycle 2!
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 }, // seq 12 in cycle 2!
      ],
    });

    const sim = createSimulatorService({
      instanceId: 'cycle-leader',
      matchId,
      deliveryIntervalMs: 5_000,
      leaseDurationMs: 5_000,
      renewIntervalMs: 1_000,
      getRedisClient: () => redisStore.client,
      deliveryGenerator: scripted,
      logger: () => {},
    });

    await sim.start();
    // Duplicate start() should be a safe no-op
    await sim.start();
    expect(sim.getStatus()).toMatchObject({ state: 'leading', fencingToken: 1 });

    // 6 balls of 1st innings
    for (let i = 0; i < 6; i += 1) {
      await sim.runDeliveryTick();
    }
    let m = await Match.findById(matchId);
    expect(m.status).toBe('innings_break');
    expect(m.target).toBe(25);
    expect(m.lastSeq).toBe(6);

    // Tick during innings_break -> starts 2nd innings
    await sim.runDeliveryTick();
    m = await Match.findById(matchId);
    expect(m.status).toBe('live');
    expect(m.currentInnings).toBe(2);
    expect(m.battingTeam).toBe('Australia');
    expect(m.totalRuns).toBe(0);

    // 5 sixes chase target -> completed
    for (let i = 0; i < 5; i += 1) {
      await sim.runDeliveryTick();
    }
    m = await Match.findById(matchId);
    expect(m.status).toBe('completed');
    expect(m.cycleNumber).toBe(1);
    expect(m.lastSeq).toBe(11);

    // Stale non-leader cannot initiate cycle transition
    await expect(
      startNewDemoCycle(
        matchId,
        { striker: 'Rohit Sharma', nonStriker: 'Shubman Gill' },
        { fencingToken: 999 },
      ),
    ).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN', statusCode: 409 });

    // Tick by leader during completed -> starts cycle 2, resets score, keeps lastSeq=11
    await sim.runDeliveryTick();
    m = await Match.findById(matchId);
    expect(m.status).toBe('live');
    expect(m.cycleNumber).toBe(2);
    expect(m.currentInnings).toBe(1);
    expect(m.totalRuns).toBe(0);
    expect(m.lastSeq).toBe(11);

    // Next delivery in cycle 2 gets global seq=12
    await sim.runDeliveryTick();
    m = await Match.findById(matchId);
    expect(m.lastSeq).toBe(12);
    expect(m.totalRuns).toBe(1);

    const balls = await Ball.find({ matchId }).sort({ seq: 1 });
    expect(balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    await sim.stop();
  });

  it('handles standby, leader takeover on shutdown/failure, Redis disconnection, and clean timer shutdown (mocked Redis)', async () => {
    const redisStore = createMockRedisLeaderStore();
    const match = await createDemoMatch();
    const matchId = match._id.toString();

    const simA = createSimulatorService({
      instanceId: 'backend-a',
      matchId,
      deliveryIntervalMs: 35,
      leaseDurationMs: 400,
      renewIntervalMs: 100,
      standbyRetryMs: 40,
      getRedisClient: () => redisStore.client,
      logger: () => {},
    });

    const simB = createSimulatorService({
      instanceId: 'backend-b',
      matchId,
      deliveryIntervalMs: 35,
      leaseDurationMs: 400,
      renewIntervalMs: 100,
      standbyRetryMs: 40,
      getRedisClient: () => redisStore.client,
      logger: () => {},
    });

    try {
      await simA.start();
      await simB.start();

      expect(simA.getStatus().state).toBe('leading');
      expect(simB.getStatus().state).toBe('standby');

      // Wait for Backend A to produce at least 2 deliveries
      await vi.waitFor(
        async () => {
          const m = await Match.findById(matchId);
          expect(m.lastSeq).toBeGreaterThanOrEqual(2);
          expect(m.leaderId).toBe('backend-a');
        },
        { timeout: 3000 },
      );

      // Stop Backend A -> releases lease -> Backend B automatically takes over with newer token
      await simA.stop();
      expect(simA.getStatus().state).toBe('stopped');

      await vi.waitFor(
        () => {
          expect(simB.getStatus().state).toBe('leading');
          expect(simB.getStatus().fencingToken).toBe(2);
        },
        { timeout: 3000 },
      );

      const seqAtTakeover = (await Match.findById(matchId)).lastSeq;
      await vi.waitFor(
        async () => {
          const m = await Match.findById(matchId);
          expect(m.lastSeq).toBeGreaterThan(seqAtTakeover);
          expect(m.leaderId).toBe('backend-b');
        },
        { timeout: 3000 },
      );

      // Redis outage -> Backend B stops producing and steps down to standby
      redisStore.setReady(false);
      await vi.waitFor(
        () => {
          expect(simB.getStatus().state).toBe('standby');
        },
        { timeout: 3000 },
      );

      const seqDuringOutage = (await Match.findById(matchId)).lastSeq;
      await new Promise((r) => setTimeout(r, 120));
      expect((await Match.findById(matchId)).lastSeq).toBe(seqDuringOutage);

      await simB.stop();
      const seqAfterStop = (await Match.findById(matchId)).lastSeq;
      await new Promise((r) => setTimeout(r, 100));
      expect((await Match.findById(matchId)).lastSeq).toBe(seqAfterStop);
    } finally {
      await Promise.allSettled([simA.stop(), simB.stop()]);
    }
  });

  it('does not start delivery loop if MongoDB fencing token registration fails (mocked Redis)', async () => {
    const redisStore = createMockRedisLeaderStore();
    const match = await createDemoMatch();
    const matchId = match._id.toString();

    const sim = createSimulatorService({
      instanceId: 'failing-reg-node',
      matchId,
      deliveryIntervalMs: 25,
      leaseDurationMs: 500,
      renewIntervalMs: 100,
      standbyRetryMs: 500,
      getRedisClient: () => redisStore.client,
      registerMatchFencingToken: async () => {
        throw new Error('MongoDB registration failed');
      },
      logger: () => {},
    });

    try {
      await sim.start();
      expect(sim.getStatus().state).toBe('standby');
      expect(sim.getStatus().fencingToken).toBeNull();
      // Redis lease must have been released so another node can acquire
      expect(redisStore.peek(`simulator:match:${matchId}:leader`)).toBeNull();
      await new Promise((r) => setTimeout(r, 80));
      expect(await Ball.countDocuments({ matchId })).toBe(0);
    } finally {
      await sim.stop();
    }
  });

  it('integrates Phase 6 simulator -> Phase 3 scoring -> Phase 4 Outbox/RESP -> Phase 5 WebSocket broadcast', async () => {
    const respServer = startInProcessRespPubSubServer();
    const redisPort = await respServer.listen();
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    const pubClient = createClient({ url: redisUrl });
    const subClient = createClient({ url: redisUrl });
    await Promise.all([pubClient.connect(), subClient.connect()]);

    const redisLeaderStore = createMockRedisLeaderStore();

    const app = createApp();
    const httpServer = http.createServer(app);
    const subscriptionManager = createMatchSubscriptionManager({
      getSubscriberClient: () => subClient,
    });
    const wsService = createWebSocketService({
      httpServer,
      subscriptionManager,
    });
    const outboxPublisher = createOutboxPublisher({
      workerId: 'e2e-publisher',
      getPublisherClient: () => pubClient,
      enableChangeStream: false,
      pollIntervalMs: 25,
    });

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const httpPort = httpServer.address().port;
    await outboxPublisher.start();

    const match = await createDemoMatch();
    const matchId = match._id.toString();

    const simulator = createSimulatorService({
      instanceId: 'e2e-sim-leader',
      matchId,
      deliveryIntervalMs: 40,
      leaseDurationMs: 2000,
      renewIntervalMs: 500,
      getRedisClient: () => redisLeaderStore.client,
      deliveryGenerator: createDeliveryGenerator({
        scriptedDeliveries: [
          { bowler: 'Mitchell Starc', deliveryType: 'normal', batterRuns: 4 },
          { bowler: 'Mitchell Starc', deliveryType: 'normal', batterRuns: 6 },
        ],
      }),
      logger: () => {},
    });

    const receivedWsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws?matchId=${matchId}`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    ws.on('message', (raw) => {
      receivedWsMessages.push(JSON.parse(raw.toString('utf8')));
    });

    try {
      await new Promise((resolve) => ws.once('open', resolve));
      await vi.waitFor(() => {
        expect(receivedWsMessages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      await simulator.start();

      await vi.waitFor(
        () => {
          const balls = receivedWsMessages.filter((m) => m.type === 'ball');
          expect(balls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 4000 },
      );

      await simulator.stop();

      const ballMsgs = receivedWsMessages.filter((m) => m.type === 'ball');
      expect(ballMsgs[0]).toMatchObject({
        type: 'ball',
        matchId,
        seq: 1,
        data: {
          ball: expect.objectContaining({ batterRuns: 4, totalRuns: 4 }),
          scoreboard: expect.objectContaining({ cycleNumber: 1, totalRuns: 4, overs: '0.1' }),
        },
      });
      expect(ballMsgs[1]).toMatchObject({
        type: 'ball',
        matchId,
        seq: 2,
        data: {
          ball: expect.objectContaining({ batterRuns: 6, totalRuns: 6 }),
          scoreboard: expect.objectContaining({ cycleNumber: 1, totalRuns: 10, overs: '0.2' }),
        },
      });
    } finally {
      ws.close();
      await simulator.stop();
      await wsService.close();
      await outboxPublisher.stop();
      await subscriptionManager.shutdown();
      await new Promise((resolve) => httpServer.close(resolve));
      await Promise.allSettled([pubClient.quit(), subClient.quit()]);
      await respServer.close();
    }
  });

  it('hydrates dismissed batters from Ball history on restart, caches per innings, retries on failure, and resets on new innings', async () => {
    const redisStore = createMockRedisLeaderStore();
    const match = await createDemoMatch({ oversLimit: 2 });
    const matchId = match._id.toString();

    // Persist 2 wickets in innings 1 before simulated restart (Rohit Sharma & Shubman Gill dismissed)
    await recordDelivery(matchId, {
      bowler: 'Mitchell Starc',
      deliveryType: 'normal',
      batterRuns: 0,
      wicket: { kind: 'bowled', dismissedBatter: 'Rohit Sharma', newBatter: 'Virat Kohli' },
    });
    await recordDelivery(matchId, {
      bowler: 'Mitchell Starc',
      deliveryType: 'normal',
      batterRuns: 0,
      wicket: { kind: 'caught', dismissedBatter: 'Virat Kohli', newBatter: 'Suryakumar Yadav' },
    });

    // Spy on Ball.find to verify caching (1 hydration query per innings) and failure retry
    let failFirstHydration = true;
    const realBallFind = Ball.find.bind(Ball);
    const ballFindSpy = vi.fn((filter) => {
      if (failFirstHydration) {
        failFirstHydration = false;
        throw new Error('Temporary MongoDB read error');
      }
      return realBallFind(filter);
    });
    const BallModelProxy = { find: ballFindSpy };

    const logs = [];
    const generator = createDeliveryGenerator({ rng: () => 0.01 }); // always wicket
    const sim = createSimulatorService({
      instanceId: 'restart-recovery-sim',
      matchId,
      deliveryIntervalMs: 5_000,
      leaseDurationMs: 5_000,
      renewIntervalMs: 1_000,
      BallModel: BallModelProxy,
      getRedisClient: () => redisStore.client,
      deliveryGenerator: generator,
      logger: (level, event, details) => logs.push({ level, event, details }),
    });

    await sim.start();
    try {
      // Tick 1: hydration fails -> must NOT generate a delivery
      const firstAttempt = await sim.runDeliveryTick();
      expect(firstAttempt).toBeNull();
      expect(await Ball.countDocuments({ matchId })).toBe(2);
      expect(logs.some((l) => l.event === 'dismissed_batters_hydration_failed')).toBe(true);

      // Tick 2: hydration retries and succeeds -> selects KL Rahul (not Rohit Sharma / Virat Kohli / Shubman Gill)
      const secondAttempt = await sim.runDeliveryTick();
      expect(secondAttempt).not.toBeNull();
      expect(secondAttempt.ball.wicket.isWicket).toBe(true);
      expect(['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Suryakumar Yadav']).not.toContain(
        secondAttempt.ball.wicket.newBatter,
      );
      expect(secondAttempt.ball.wicket.newBatter).toBe('KL Rahul');
      expect(ballFindSpy).toHaveBeenCalledTimes(2); // 1 failed + 1 succeeded

      // Tick 3: cached for innings 1 -> no additional Ball.find query
      const thirdAttempt = await sim.runDeliveryTick();
      expect(thirdAttempt.ball.wicket.newBatter).toBe('Hardik Pandya');
      expect(ballFindSpy).toHaveBeenCalledTimes(2);

      // Force innings_break -> start 2nd innings (Australia) -> fresh dismissal history
      await Match.updateOne({ _id: match._id }, { $set: { status: 'innings_break' } });
      await sim.runDeliveryTick();

      const inn2Match = await Match.findById(match._id).lean();
      expect(inn2Match.currentInnings).toBe(2);
      expect(inn2Match.battingTeam).toBe('Australia');
      expect(inn2Match.wickets).toBe(0);

      // First wicket in innings 2 picks Australia's #3 (Steve Smith), not Indian batters
      const inn2Delivery = await sim.runDeliveryTick();
      expect(inn2Delivery.ball.wicket.newBatter).toBe('Steve Smith');
      expect(ballFindSpy).toHaveBeenCalledTimes(2);
    } finally {
      await sim.stop();
    }
  });

  it('supports "demo" match ID on REST & WebSocket and admin-only POST /api/matches/:id/simulate', async () => {
    const respServer = startInProcessRespPubSubServer();
    const redisPort = await respServer.listen();
    const pubClient = createClient({ url: `redis://127.0.0.1:${redisPort}` });
    const subClient = createClient({ url: `redis://127.0.0.1:${redisPort}` });
    await Promise.all([pubClient.connect(), subClient.connect()]);

    const app = createApp();
    const httpServer = http.createServer(app);
    const subscriptionManager = createMatchSubscriptionManager({
      getSubscriberClient: () => subClient,
    });
    const wsService = createWebSocketService({
      httpServer,
      subscriptionManager,
    });
    const outboxPublisher = createOutboxPublisher({
      workerId: 'contract-pub',
      getPublisherClient: () => pubClient,
      enableChangeStream: false,
      pollIntervalMs: 30,
    });
    await outboxPublisher.start();

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;

    // 404 when no demo match exists yet
    const missingRes = await request(app).get('/api/matches/demo');
    expect(missingRes.status).toBe(404);

    const demoMatch = await createDemoMatch({ oversLimit: 2 });
    const demoId = demoMatch._id.toString();

    const fanUser = await User.create({
      name: 'Contract Fan',
      email: 'contract-fan@example.com',
      passwordHash: await bcrypt.hash('password123', 4),
      role: 'fan',
    });
    const adminUser = await User.create({
      name: 'Contract Admin',
      email: 'contract-admin@example.com',
      passwordHash: await bcrypt.hash('password123', 4),
      role: 'admin',
    });

    const fanToken = signAuthToken(fanUser);
    const adminToken = signAuthToken(adminUser);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });

    try {
      const wsMessages = [];
      ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      await vi.waitFor(() => {
        expect(wsMessages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      // Unauthenticated -> 401; Fan -> 403; Admin -> 201
      const unauthSim = await request(app).post('/api/matches/demo/simulate');
      expect(unauthSim.status).toBe(401);

      const fanSim = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${fanToken}`);
      expect(fanSim.status).toBe(403);

      const adminSim = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminSim.status).toBe(201);
      expect(adminSim.body.ball.seq).toBe(1);
      expect(adminSim.body.match.id).toBe(demoId);

      // GET /api/matches/demo and /api/matches/demo/balls?since=0
      const getDemoRes = await request(app).get('/api/matches/demo');
      expect(getDemoRes.status).toBe(200);
      expect(getDemoRes.body.match.id).toBe(demoId);
      expect(getDemoRes.body.match.lastSeq).toBe(1);

      const ballsRes = await request(app).get('/api/matches/demo/balls?since=0');
      expect(ballsRes.status).toBe(200);
      expect(ballsRes.body.balls).toHaveLength(1);
      expect(ballsRes.body.balls[0].seq).toBe(1);

      // WebSocket on matchId=demo receives the live ball
      await vi.waitFor(() => {
        expect(wsMessages.some((m) => m.type === 'ball' && m.seq === 1)).toBe(true);
      });
      const ballMsg = wsMessages.find((m) => m.type === 'ball' && m.seq === 1);
      expect(ballMsg.matchId).toBe(demoId);
    } finally {
      ws.close();
      await wsService.close();
      await outboxPublisher.stop();
      await subscriptionManager.shutdown();
      await new Promise((resolve) => httpServer.close(resolve));
      await Promise.allSettled([pubClient.quit(), subClient.quit()]);
      await respServer.close();
    }
  });

  it('marks configured SIMULATOR_MATCH_ID as isDemo=true and prevents newer non-demo live match from hijacking /demo', async () => {
    const prevSimMatchId = process.env.SIMULATOR_MATCH_ID;
    const simMatch = await Match.create({
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      lastSeq: 5,
      isDemo: false,
    });
    const simMatchId = simMatch._id.toString();

    const newerMatch = await Match.create({
      teamA: 'Mumbai',
      teamB: 'Chennai',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'Mumbai',
      bowlingTeam: 'Chennai',
      striker: 'Suryakumar Yadav',
      nonStriker: 'Tilak Varma',
      lastSeq: 0,
      isDemo: false,
    });

    process.env.SIMULATOR_MATCH_ID = simMatchId;

    const redis = createMockRedisLeaderStore();
    const simulator = createSimulatorService({
      instanceId: 'demo-canon-sim',
      matchId: simMatchId,
      redisClient: redis,
      deliveryIntervalMs: 10_000,
    });

    const respServer = startInProcessRespPubSubServer();
    const redisPort = await respServer.listen();
    const pubClient = createClient({ url: `redis://127.0.0.1:${redisPort}` });
    const subClient = createClient({ url: `redis://127.0.0.1:${redisPort}` });
    await Promise.all([pubClient.connect(), subClient.connect()]);

    const subscriptionManager = createMatchSubscriptionManager({
      getSubscriberClient: () => subClient,
    });
    const app = createApp({ getSimulatorService: () => simulator });
    const httpServer = http.createServer(app);
    const wsService = createWebSocketService({ httpServer, subscriptionManager });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const port = httpServer.address().port;

    const fanUser = await User.create({
      name: 'Demo Canon Fan',
      email: `canonfan-${Date.now()}@example.com`,
      passwordHash: 'hashed-password',
      role: 'fan',
    });
    const fanToken = signAuthToken(fanUser);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=5`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    try {
      await simulator.start();

      const [refreshedSim, refreshedNewer] = await Promise.all([
        Match.findById(simMatchId).lean(),
        Match.findById(newerMatch._id).lean(),
      ]);
      expect(refreshedSim.isDemo).toBe(true);
      expect(refreshedSim.lastSeq).toBe(5);
      expect(refreshedNewer.isDemo).toBe(false);

      const getDemoRes = await request(app).get('/api/matches/demo');
      expect(getDemoRes.status).toBe(200);
      expect(getDemoRes.body.match.id).toBe(simMatchId);

      await vi.waitFor(() => {
        expect(messages.some((m) => m.type === 'sync_complete')).toBe(true);
      });
      const syncMsg = messages.find((m) => m.type === 'sync_complete');
      expect(syncMsg.matchId).toBe(simMatchId);
    } finally {
      ws.close();
      await simulator.stop();
      await wsService.close();
      await subscriptionManager.shutdown();
      await new Promise((resolve) => httpServer.close(resolve));
      await Promise.allSettled([pubClient.quit(), subClient.quit()]);
      await respServer.close();
      if (prevSimMatchId === undefined) delete process.env.SIMULATOR_MATCH_ID;
      else process.env.SIMULATOR_MATCH_ID = prevSimMatchId;
    }
  });
});
