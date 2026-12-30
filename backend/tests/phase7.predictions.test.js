import { EventEmitter } from 'node:events';
import http from 'node:http';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { startServer } from '../src/index.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { Prediction } from '../src/models/Prediction.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import { createDeliveryGenerator } from '../src/services/deliveryGenerator.js';
import { recordDelivery, startNewDemoCycle } from '../src/services/matchService.js';
import { createMatchSubscriptionManager } from '../src/services/matchSubscriptionManager.js';
import { createOutboxPublisher } from '../src/services/outboxPublisher.js';
import {
  calculatePredictionPoints,
  createSettlementRecoveryRunner,
  getMatchLeaderboard,
  getMyPredictions,
  recoverPendingOverSettlements,
  runsToBucket,
  settleOverPredictions,
  submitPrediction,
} from '../src/services/predictionService.js';
import { createSimulatorService } from '../src/services/simulatorService.js';
import { createWebSocketService } from '../src/services/wsService.js';

const TEST_JWT_SECRET = 'phase7-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase7_test';

function createMockRedisBus() {
  const listeners = new Map();
  const store = new Map();
  const pub = {
    isReady: true,
    async publish(channel, message) {
      const subs = listeners.get(channel) || new Set();
      for (const fn of subs) fn(message, channel);
      return subs.size;
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value, opts = {}) {
      if (opts.NX && store.has(key)) return null;
      store.set(key, String(value));
      return 'OK';
    },
    async incr(key) {
      const next = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(next));
      return next;
    },
    async eval(_script, { keys = [], arguments: args = [] } = {}) {
      if (store.get(keys[0]) === String(args[0])) {
        if (args.length === 1) store.delete(keys[0]);
        return 1;
      }
      return 0;
    },
  };
  const sub = Object.assign(new EventEmitter(), {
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

describe('Phase 7 — Predictions & Leaderboard', () => {
  let app;
  let prevJwtSecret;
  let prevJwtExpiresIn;
  let adminUser;
  let fan1;
  let fan2;
  let fan3;
  let adminToken;
  let fan1Token;
  let fan2Token;
  let fan3Token;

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
      Prediction.init(),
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
      Prediction.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    [adminUser, fan1, fan2, fan3] = await User.create([
      { name: 'Scorer Admin', email: 'admin@example.com', passwordHash, role: 'admin' },
      { name: 'Fan One', email: 'fan1@example.com', passwordHash, role: 'fan' },
      { name: 'Fan Two', email: 'fan2@example.com', passwordHash, role: 'fan' },
      { name: 'Fan Three', email: 'fan3@example.com', passwordHash, role: 'fan' },
    ]);

    adminToken = signAuthToken(adminUser);
    fan1Token = signAuthToken(fan1);
    fan2Token = signAuthToken(fan2);
    fan3Token = signAuthToken(fan3);
  });

  afterAll(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
      Prediction.deleteMany({}),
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
      oversLimit: 5,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      cycleNumber: 1,
      lockedOver: 0,
      fencingToken: 0,
      isDemo: true,
      ...overrides,
    });
  }

  it('maps runs to buckets and calculates exact, adjacent, and incorrect points', () => {
    expect(runsToBucket(0)).toBe(0);
    expect(runsToBucket(5)).toBe(0);
    expect(runsToBucket(6)).toBe(1);
    expect(runsToBucket(10)).toBe(1);
    expect(runsToBucket(11)).toBe(2);
    expect(runsToBucket(24)).toBe(2);

    // Exact match = 10
    expect(calculatePredictionPoints(0, 0)).toBe(10);
    expect(calculatePredictionPoints(1, 1)).toBe(10);
    expect(calculatePredictionPoints(2, 2)).toBe(10);

    // Adjacent = 3
    expect(calculatePredictionPoints(0, 1)).toBe(3);
    expect(calculatePredictionPoints(1, 0)).toBe(3);
    expect(calculatePredictionPoints(1, 2)).toBe(3);
    expect(calculatePredictionPoints(2, 1)).toBe(3);

    // Non-adjacent = 0
    expect(calculatePredictionPoints(0, 2)).toBe(0);
    expect(calculatePredictionPoints(2, 0)).toBe(0);
  });

  it('validates prediction submission, auth, JWT identity, and rejects invalid/completed requests', async () => {
    const match = await createSampleMatch({ oversLimit: 5 });
    const matchId = match._id.toString();

    // Unauthenticated -> 401
    const unauth = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .send({ innings: 1, over: 1, bucket: 1 });
    expect(unauth.status).toBe(401);

    // Admin is not allowed on fan prediction endpoint -> 403
    const adminAttempt = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ innings: 1, over: 1, bucket: 1 });
    expect(adminAttempt.status).toBe(403);

    // Valid fan submission; client-supplied userId & cycleNumber are ignored
    const valid = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({
        innings: 1,
        over: 1,
        bucket: 1,
        userId: fan2._id.toString(),
        cycleNumber: 99,
      });
    expect(valid.status).toBe(201);
    expect(valid.body.prediction).toMatchObject({
      matchId,
      cycleNumber: 1,
      userId: fan1._id.toString(),
      innings: 1,
      over: 1,
      bucket: 1,
      pointsAwarded: 0,
      status: 'pending',
      actualRuns: null,
    });

    // Invalid bucket, innings, over
    expect(
      (
        await request(app)
          .post(`/api/matches/${matchId}/predictions`)
          .set('Authorization', `Bearer ${fan2Token}`)
          .send({ innings: 1, over: 1, bucket: 3 })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post(`/api/matches/${matchId}/predictions`)
          .set('Authorization', `Bearer ${fan2Token}`)
          .send({ innings: 3, over: 1, bucket: 1 })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post(`/api/matches/${matchId}/predictions`)
          .set('Authorization', `Bearer ${fan2Token}`)
          .send({ innings: 1, over: 0, bucket: 1 })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post(`/api/matches/${matchId}/predictions`)
          .set('Authorization', `Bearer ${fan2Token}`)
          .send({ innings: 1, over: 6, bucket: 1 })
      ).status,
    ).toBe(400);

    // Completed match -> 409
    const doneMatch = await createSampleMatch({ status: 'completed' });
    const doneRes = await request(app)
      .post(`/api/matches/${doneMatch._id}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 0 });
    expect(doneRes.status).toBe(409);
    expect(doneRes.body.error.code).toBe('MATCH_COMPLETED');
  });

  it('prevents duplicate predictions including concurrent duplicate requests', async () => {
    const match = await createSampleMatch();
    const matchId = match._id.toString();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/matches/${matchId}/predictions`)
          .set('Authorization', `Bearer ${fan1Token}`)
          .send({ innings: 1, over: 2, bucket: 2 }),
      ),
    );

    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);
    expect(await Prediction.countDocuments({ matchId, userId: fan1._id })).toBe(1);
  });

  it('locks an over on its first delivery (including wide and no-ball) and rejects racing predictions', async () => {
    // 1. Wide as first delivery of over 1 locks over 1
    const matchWide = await createSampleMatch();
    const wideId = matchWide._id.toString();
    await recordDelivery(wideId, { bowler: 'Starc', deliveryType: 'wide', extraRuns: 0 });

    const afterWide = await request(app)
      .post(`/api/matches/${wideId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 1 });
    expect(afterWide.status).toBe(409);
    expect(afterWide.body.error.code).toBe('OVER_ALREADY_STARTED');

    // Over 2 is still open!
    const over2Open = await request(app)
      .post(`/api/matches/${wideId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 2, bucket: 1 });
    expect(over2Open.status).toBe(201);

    // 2. No-ball as first delivery of over 1 locks over 1
    const matchNb = await createSampleMatch();
    const nbId = matchNb._id.toString();
    await recordDelivery(nbId, { bowler: 'Starc', deliveryType: 'no_ball', batterRuns: 2 });

    const afterNb = await request(app)
      .post(`/api/matches/${nbId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 2 });
    expect(afterNb.status).toBe(409);
    expect(afterNb.body.error.code).toBe('OVER_ALREADY_STARTED');

    // 3. Race condition: prediction reads match before over starts, delivery starts over before prediction locks -> rejected
    const matchRace = await createSampleMatch();
    const raceId = matchRace._id.toString();

    await expect(
      submitPrediction(
        raceId,
        fan1._id.toString(),
        { innings: 1, over: 1, bucket: 0 },
        {
          async onBeforeLock() {
            await recordDelivery(raceId, {
              bowler: 'Starc',
              deliveryType: 'normal',
              batterRuns: 0,
            });
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'OVER_ALREADY_STARTED', statusCode: 409 });

    expect(await Prediction.countDocuments({ matchId: raceId })).toBe(0);
  });

  it('settles completed over including extras, prevents double-awarding, and builds deterministic leaderboard without private fields', async () => {
    const match = await createSampleMatch({ oversLimit: 2 });
    const matchId = match._id.toString();

    // Fan 1 predicts bucket 1 (6-10), Fan 2 predicts bucket 0 (0-5), Fan 3 predicts bucket 2 (11+)
    await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 1 });
    await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: 0 });
    await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan3Token}`)
      .send({ innings: 1, over: 1, bucket: 2 });

    // Bowl over 1 with extras:
    // wide (1) + no_ball+1 (2) + bye(2) + leg_bye(1) + 0 + 0 + 0 + 2 = 8 total runs -> bucket 1
    const deliveries = [
      { bowler: 'Starc', deliveryType: 'wide', extraRuns: 0 }, // 1
      { bowler: 'Starc', deliveryType: 'no_ball', batterRuns: 1 }, // 2
      { bowler: 'Starc', deliveryType: 'bye', extraRuns: 2 }, // 2 (legal 1)
      { bowler: 'Starc', deliveryType: 'leg_bye', extraRuns: 1 }, // 1 (legal 2)
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 }, // 0 (legal 3)
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 }, // 0 (legal 4)
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 }, // 0 (legal 5)
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 2 }, // 2 (legal 6 -> settles over 1!)
    ];

    for (const d of deliveries) {
      await recordDelivery(matchId, d);
    }

    const preds = await Prediction.find({ matchId }).lean();
    const byUser = new Map(preds.map((p) => [p.userId.toString(), p]));

    expect(byUser.get(fan1._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 8,
      actualBucket: 1,
      pointsAwarded: 10, // exact hit
    });
    expect(byUser.get(fan2._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 8,
      actualBucket: 1,
      pointsAwarded: 3, // adjacent
    });
    expect(byUser.get(fan3._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 8,
      actualBucket: 1,
      pointsAwarded: 3, // adjacent
    });

    // Duplicate settlement must not double-award points
    const retrySettle = await settleOverPredictions({
      matchId,
      cycleNumber: 1,
      innings: 1,
      over: 1,
      triggerSeq: 8,
    });
    expect(retrySettle.settledCount).toBe(0);

    // Check leaderboard API & tie-breaking (fan2 vs fan3 both have 3 pts, 0 exact -> sorted by userId ASC)
    const lbRes = await request(app).get(`/api/matches/${matchId}/leaderboard`);
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.leaderboard).toHaveLength(3);
    expect(lbRes.body.leaderboard[0]).toMatchObject({
      rank: 1,
      userId: fan1._id.toString(),
      name: 'Fan One',
      totalPoints: 10,
      exactHits: 1,
    });
    const expectedTieOrder = [fan2._id.toString(), fan3._id.toString()].sort();
    expect(lbRes.body.leaderboard.slice(1).map((r) => r.userId)).toEqual(expectedTieOrder);

    // Verify private fields are never exposed
    const lbJson = JSON.stringify(lbRes.body);
    expect(lbJson).not.toContain('passwordHash');
    expect(lbJson).not.toContain('@example.com');
  });

  it('recovers pending over settlements after a simulated restart', async () => {
    const match = await createSampleMatch({ oversLimit: 2 });
    const matchId = match._id.toString();

    await submitPrediction(matchId, fan1._id.toString(), { innings: 1, over: 1, bucket: 0 });

    // Record 6 legal dot balls with settlement disabled (simulating crash right after ball commit)
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(
        matchId,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 },
        { settlePredictions: false },
      );
    }

    expect((await Prediction.findOne({ matchId })).status).toBe('pending');

    const recovered = await recoverPendingOverSettlements(matchId);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      innings: 1,
      over: 1,
      actualRuns: 0,
      actualBucket: 0,
      settledCount: 1,
    });

    const settled = await Prediction.findOne({ matchId });
    expect(settled.status).toBe('settled');
    expect(settled.pointsAwarded).toBe(10);
  });

  it('separates predictions and cycle leaderboards across demo cycles while keeping overall match leaderboard', async () => {
    const match = await createSampleMatch({ oversLimit: 1 });
    const matchId = match._id.toString();

    // Cycle 1: Fan 1 predicts over 1 bucket 0 (actual 0 -> 10 pts)
    await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 0 });

    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 });
    }
    await Match.findByIdAndUpdate(matchId, { $set: { status: 'completed' } });

    // Start Cycle 2
    await startNewDemoCycle(matchId, { striker: 'Rohit Sharma', nonStriker: 'Shubman Gill' });

    // Same fan can predict innings 1, over 1 again in Cycle 2!
    const cycle2Pred = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 2 });
    expect(cycle2Pred.status).toBe(201);
    expect(cycle2Pred.body.prediction.cycleNumber).toBe(2);

    // Cycle 2 over 1 scores 24 (6 fours -> bucket 2 -> 10 pts)
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 });
    }

    const cycle1Lb = await getMatchLeaderboard(matchId, { cycleNumber: 1 });
    const cycle2Lb = await getMatchLeaderboard(matchId, { cycleNumber: 2 });
    const overallLb = await getMatchLeaderboard(matchId);

    expect(cycle1Lb[0].totalPoints).toBe(10);
    expect(cycle2Lb[0].totalPoints).toBe(10);
    expect(overallLb[0].totalPoints).toBe(20);
    expect(overallLb[0].settledPredictions).toBe(2);
  });

  it('publishes prediction_locked, over_completed, prediction_settled, and leaderboard_updated through Outbox & WebSocket with simulator (mocked Redis)', async () => {
    const bus = createMockRedisBus();
    const httpServer = http.createServer(app);
    const subMgr = createMatchSubscriptionManager({ getSubscriberClient: () => bus.sub });
    const wsService = createWebSocketService({ httpServer, subscriptionManager: subMgr });
    const publisher = createOutboxPublisher({
      workerId: 'phase7-pub',
      getPublisherClient: () => bus.pub,
      enableChangeStream: false,
      pollIntervalMs: 20,
    });

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    await publisher.start();

    const match = await createSampleMatch({ oversLimit: 1 });
    const matchId = match._id.toString();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`, {
      headers: { Authorization: `Bearer ${fan2Token}` },
    });
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString('utf8'))));

    const simulator = createSimulatorService({
      instanceId: 'phase7-sim',
      matchId,
      deliveryIntervalMs: 5_000,
      leaseDurationMs: 5_000,
      renewIntervalMs: 1_000,
      getRedisClient: () => bus.pub,
      deliveryGenerator: createDeliveryGenerator({
        scriptedDeliveries: Array.from({ length: 6 }, () => ({
          bowler: 'Starc',
          deliveryType: 'normal',
          batterRuns: 1,
        })),
      }),
      logger: () => {},
    });

    try {
      await new Promise((resolve) => ws.once('open', resolve));
      await vi.waitFor(() => {
        expect(wsMessages.some((m) => m.type === 'sync_complete')).toBe(true);
      });

      // Fan 1 submits prediction for over 1 (bucket 1: 6-10 runs)
      await request(app)
        .post(`/api/matches/${matchId}/predictions`)
        .set('Authorization', `Bearer ${fan1Token}`)
        .send({ innings: 1, over: 1, bucket: 1 });

      await simulator.start();
      for (let i = 0; i < 6; i += 1) {
        await simulator.runDeliveryTick();
      }

      await vi.waitFor(
        () => {
          expect(wsMessages.some((m) => m.type === 'prediction_locked')).toBe(true);
          expect(wsMessages.some((m) => m.type === 'over_completed')).toBe(true);
          expect(wsMessages.some((m) => m.type === 'prediction_settled')).toBe(true);
          expect(wsMessages.some((m) => m.type === 'leaderboard_updated')).toBe(true);
        },
        { timeout: 3000 },
      );

      // Verify Fan 2 (watching WebSocket) does NOT receive Fan 1's private bucket choice
      const settledMsg = wsMessages.find((m) => m.type === 'prediction_settled');
      expect(settledMsg.data).toMatchObject({
        matchId,
        cycleNumber: 1,
        innings: 1,
        over: 1,
        actualRuns: 6,
        actualBucket: 1,
        settledCount: 1,
      });
      expect(settledMsg.data.bucket).toBeUndefined();
      expect(settledMsg.data.predictions).toBeUndefined();
    } finally {
      ws.close();
      await simulator.stop();
      await wsService.close();
      await publisher.stop();
      await subMgr.shutdown();
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });

  it('wires MongoDB session transactions for submitPrediction on replica-set capable deployments (mocked session)', async () => {
    const fakeSession = {
      withTransaction: vi.fn(async (fn) => fn()),
      endSession: vi.fn(async () => {}),
    };
    const startSessionSpy = vi.spyOn(mongoose, 'startSession').mockResolvedValue(fakeSession);

    const matchDoc = {
      _id: '507f1f77bcf86cd799439011',
      __v: 0,
      cycleNumber: 1,
      currentInnings: 1,
      oversLimit: 20,
      status: 'live',
      lockedOver: 0,
    };

    const fakeMatchModel = {
      findById: vi.fn(() => ({
        session: vi.fn().mockResolvedValue(matchDoc),
      })),
      findOneAndUpdate: vi.fn().mockResolvedValue({ ...matchDoc, __v: 1 }),
    };

    const fakePredictionModel = {
      create: vi.fn(async (docs) => [{ ...docs[0], _id: '507f1f77bcf86cd799439055' }]),
    };

    try {
      const result = await submitPrediction(
        '507f1f77bcf86cd799439011',
        '507f1f77bcf86cd799439022',
        { innings: 1, over: 1, bucket: 1 },
        { MatchModel: fakeMatchModel, PredictionModel: fakePredictionModel },
      );

      expect(result.persistenceMode).toBe('transaction');
      expect(fakeSession.withTransaction).toHaveBeenCalledTimes(1);
      expect(fakeMatchModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ _id: '507f1f77bcf86cd799439011', __v: 0 }),
        { $inc: { __v: 1 } },
        expect.objectContaining({ session: fakeSession }),
      );
      expect(fakePredictionModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ bucket: 1, status: 'pending', cycleNumber: 1 })],
        { session: fakeSession },
      );
      expect(fakeSession.endSession).toHaveBeenCalledTimes(1);
    } finally {
      startSessionSpy.mockRestore();
    }
  });

  it('settles incomplete overs when an innings ends before 6 legal balls (including extras) without double-settling completed overs', async () => {
    const match = await createSampleMatch({ oversLimit: 2, wickets: 9 });
    const matchId = match._id.toString();

    // Exact (bucket 1: 6-10), adjacent (bucket 0: 0-5), and another adjacent (bucket 2: 11+)
    await submitPrediction(matchId, fan1._id.toString(), { innings: 1, over: 1, bucket: 1 });
    await submitPrediction(matchId, fan2._id.toString(), { innings: 1, over: 1, bucket: 0 });
    await submitPrediction(matchId, fan3._id.toString(), { innings: 1, over: 1, bucket: 2 });

    // Incomplete over: wide(1) + no_ball+1(2) + bye(2) + leg_bye(1) + normal(1) + final wicket(0) = 7 runs -> bucket 1
    // Only 4 legal deliveries occurred before the 10th wicket ended the innings!
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'wide', extraRuns: 0 }); // 1
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'no_ball', batterRuns: 1 }); // 2
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'bye', extraRuns: 2 }); // 2 (legal 1)
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'leg_bye', extraRuns: 1 }); // 1 (legal 2)
    await recordDelivery(matchId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 }); // 1 (legal 3)
    const lastRes = await recordDelivery(matchId, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 0,
      wicket: { kind: 'bowled' },
    }); // 0 (legal 4 -> all out -> innings_break)

    expect(lastRes.match.status).toBe('innings_break');
    expect(lastRes.match.legalBalls).toBe(4);
    expect(lastRes.settlement).toMatchObject({
      actualRuns: 7,
      actualBucket: 1,
      settledCount: 3,
    });

    const preds = await Prediction.find({ matchId }).lean();
    const byUser = new Map(preds.map((p) => [p.userId.toString(), p]));
    expect(byUser.get(fan1._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 7,
      actualBucket: 1,
      pointsAwarded: 10,
    });
    expect(byUser.get(fan2._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 7,
      actualBucket: 1,
      pointsAwarded: 3,
    });
    expect(byUser.get(fan3._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 7,
      actualBucket: 1,
      pointsAwarded: 3,
    });

    // Repeated recovery must not double-award points
    const retryRecovery = await recoverPendingOverSettlements(matchId);
    expect(retryRecovery).toHaveLength(0);

    // Completed over that also ends an innings must only settle once
    const matchCompleteOver = await createSampleMatch({ oversLimit: 1 });
    const cId = matchCompleteOver._id.toString();
    await submitPrediction(cId, fan1._id.toString(), { innings: 1, over: 1, bucket: 0 });
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(cId, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 });
    }
    expect(
      await Outbox.countDocuments({ matchId: cId, eventType: 'OVER_COMPLETED' }),
    ).toBe(1);
    expect(
      await Outbox.countDocuments({ matchId: cId, eventType: 'PREDICTION_SETTLED' }),
    ).toBe(1);
  });

  it('settles incomplete overs when the match ends mid-over during a 2nd-innings chase', async () => {
    const match = await createSampleMatch({
      oversLimit: 2,
      currentInnings: 2,
      target: 10,
      battingTeam: 'Australia',
      bowlingTeam: 'India',
      striker: 'Travis Head',
      nonStriker: 'Mitchell Marsh',
    });
    const matchId = match._id.toString();

    // Fan 1 predicts bucket 2 (11+), Fan 2 predicts bucket 0 (0-5, non-adjacent -> 0 pts)
    await submitPrediction(matchId, fan1._id.toString(), { innings: 2, over: 1, bucket: 2 });
    await submitPrediction(matchId, fan2._id.toString(), { innings: 2, over: 1, bucket: 0 });

    // Only 2 legal deliveries: 6 + 6 = 12 >= target 10 -> match completed mid-over!
    await recordDelivery(matchId, { bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 });
    const winRes = await recordDelivery(matchId, {
      bowler: 'Bumrah',
      deliveryType: 'normal',
      batterRuns: 6,
    });

    expect(winRes.match.status).toBe('completed');
    expect(winRes.match.legalBalls).toBe(2);

    const preds = await Prediction.find({ matchId }).lean();
    const byUser = new Map(preds.map((p) => [p.userId.toString(), p]));
    expect(byUser.get(fan1._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 12,
      actualBucket: 2,
      pointsAwarded: 10,
    });
    expect(byUser.get(fan2._id.toString())).toMatchObject({
      status: 'settled',
      actualRuns: 12,
      actualBucket: 2,
      pointsAwarded: 0,
    });
  });

  it('recovers both completed and incomplete overs safely across concurrent instances and does not touch other cycles', async () => {
    // Match 1: incomplete over left unsettled (crash simulation)
    const m1 = await createSampleMatch({ oversLimit: 2, wickets: 9 });
    const m1Id = m1._id.toString();
    await submitPrediction(m1Id, fan1._id.toString(), { innings: 1, over: 1, bucket: 1 });
    await recordDelivery(
      m1Id,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
      { settlePredictions: false },
    );
    await recordDelivery(
      m1Id,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4, wicket: undefined },
      { settlePredictions: false },
    );
    await recordDelivery(
      m1Id,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0, wicket: { kind: 'lbw' } },
      { settlePredictions: false },
    );

    // Match 2: completed over left unsettled (crash simulation)
    const m2 = await createSampleMatch({ oversLimit: 2 });
    const m2Id = m2._id.toString();
    await submitPrediction(m2Id, fan2._id.toString(), { innings: 1, over: 1, bucket: 0 });
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(
        m2Id,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 },
        { settlePredictions: false },
      );
    }

    // Match 3: active incomplete over (must NOT be settled prematurely!)
    const m3 = await createSampleMatch({ oversLimit: 2 });
    const m3Id = m3._id.toString();
    await submitPrediction(m3Id, fan3._id.toString(), { innings: 1, over: 1, bucket: 0 });
    await recordDelivery(m3Id, { bowler: 'Starc', deliveryType: 'normal', batterRuns: 2 });

    // Run 3 concurrent recovery calls (simulating multiple backend instances)
    await Promise.all([
      recoverPendingOverSettlements(),
      recoverPendingOverSettlements(),
      recoverPendingOverSettlements(),
    ]);

    const p1 = await Prediction.findOne({ matchId: m1Id });
    expect(p1).toMatchObject({ status: 'settled', actualRuns: 8, actualBucket: 1, pointsAwarded: 10 });

    const p2 = await Prediction.findOne({ matchId: m2Id });
    expect(p2).toMatchObject({ status: 'settled', actualRuns: 0, actualBucket: 0, pointsAwarded: 10 });

    const p3 = await Prediction.findOne({ matchId: m3Id });
    expect(p3.status).toBe('pending');
  });

  it('retries recovery with controlled backoff on temporary DB failure and does not block startup', async () => {
    const logs = [];
    let attempts = 0;
    const runner = createSettlementRecoveryRunner({
      instanceId: 'retry-node',
      intervalMs: 0,
      baseRetryDelayMs: 20,
      maxRetryDelayMs: 60,
      maxStartupRetries: 3,
      recoverFn: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('Temporary MongoDB error');
        }
        return [{ matchId: 'm1', settledCount: 2 }];
      },
      logger: (level, event, details) => logs.push({ level, event, details }),
    });

    const initial = await runner.start();
    expect(initial.ok).toBe(false);
    expect(logs.some((l) => l.event === 'recovery_failed')).toBe(true);
    expect(logs.some((l) => l.event === 'recovery_retry_scheduled')).toBe(true);

    await vi.waitFor(
      () => {
        expect(attempts).toBe(2);
        expect(logs.some((l) => l.event === 'recovery_completed')).toBe(true);
      },
      { timeout: 1000 },
    );

    await runner.stop();
    expect(logs.some((l) => l.event === 'recovery_stopped')).toBe(true);
  });

  it('automatically runs pending settlement recovery during backend startServer() startup', async () => {
    const match = await createSampleMatch({ oversLimit: 2, wickets: 9 });
    const matchId = match._id.toString();
    await submitPrediction(matchId, fan1._id.toString(), { innings: 1, over: 1, bucket: 0 });
    await recordDelivery(
      matchId,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 2 },
      { settlePredictions: false },
    );
    await recordDelivery(
      matchId,
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0, wicket: { kind: 'bowled' } },
      { settlePredictions: false },
    );

    expect((await Prediction.findOne({ matchId })).status).toBe('pending');

    // Spin up a minimal RESP3 server so startServer() connects to MongoDB & mock Redis cleanly
    const netMod = await import('node:net');
    const respServer = netMod.default.createServer((socket) => {
      socket.on('error', () => {});
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (buf.includes('\r\n')) {
          if (!buf.startsWith('*')) {
            buf = buf.slice(buf.indexOf('\r\n') + 2);
            socket.write('+OK\r\n');
            continue;
          }
          const lines = buf.split('\r\n');
          const n = Number.parseInt(lines[0].slice(1), 10);
          const need = 1 + n * 2;
          if (lines.length < need + 1) break;
          const cmd = (lines[2] || '').toUpperCase();
          buf = buf.slice(lines.slice(0, need).join('\r\n').length + 2);
          if (cmd === 'HELLO') socket.write('%2\r\n$6\r\nserver\r\n$5\r\nredis\r\n$5\r\nproto\r\n:3\r\n');
          else if (cmd === 'PING') socket.write('+PONG\r\n');
          else if (cmd === 'QUIT') { socket.write('+OK\r\n'); socket.end(); }
          else socket.write('+OK\r\n');
        }
      });
    });
    await new Promise((r) => respServer.listen(0, '127.0.0.1', r));
    const redisPort = respServer.address().port;

    const prevEnv = {
      PORT: process.env.PORT,
      MONGO_URI: process.env.MONGO_URI,
      REDIS_URL: process.env.REDIS_URL,
      SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED,
      AI_PROVIDER: process.env.AI_PROVIDER,
    };

    let srv;
    try {
      process.env.PORT = '4097';
      process.env.MONGO_URI = TEST_MONGO_URI;
      process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
      process.env.SIMULATOR_ENABLED = 'false';
      process.env.AI_PROVIDER = 'disabled';

      srv = await startServer({
        attachSignalHandlers: false,
        startOutboxPublisher: false,
        settlementRecoveryOptions: { intervalMs: 0, logger: () => {} },
      });

      const recoveredPred = await Prediction.findOne({ matchId });
      expect(recoveredPred).toMatchObject({
        status: 'settled',
        actualRuns: 2,
        actualBucket: 0,
        pointsAwarded: 10,
      });
    } finally {
      if (srv) await srv.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
      await connectDB(TEST_MONGO_URI); // restore connection for afterAll cleanup
      Object.assign(process.env, prevEnv);
      await new Promise((r) => respServer.close(r));
    }
  }, 15000);

  it('accepts string prediction buckets ("0-5", "6-10", "11+") and "demo" match ID on predictions & leaderboard', async () => {
    const match = await createSampleMatch({ isDemo: true, oversLimit: 4 });
    const matchId = match._id.toString();

    const pred0 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(pred0.status).toBe(201);
    expect(pred0.body.prediction.bucket).toBe(0);
    expect(pred0.body.prediction.matchId).toBe(matchId);

    const pred1 = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan2Token}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    expect(pred1.status).toBe(201);
    expect(pred1.body.prediction.bucket).toBe(1);

    const pred2 = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 2, bucket: '11+' });
    expect(pred2.status).toBe(201);
    expect(pred2.body.prediction.bucket).toBe(2);

    const invalidPred = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 3, bucket: '12+' });
    expect(invalidPred.status).toBe(400);

    // Complete over 1 with 4 runs (bucket 0) -> fan1 gets 10 pts, fan2 gets 3 pts
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(matchId, {
        bowler: 'Starc',
        deliveryType: 'normal',
        batterRuns: i === 0 ? 4 : 0,
      });
    }

    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.matchId).toBe(matchId);
    expect(lbRes.body.leaderboard).toHaveLength(2);
    expect(lbRes.body.leaderboard[0]).toMatchObject({
      rank: 1,
      userId: fan1._id.toString(),
      totalPoints: 10,
    });
    expect(lbRes.body.leaderboard[1]).toMatchObject({
      rank: 2,
      userId: fan2._id.toString(),
      totalPoints: 3,
    });
  });

  it('retrieves authenticated fan own predictions via GET /api/matches/:id/predictions/me with isolation, cycle filtering, and settled points', async () => {
    const match1 = await createSampleMatch({ isDemo: true, oversLimit: 4 });
    const match1Id = match1._id.toString();
    const match2 = await createSampleMatch({ isDemo: false, oversLimit: 4 });
    const match2Id = match2._id.toString();

    // Unauthenticated -> 401; Admin -> 403
    const unauthRes = await request(app).get(`/api/matches/${match1Id}/predictions/me`);
    expect(unauthRes.status).toBe(401);

    const adminRes = await request(app)
      .get(`/api/matches/${match1Id}/predictions/me`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(403);

    // Fan1 predicts over 1 (0-5) and over 2 (6-10) in match1; Fan2 predicts over 1 (11+) in match1
    await submitPrediction(match1Id, fan1._id.toString(), { innings: 1, over: 1, bucket: 0 });
    await submitPrediction(match1Id, fan1._id.toString(), { innings: 1, over: 2, bucket: 1 });
    await submitPrediction(match1Id, fan2._id.toString(), { innings: 1, over: 1, bucket: 2 });
    // Fan1 also predicts in match2
    await submitPrediction(match2Id, fan1._id.toString(), { innings: 1, over: 1, bucket: 2 });

    // Complete over 1 of match1 with 4 runs (bucket 0) -> fan1 over 1 settles with 10 pts
    for (let i = 0; i < 6; i += 1) {
      await recordDelivery(match1Id, {
        bowler: 'Starc',
        deliveryType: 'normal',
        batterRuns: i === 0 ? 4 : 0,
      });
    }

    // Fan1 retrieves own predictions for match1 (sorted innings DESC, over DESC) via "demo"
    const fan1Res = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fan1Token}`);
    expect(fan1Res.status).toBe(200);
    expect(fan1Res.body.matchId).toBe(match1Id);
    expect(fan1Res.body.cycleNumber).toBe(1);
    expect(fan1Res.body.predictions).toHaveLength(2);
    expect(fan1Res.body.predictions[0]).toMatchObject({
      innings: 1,
      over: 2,
      bucket: 1,
      status: 'pending',
    });
    expect(fan1Res.body.predictions[1]).toMatchObject({
      innings: 1,
      over: 1,
      bucket: 0,
      status: 'settled',
      actualRuns: 4,
      actualBucket: 0,
      pointsAwarded: 10,
    });
    // Never exposes fan2's prediction
    expect(
      fan1Res.body.predictions.every((p) => p.userId === fan1._id.toString()),
    ).toBe(true);

    // Fan2 sees only their own settled prediction (0 pts for bucket 2 vs actual 0)
    const fan2Res = await request(app)
      .get(`/api/matches/${match1Id}/predictions/me`)
      .set('Authorization', `Bearer ${fan2Token}`);
    expect(fan2Res.status).toBe(200);
    expect(fan2Res.body.predictions).toHaveLength(1);
    expect(fan2Res.body.predictions[0]).toMatchObject({
      userId: fan2._id.toString(),
      over: 1,
      bucket: 2,
      status: 'settled',
      pointsAwarded: 0,
    });

    // Cycle filtering: cycleNumber=2 has 0 predictions; cycleNumber=1 still returns cycle 1
    const cycle2Res = await request(app)
      .get(`/api/matches/${match1Id}/predictions/me?cycleNumber=2`)
      .set('Authorization', `Bearer ${fan1Token}`);
    expect(cycle2Res.status).toBe(200);
    expect(cycle2Res.body.cycleNumber).toBe(2);
    expect(cycle2Res.body.predictions).toHaveLength(0);
  });

  it('uses Match.exists in getMyPredictions for explicit cycleNumber, returns 404 for missing match, and preserves fallback', async () => {
    const match = await createSampleMatch({ oversLimit: 2 });
    const matchId = match._id.toString();

    await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fan1Token}`)
      .send({ innings: 1, over: 1, bucket: 1 });

    const existsSpy = vi.spyOn(Match, 'exists');
    const findByIdSpy = vi.spyOn(Match, 'findById');
    try {
      const explicitRes = await getMyPredictions(matchId, fan1._id.toString(), {
        cycleNumber: 1,
      });
      expect(existsSpy).toHaveBeenCalledTimes(1);
      expect(findByIdSpy).not.toHaveBeenCalled();
      expect(explicitRes.cycleNumber).toBe(1);
      expect(explicitRes.predictions).toHaveLength(1);
      expect(explicitRes.predictions[0]).toMatchObject({
        matchId,
        userId: fan1._id.toString(),
        over: 1,
        bucket: 1,
      });
      expect(explicitRes.predictions[0].id).toBeTypeOf('string');
      expect(explicitRes.predictions[0]._id).toBeUndefined();
      expect(explicitRes.predictions[0].__v).toBeUndefined();

      // Nonexistent match with explicit cycleNumber still returns 404
      const missingId = new mongoose.Types.ObjectId().toString();
      await expect(
        getMyPredictions(missingId, fan1._id.toString(), { cycleNumber: 1 }),
      ).rejects.toMatchObject({ statusCode: 404, message: 'Match not found' });

      const missingHttpRes = await request(app)
        .get(`/api/matches/${missingId}/predictions/me?cycleNumber=1`)
        .set('Authorization', `Bearer ${fan1Token}`);
      expect(missingHttpRes.status).toBe(404);

      // Without cycleNumber, falls back to Match.findById for current cycleNumber
      const fallbackRes = await getMyPredictions(matchId, fan1._id.toString());
      expect(findByIdSpy).toHaveBeenCalledTimes(1);
      expect(fallbackRes.cycleNumber).toBe(1);
      expect(fallbackRes.predictions).toHaveLength(1);
    } finally {
      existsSpy.mockRestore();
      findByIdSpy.mockRestore();
    }
  });
});
