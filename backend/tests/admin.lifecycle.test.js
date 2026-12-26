import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { AIJob } from '../src/models/AIJob.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';

const TEST_JWT_SECRET = 'admin-lifecycle-test-jwt-secret-32c';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_admin_lifecycle_test';

describe('Admin Dashboard — Complete Match Lifecycle, Edge Cases & Security', () => {
  let app;
  let adminToken;
  let fanToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await Promise.all([
      User.syncIndexes(),
      Match.syncIndexes(),
      Ball.syncIndexes(),
      Outbox.syncIndexes(),
      AIJob.syncIndexes(),
    ]);

    app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    const [admin, fan] = await Promise.all([
      User.create({
        name: 'Lifecycle Admin',
        email: 'admin-life@example.com',
        passwordHash,
        role: 'admin',
      }),
      User.create({
        name: 'Lifecycle Fan',
        email: 'fan-life@example.com',
        passwordHash,
        role: 'fan',
      }),
    ]);

    adminToken = signAuthToken(admin);
    fanToken = signAuthToken(fan);
  });

  beforeEach(async () => {
    await Promise.all([
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
      AIJob.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Outbox.deleteMany({}),
      AIJob.deleteMany({}),
    ]);
    await disconnectDB();
  });

  async function createTestMatch(overrides = {}) {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        teamA: 'India',
        teamB: 'Australia',
        oversLimit: 1,
        striker: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        ...overrides,
      });
    expect(res.status).toBe(201);
    return res.body.match;
  }

  it('transitions 1st innings to innings_break on all-out, blocks early 2nd innings, preserves 1st innings, and finishes defending win', async () => {
    const match = await createTestMatch({ oversLimit: 5 });

    // Early 2nd innings attempt while status === 'live' must fail
    const earlyInnings = await request(app)
      .post(`/api/matches/${match.id}/innings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'Travis Head', nonStriker: 'Mitchell Marsh' });
    expect(earlyInnings.status).toBe(409);

    // Score 10 runs then lose 10 wickets
    let seq = 0;
    const runRes = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Pat Cummins', deliveryType: 'normal', batterRuns: 6, expectedSeq: seq });
    expect(runRes.status).toBe(201);
    seq = runRes.body.match.lastSeq;

    for (let w = 1; w <= 10; w += 1) {
      const wicketRes = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          bowler: 'Pat Cummins',
          deliveryType: 'normal',
          batterRuns: 0,
          expectedSeq: seq,
          wicket: w < 10 ? { kind: 'bowled', newBatter: `Batter ${w + 2}` } : { kind: 'bowled' },
        });
      expect(wicketRes.status).toBe(201);
      seq = wicketRes.body.match.lastSeq;
      if (w === 10) {
        expect(wicketRes.body.match.status).toBe('innings_break');
        expect(wicketRes.body.match.target).toBe(7);
        expect(wicketRes.body.match.firstInnings.totalRuns).toBe(6);
        expect(wicketRes.body.match.firstInnings.wickets).toBe(10);
      }
    }

    // Start 2nd innings
    const secondRes = await request(app)
      .post(`/api/matches/${match.id}/innings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'Travis Head', nonStriker: 'Mitchell Marsh' });
    expect(secondRes.status).toBe(200);
    expect(secondRes.body.match.status).toBe('live');
    expect(secondRes.body.match.currentInnings).toBe(2);
    expect(secondRes.body.match.battingTeam).toBe('Australia');
    expect(secondRes.body.match.totalRuns).toBe(0);
    expect(secondRes.body.match.wickets).toBe(0);
    expect(secondRes.body.match.target).toBe(7);
    expect(secondRes.body.match.firstInnings.totalRuns).toBe(6);

    // 2nd innings all-out for 2 runs -> India wins by 4 runs
    const chasingRuns = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Jasprit Bumrah', deliveryType: 'normal', batterRuns: 2, expectedSeq: seq });
    expect(chasingRuns.status).toBe(201);
    seq = chasingRuns.body.match.lastSeq;

    let finalMatch = chasingRuns.body.match;
    for (let w = 1; w <= 10; w += 1) {
      const wicketRes = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          bowler: 'Jasprit Bumrah',
          deliveryType: 'normal',
          batterRuns: 0,
          expectedSeq: seq,
          wicket: w < 10 ? { kind: 'caught', newBatter: `Aus Batter ${w + 2}` } : { kind: 'caught' },
        });
      expect(wicketRes.status).toBe(201);
      seq = wicketRes.body.match.lastSeq;
      finalMatch = wicketRes.body.match;
    }

    expect(finalMatch.status).toBe('completed');
    expect(finalMatch.winner).toBe('India');
    expect(finalMatch.result).toBe('India won by 4 runs');

    // Verify persisted Ball records match monotonic seq order and totals
    const balls = await Ball.find({ matchId: match.id }).sort({ seq: 1 }).lean();
    expect(balls.length).toBe(finalMatch.lastSeq);
    balls.forEach((b, idx) => expect(b.seq).toBe(idx + 1));

    const persisted = await Match.findById(match.id).lean();
    expect(persisted.status).toBe('completed');
    expect(persisted.result).toBe('India won by 4 runs');
    expect(persisted.firstInnings.totalRuns).toBe(6);
  });

  it('completes a tied match when 2nd innings finishes overs limit equal to 1st innings total', async () => {
    const match = await createTestMatch({ oversLimit: 1 });
    let seq = 0;

    // 1st innings: 6 balls x 1 run = 6/0
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ bowler: 'Mitchell Starc', deliveryType: 'normal', batterRuns: 1, expectedSeq: seq });
      expect(res.status).toBe(201);
      seq = res.body.match.lastSeq;
    }

    const start2 = await request(app)
      .post(`/api/matches/${match.id}/innings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'Travis Head', nonStriker: 'Mitchell Marsh' });
    expect(start2.status).toBe(200);
    expect(start2.body.match.target).toBe(7);

    // 2nd innings: 6 balls x 1 run = 6/0 -> tie!
    let finalMatch;
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ bowler: 'Mohammed Shami', deliveryType: 'normal', batterRuns: 1, expectedSeq: seq });
      expect(res.status).toBe(201);
      seq = res.body.match.lastSeq;
      finalMatch = res.body.match;
    }

    expect(finalMatch.status).toBe('completed');
    expect(finalMatch.winner).toBeNull();
    expect(finalMatch.result).toBe('Match tied');
  });

  it('scores no-ball, bye, leg-bye, rejects invalid combinations, and enforces expectedSeq', async () => {
    const match = await createTestMatch({ oversLimit: 2 });

    // No-ball + 2 leg-byes (illegal ball -> legalBalls stays 0, total = 3)
    const nbRes = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        bowler: 'Pat Cummins',
        deliveryType: 'no_ball',
        batterRuns: 0,
        extraRuns: 2,
        noBallExtraType: 'leg_bye',
        expectedSeq: 0,
      });
    expect(nbRes.status).toBe(201);
    expect(nbRes.body.ball.isLegal).toBe(false);
    expect(nbRes.body.ball.extras.noBall).toBe(1);
    expect(nbRes.body.ball.extras.legBye).toBe(2);
    expect(nbRes.body.match.totalRuns).toBe(3);
    expect(nbRes.body.match.legalBalls).toBe(0);

    // Bye (legal -> legalBalls becomes 1, total = 4)
    const byeRes = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Pat Cummins', deliveryType: 'bye', batterRuns: 0, extraRuns: 1, expectedSeq: 1 });
    expect(byeRes.status).toBe(201);
    expect(byeRes.body.ball.isLegal).toBe(true);
    expect(byeRes.body.match.totalRuns).toBe(4);
    expect(byeRes.body.match.legalBalls).toBe(1);

    // Leg-bye (legal -> legalBalls becomes 2, total = 6)
    const lbRes = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        bowler: 'Pat Cummins',
        deliveryType: 'leg_bye',
        batterRuns: 0,
        extraRuns: 2,
        expectedSeq: 2,
      });
    expect(lbRes.status).toBe(201);
    expect(lbRes.body.ball.isLegal).toBe(true);
    expect(lbRes.body.match.totalRuns).toBe(6);
    expect(lbRes.body.match.legalBalls).toBe(2);

    // Invalid combination: wide + batterRuns
    const badWide = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Pat Cummins', deliveryType: 'wide', batterRuns: 4, extraRuns: 0 });
    expect(badWide.status).toBe(400);

    // Invalid combination: no_ball + bowled wicket
    const badNoBallWicket = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        bowler: 'Pat Cummins',
        deliveryType: 'no_ball',
        batterRuns: 0,
        wicket: { kind: 'bowled', newBatter: 'Virat Kohli' },
      });
    expect(badNoBallWicket.status).toBe(400);

    // Stale expectedSeq rejected with 409
    const staleSeq = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Pat Cummins', deliveryType: 'normal', batterRuns: 1, expectedSeq: 1 });
    expect(staleSeq.status).toBe(409);
  });

  it('enforces auth (401/403), invalid match IDs (400/404), and simulator stop on completed match', async () => {
    const match = await createTestMatch({ oversLimit: 1 });
    const missingId = new mongoose.Types.ObjectId().toString();

    // Unauthenticated -> 401
    expect((await request(app).post('/api/matches').send({})).status).toBe(401);
    expect((await request(app).post(`/api/matches/${match.id}/balls`).send({})).status).toBe(401);
    expect((await request(app).post(`/api/matches/${match.id}/innings`).send({})).status).toBe(401);
    expect((await request(app).post(`/api/matches/${match.id}/simulate`)).status).toBe(401);

    // Fan -> 403
    expect(
      (
        await request(app)
          .post('/api/matches')
          .set('Authorization', `Bearer ${fanToken}`)
          .send({
            teamA: 'A',
            teamB: 'B',
            oversLimit: 1,
            striker: 'S1',
            nonStriker: 'S2',
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/matches/${match.id}/balls`)
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ bowler: 'B1', deliveryType: 'normal', batterRuns: 1 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/matches/${match.id}/innings`)
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ striker: 'S1', nonStriker: 'S2' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/matches/${match.id}/simulate`)
          .set('Authorization', `Bearer ${fanToken}`)
      ).status,
    ).toBe(403);

    // Invalid ID format -> 400; missing ObjectId -> 404
    expect(
      (
        await request(app)
          .post('/api/matches/not-a-valid-id/balls')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ bowler: 'B1', deliveryType: 'normal', batterRuns: 1 })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/matches/${missingId}/simulate`)
          .set('Authorization', `Bearer ${adminToken}`)
      ).status,
    ).toBe(404);

    // Simulate step produces a valid delivery
    const simRes = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(simRes.status).toBe(201);
    expect(simRes.body.ball.seq).toBe(1);
    expect(simRes.body.match.lastSeq).toBe(1);

    // Complete match manually and verify simulate refuses further scoring on non-demo completed match
    await Match.updateOne({ _id: match.id }, { $set: { status: 'completed', result: 'Match tied' } });
    const postCompleteSim = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(postCompleteSim.status).toBe(409);
    const afterSim = await Match.findById(match.id).lean();
    expect(afterSim.status).toBe('completed');
    expect(afterSim.lastSeq).toBe(1);
  });
});
