import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Ball } from '../src/models/Ball.js';
import { Match } from '../src/models/Match.js';
import { User } from '../src/models/User.js';
import { signAuthToken } from '../src/services/authService.js';
import { recordDelivery, resolveMatch } from '../src/services/matchService.js';
import { calculateNextDeliveryState } from '../src/services/scoringEngine.js';

const TEST_JWT_SECRET = 'phase3-test-jwt-secret-key-32-chars';
const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_phase3_test';

function makeMatchState(overrides = {}) {
  return {
    id: '507f1f77bcf86cd799439011',
    teamA: 'India',
    teamB: 'Australia',
    oversLimit: 20,
    status: 'live',
    currentInnings: 1,
    battingTeam: 'India',
    bowlingTeam: 'Australia',
    totalRuns: 0,
    wickets: 0,
    legalBalls: 0,
    currentOver: 0,
    ballInOver: 0,
    striker: 'Rohit Sharma',
    nonStriker: 'Shubman Gill',
    lastSeq: 0,
    target: null,
    firstInnings: null,
    winner: null,
    result: null,
    ...overrides,
  };
}

describe('Phase 3 — Pure Cricket Scoring Engine (Unit)', () => {
  it('scores a normal dot ball correctly', () => {
    const state = makeMatchState();
    const { ball, matchUpdate } = calculateNextDeliveryState(state, {
      bowler: 'Mitchell Starc',
      deliveryType: 'normal',
      batterRuns: 0,
    });

    expect(ball).toMatchObject({
      seq: 1,
      over: 0,
      ballNumber: 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      batterRuns: 0,
      totalRuns: 0,
      isLegal: true,
      deliveryType: 'normal',
      extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
    });
    expect(matchUpdate).toMatchObject({
      totalRuns: 0,
      wickets: 0,
      legalBalls: 1,
      currentOver: 0,
      ballInOver: 1,
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      lastSeq: 1,
    });
  });

  it('scores singles, doubles, triples, fours, and sixes with proper strike rotation', () => {
    let state = makeMatchState();

    // 1 run -> rotates strike
    let res = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 1,
    });
    expect(res.matchUpdate.totalRuns).toBe(1);
    expect(res.matchUpdate.striker).toBe('Shubman Gill');
    expect(res.matchUpdate.nonStriker).toBe('Rohit Sharma');
    state = { ...state, ...res.matchUpdate };

    // 2 runs -> keeps strike
    res = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 2,
    });
    expect(res.matchUpdate.totalRuns).toBe(3);
    expect(res.matchUpdate.striker).toBe('Shubman Gill');
    state = { ...state, ...res.matchUpdate };

    // 3 runs -> rotates strike
    res = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 3,
    });
    expect(res.matchUpdate.totalRuns).toBe(6);
    expect(res.matchUpdate.striker).toBe('Rohit Sharma');
    state = { ...state, ...res.matchUpdate };

    // 4 runs -> keeps strike
    res = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 4,
    });
    expect(res.matchUpdate.totalRuns).toBe(10);
    expect(res.matchUpdate.striker).toBe('Rohit Sharma');
    state = { ...state, ...res.matchUpdate };

    // 6 runs -> keeps strike
    res = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 6,
    });
    expect(res.matchUpdate.totalRuns).toBe(16);
    expect(res.matchUpdate.legalBalls).toBe(5);
    expect(res.matchUpdate.striker).toBe('Rohit Sharma');
  });

  it('handles wides as illegal deliveries and rotates strike only on odd extra runs', () => {
    const state = makeMatchState({ legalBalls: 2, currentOver: 0, ballInOver: 2, lastSeq: 2 });

    // Standard wide (1 extra, 0 crossed)
    const wide1 = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'wide',
      extraRuns: 0,
    });
    expect(wide1.ball.isLegal).toBe(false);
    expect(wide1.ball.batterRuns).toBe(0);
    expect(wide1.ball.extras).toEqual({ wide: 1, noBall: 0, bye: 0, legBye: 0, total: 1 });
    expect(wide1.ball.totalRuns).toBe(1);
    expect(wide1.matchUpdate.legalBalls).toBe(2);
    expect(wide1.matchUpdate.ballInOver).toBe(2);
    expect(wide1.matchUpdate.striker).toBe('Rohit Sharma');

    // Wide + 1 run crossed -> 2 wides total, odd crossed runs -> strike rotates
    const wide2 = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'wide',
      extraRuns: 1,
    });
    expect(wide2.ball.extras.wide).toBe(2);
    expect(wide2.ball.totalRuns).toBe(2);
    expect(wide2.matchUpdate.legalBalls).toBe(2);
    expect(wide2.matchUpdate.striker).toBe('Shubman Gill');
  });

  it('handles no-balls with batter runs or byes without counting as legal balls', () => {
    const state = makeMatchState({ legalBalls: 1, currentOver: 0, ballInOver: 1, lastSeq: 1 });

    // No-ball + boundary 4 off the bat = 5 total runs, same striker
    const nbFour = calculateNextDeliveryState(state, {
      bowler: 'Cummins',
      deliveryType: 'no_ball',
      batterRuns: 4,
    });
    expect(nbFour.ball.isLegal).toBe(false);
    expect(nbFour.ball.batterRuns).toBe(4);
    expect(nbFour.ball.extras).toEqual({ wide: 0, noBall: 1, bye: 0, legBye: 0, total: 1 });
    expect(nbFour.ball.totalRuns).toBe(5);
    expect(nbFour.matchUpdate.legalBalls).toBe(1);
    expect(nbFour.matchUpdate.striker).toBe('Rohit Sharma');

    // No-ball + 1 leg-bye = 2 total runs, strike rotates
    const nbLegBye = calculateNextDeliveryState(state, {
      bowler: 'Cummins',
      deliveryType: 'no_ball',
      extraRuns: 1,
      noBallExtraType: 'leg_bye',
    });
    expect(nbLegBye.ball.isLegal).toBe(false);
    expect(nbLegBye.ball.batterRuns).toBe(0);
    expect(nbLegBye.ball.extras).toEqual({ wide: 0, noBall: 1, bye: 0, legBye: 1, total: 2 });
    expect(nbLegBye.ball.totalRuns).toBe(2);
    expect(nbLegBye.matchUpdate.striker).toBe('Shubman Gill');
  });

  it('handles byes and leg-byes as legal deliveries without crediting batter runs', () => {
    const state = makeMatchState();

    const byeRes = calculateNextDeliveryState(state, {
      bowler: 'Hazlewood',
      deliveryType: 'bye',
      extraRuns: 1,
    });
    expect(byeRes.ball.isLegal).toBe(true);
    expect(byeRes.ball.batterRuns).toBe(0);
    expect(byeRes.ball.extras).toEqual({ wide: 0, noBall: 0, bye: 1, legBye: 0, total: 1 });
    expect(byeRes.ball.totalRuns).toBe(1);
    expect(byeRes.matchUpdate.legalBalls).toBe(1);
    expect(byeRes.matchUpdate.striker).toBe('Shubman Gill');

    const nextState = { ...state, ...byeRes.matchUpdate };
    const lbRes = calculateNextDeliveryState(nextState, {
      bowler: 'Hazlewood',
      deliveryType: 'leg_bye',
      extraRuns: 4,
    });
    expect(lbRes.ball.isLegal).toBe(true);
    expect(lbRes.ball.batterRuns).toBe(0);
    expect(lbRes.ball.extras).toEqual({ wide: 0, noBall: 0, bye: 0, legBye: 4, total: 4 });
    expect(lbRes.matchUpdate.totalRuns).toBe(5);
    expect(lbRes.matchUpdate.legalBalls).toBe(2);
    expect(lbRes.matchUpdate.striker).toBe('Shubman Gill');
  });

  it('completes an over after 6 legal balls (ignoring illegal deliveries) and rotates strike', () => {
    let state = makeMatchState({
      legalBalls: 5,
      currentOver: 0,
      ballInOver: 5,
      lastSeq: 5,
    });

    // Wide on 0.5 -> still 5 legal balls, over not complete
    const wide = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'wide',
    });
    expect(wide.matchUpdate.currentOver).toBe(0);
    expect(wide.matchUpdate.ballInOver).toBe(5);
    expect(wide.meta.overCompleted).toBe(false);
    state = { ...state, ...wide.matchUpdate };

    // Legal dot on 6th legal delivery -> over 1.0, strike rotates to Shubman Gill
    const sixthDot = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 0,
    });
    expect(sixthDot.ball.over).toBe(0);
    expect(sixthDot.ball.ballNumber).toBe(6);
    expect(sixthDot.matchUpdate.legalBalls).toBe(6);
    expect(sixthDot.matchUpdate.currentOver).toBe(1);
    expect(sixthDot.matchUpdate.ballInOver).toBe(0);
    expect(sixthDot.matchUpdate.striker).toBe('Shubman Gill');
    expect(sixthDot.matchUpdate.nonStriker).toBe('Rohit Sharma');
    expect(sixthDot.meta.overCompleted).toBe(true);

    // Single on 6th legal delivery -> batter crosses AND over swaps back -> same striker keeps strike
    const sixthSingle = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 1,
    });
    expect(sixthSingle.matchUpdate.striker).toBe('Rohit Sharma');
    expect(sixthSingle.matchUpdate.nonStriker).toBe('Shubman Gill');
  });

  it('handles bowled and run-out wickets including over-end rotation and all-out', () => {
    const state = makeMatchState({ legalBalls: 5, currentOver: 0, ballInOver: 5, lastSeq: 5 });

    // Bowled on 6th legal ball: Kohli replaces Rohit, then over completes so Gill is on strike
    const bowledAtOverEnd = calculateNextDeliveryState(state, {
      bowler: 'Starc',
      deliveryType: 'normal',
      batterRuns: 0,
      wicket: {
        kind: 'bowled',
        newBatter: 'Virat Kohli',
      },
    });
    expect(bowledAtOverEnd.ball.wicket).toEqual({
      isWicket: true,
      kind: 'bowled',
      dismissedBatter: 'Rohit Sharma',
      newBatter: 'Virat Kohli',
    });
    expect(bowledAtOverEnd.matchUpdate.wickets).toBe(1);
    expect(bowledAtOverEnd.matchUpdate.striker).toBe('Shubman Gill');
    expect(bowledAtOverEnd.matchUpdate.nonStriker).toBe('Virat Kohli');

    // Run-out of non-striker mid-over with 1 run completed
    const midOverState = makeMatchState({ legalBalls: 2, currentOver: 0, ballInOver: 2, lastSeq: 2 });
    const runOutRes = calculateNextDeliveryState(midOverState, {
      bowler: 'Cummins',
      deliveryType: 'normal',
      batterRuns: 1,
      wicket: {
        kind: 'run_out',
        dismissedBatter: 'Shubman Gill',
        newBatter: 'Virat Kohli',
      },
    });
    // After 1 run, Gill is at striker end and Rohit at non-striker end; Gill is out so Kohli takes striker end
    expect(runOutRes.matchUpdate.totalRuns).toBe(1);
    expect(runOutRes.matchUpdate.wickets).toBe(1);
    expect(runOutRes.matchUpdate.striker).toBe('Virat Kohli');
    expect(runOutRes.matchUpdate.nonStriker).toBe('Rohit Sharma');

    // 10th wicket (all out) ends 1st innings without requiring newBatter
    const nineDownState = makeMatchState({ wickets: 9, totalRuns: 145, lastSeq: 80 });
    const allOutRes = calculateNextDeliveryState(nineDownState, {
      bowler: 'Zampa',
      deliveryType: 'normal',
      batterRuns: 0,
      wicket: { kind: 'lbw' },
    });
    expect(allOutRes.matchUpdate.wickets).toBe(10);
    expect(allOutRes.matchUpdate.status).toBe('innings_break');
    expect(allOutRes.matchUpdate.target).toBe(146);
    expect(allOutRes.matchUpdate.striker).toBeNull();
  });

  it('rejects invalid scoring combinations', () => {
    const state = makeMatchState();

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'wide',
        batterRuns: 2,
      }),
    ).toThrow(/wide delivery/i);

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'normal',
        batterRuns: 1,
        extraRuns: 1,
      }),
    ).toThrow(/cannot have extraRuns/i);

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'bye',
        extraRuns: 0,
      }),
    ).toThrow(/at least 1 extraRun/i);

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'no_ball',
        batterRuns: 1,
        extraRuns: 1,
      }),
    ).toThrow(/both batterRuns and bye\/leg-bye/i);

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'no_ball',
        wicket: { kind: 'bowled', newBatter: 'Virat Kohli' },
      }),
    ).toThrow(/cannot occur on a 'no_ball'/i);

    expect(() =>
      calculateNextDeliveryState(state, {
        bowler: 'Starc',
        deliveryType: 'normal',
        wicket: { kind: 'caught' },
      }),
    ).toThrow(/newBatter is required/i);

    expect(() =>
      calculateNextDeliveryState(
        makeMatchState({ status: 'completed' }),
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 },
      ),
    ).toThrow(/status is 'completed'/i);
  });
});

describe('Phase 3 — Match & Scoring APIs, Authorization, Concurrency & Rollback', () => {
  let app;
  let adminToken;
  let fanToken;
  let prevJwtSecret;
  let prevJwtExpiresIn;

  beforeAll(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevJwtExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';

    await connectDB(TEST_MONGO_URI);
    await Promise.all([User.init(), Match.init(), Ball.init()]);

    app = createApp({
      healthDependencies: {
        checkDBHealth: async () => true,
        checkRedisHealth: async () => true,
      },
    });
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);

    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    const [adminUser, fanUser] = await User.create([
      { name: 'Scorer Admin', email: 'scorer@example.com', passwordHash, role: 'admin' },
      { name: 'Cricket Fan', email: 'fan@example.com', passwordHash, role: 'fan' },
    ]);

    adminToken = signAuthToken(adminUser);
    fanToken = signAuthToken(fanUser);
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
    await disconnectDB();

    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;

    if (prevJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = prevJwtExpiresIn;
  });

  async function createSampleMatch(overrides = {}) {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        teamA: 'India',
        teamB: 'Australia',
        battingTeam: 'India',
        oversLimit: 5,
        striker: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        ...overrides,
      });
    expect(res.status).toBe(201);
    return res.body.match;
  }

  it('enforces admin authorization on match creation and scoring, while fans can read', async () => {
    // Unauthenticated create -> 401
    const unauthCreate = await request(app).post('/api/matches').send({
      teamA: 'India',
      teamB: 'Australia',
      striker: 'Rohit',
      nonStriker: 'Gill',
    });
    expect(unauthCreate.status).toBe(401);

    // Fan create -> 403
    const fanCreate = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({
        teamA: 'India',
        teamB: 'Australia',
        striker: 'Rohit',
        nonStriker: 'Gill',
      });
    expect(fanCreate.status).toBe(403);

    // Admin create -> 201
    const match = await createSampleMatch();

    // Unauthenticated delivery -> 401
    const unauthBall = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 });
    expect(unauthBall.status).toBe(401);

    // Fan delivery -> 403
    const fanBall = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 });
    expect(fanBall.status).toBe(403);

    // Admin delivery -> 201
    const adminBall = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 });
    expect(adminBall.status).toBe(201);

    // Fan can list matches, get match details, and get ball history
    const listRes = await request(app)
      .get('/api/matches')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.matches).toHaveLength(1);
    expect(listRes.body.matches[0].totalRuns).toBe(4);

    const detailRes = await request(app)
      .get(`/api/matches/${match.id}`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.match.id).toBe(match.id);
    expect(detailRes.body.match.overs).toBe('0.1');

    const ballsRes = await request(app)
      .get(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(ballsRes.status).toBe(200);
    expect(ballsRes.body.balls).toHaveLength(1);
    expect(ballsRes.body.balls[0].seq).toBe(1);
  });

  it('records full ball sequence, updates scoreboard, and supports ?since= filtering', async () => {
    const match = await createSampleMatch({ oversLimit: 2 });

    const deliveries = [
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 0 }, // seq 1: 0.1, 0 runs
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 }, // seq 2: 0.2, 1 run, Gill strikes
      { bowler: 'Starc', deliveryType: 'wide', extraRuns: 0 }, // seq 3: wide, 2 runs
      { bowler: 'Starc', deliveryType: 'no_ball', batterRuns: 4 }, // seq 4: nb+4, 7 runs
      { bowler: 'Starc', deliveryType: 'bye', extraRuns: 2 }, // seq 5: 0.3, 9 runs
      { bowler: 'Starc', deliveryType: 'leg_bye', extraRuns: 1 }, // seq 6: 0.4, 10 runs, Rohit strikes
      {
        bowler: 'Starc',
        deliveryType: 'normal',
        batterRuns: 0,
        wicket: { kind: 'caught', newBatter: 'Virat Kohli' },
      }, // seq 7: 0.5, 1 wkt, Kohli strikes
      { bowler: 'Starc', deliveryType: 'normal', batterRuns: 6 }, // seq 8: 1.0, 16 runs, over complete -> Gill strikes
    ];

    for (let i = 0; i < deliveries.length; i += 1) {
      const res = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send(deliveries[i]);

      expect(res.status).toBe(201);
      expect(res.body.ball.seq).toBe(i + 1);
    }

    const finalMatchRes = await request(app).get(`/api/matches/${match.id}`);
    expect(finalMatchRes.status).toBe(200);
    expect(finalMatchRes.body.match).toMatchObject({
      totalRuns: 16,
      wickets: 1,
      legalBalls: 6,
      currentOver: 1,
      ballInOver: 0,
      overs: '1.0',
      lastSeq: 8,
      striker: 'Shubman Gill',
      nonStriker: 'Virat Kohli',
      status: 'live',
    });

    const allBallsRes = await request(app).get(`/api/matches/${match.id}/balls`);
    expect(allBallsRes.status).toBe(200);
    expect(allBallsRes.body.balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const sinceRes = await request(app).get(`/api/matches/${match.id}/balls?since=5`);
    expect(sinceRes.status).toBe(200);
    expect(sinceRes.body.balls.map((b) => b.seq)).toEqual([6, 7, 8]);

    // Invalid query & param validation
    const invalidSince = await request(app).get(`/api/matches/${match.id}/balls?since=-1`);
    expect(invalidSince.status).toBe(400);
    expect(invalidSince.body.error.code).toBe('VALIDATION_ERROR');

    const invalidId = await request(app).get('/api/matches/not-an-object-id');
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('completes 1st innings, starts 2nd innings, and completes match when target is chased', async () => {
    const match = await createSampleMatch({ oversLimit: 1 });

    // Bowl 6 legal balls (total 8 runs -> target 9)
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app)
        .post(`/api/matches/${match.id}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          bowler: 'Starc',
          deliveryType: 'normal',
          batterRuns: i === 0 ? 4 : i === 5 ? 4 : 0,
        });
      expect(res.status).toBe(201);
    }

    const breakRes = await request(app).get(`/api/matches/${match.id}`);
    expect(breakRes.body.match.status).toBe('innings_break');
    expect(breakRes.body.match.target).toBe(9);
    expect(breakRes.body.match.firstInnings).toMatchObject({
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      totalRuns: 8,
      wickets: 0,
      legalBalls: 6,
    });

    // Reject delivery during innings_break
    const blockedBall = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 1 });
    expect(blockedBall.status).toBe(409);

    // Start 2nd innings
    const start2nd = await request(app)
      .post(`/api/matches/${match.id}/innings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'Travis Head', nonStriker: 'Mitchell Marsh' });
    expect(start2nd.status).toBe(200);
    expect(start2nd.body.match).toMatchObject({
      currentInnings: 2,
      status: 'live',
      battingTeam: 'Australia',
      bowlingTeam: 'India',
      totalRuns: 0,
      target: 9,
      lastSeq: 6,
    });

    // Chase target in 2 balls (4 + 6 = 10 >= 9)
    await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 4 });

    const winningBall = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Bumrah', deliveryType: 'normal', batterRuns: 6 });

    expect(winningBall.status).toBe(201);
    expect(winningBall.body.ball.seq).toBe(8);
    expect(winningBall.body.match).toMatchObject({
      status: 'completed',
      totalRuns: 10,
      winner: 'Australia',
      result: 'Australia won by 10 wickets',
    });
  });

  it('prevents duplicate sequence numbers at the database index level and rejects stale expectedSeq', async () => {
    const match = await createSampleMatch();

    const first = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 1, expectedSeq: 0 });
    expect(first.status).toBe(201);
    expect(first.body.ball.seq).toBe(1);

    // Submitting with stale expectedSeq=0 must fail with 409 without writing a ball
    const stale = await request(app)
      .post(`/api/matches/${match.id}/balls`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: 4, expectedSeq: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_MATCH_STATE');

    // Unique (matchId, seq) index rejects duplicate seq directly
    await expect(
      Ball.create({
        matchId: match.id,
        innings: 1,
        seq: 1,
        over: 0,
        ballNumber: 1,
        batter: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        bowler: 'Starc',
        batterRuns: 0,
        extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
        totalRuns: 0,
        isLegal: true,
        deliveryType: 'normal',
        wicket: { isWicket: false, kind: null, dismissedBatter: null, newBatter: null },
      }),
    ).rejects.toMatchObject({ code: 11000 });

    const persistedBalls = await Ball.find({ matchId: match.id });
    expect(persistedBalls).toHaveLength(1);
  });

  it('serializes concurrent scoring requests cleanly with no duplicate seq or lost updates', async () => {
    const match = await createSampleMatch({ oversLimit: 10 });

    const concurrentCount = 10;
    const responses = await Promise.all(
      Array.from({ length: concurrentCount }, () =>
        request(app)
          .post(`/api/matches/${match.id}/balls`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({
            bowler: 'Pat Cummins',
            deliveryType: 'normal',
            batterRuns: 2,
          }),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(201);
    }

    const balls = await Ball.find({ matchId: match.id }).sort({ seq: 1 });
    expect(balls).toHaveLength(concurrentCount);
    expect(balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const updatedMatch = await Match.findById(match.id);
    expect(updatedMatch.lastSeq).toBe(10);
    expect(updatedMatch.totalRuns).toBe(20);
    expect(updatedMatch.legalBalls).toBe(10);
    expect(updatedMatch.currentOver).toBe(1);
    expect(updatedMatch.ballInOver).toBe(4);
  });

  it('rolls back Ball creation when Match update fails (atomicity in transaction/standalone mode)', async () => {
    const match = await createSampleMatch();

    // Test default persistence mode (uses MongoDB transaction on replica set or compensated fallback on standalone)
    await expect(
      recordDelivery(
        match.id,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
        {
          onBeforeMatchUpdate() {
            throw new Error('Simulated Match update failure');
          },
        },
      ),
    ).rejects.toThrow('Simulated Match update failure');

    expect(await Ball.countDocuments({ matchId: match.id })).toBe(0);
    const untouchedAfterDefault = await Match.findById(match.id);
    expect(untouchedAfterDefault.lastSeq).toBe(0);
    expect(untouchedAfterDefault.totalRuns).toBe(0);
    expect(untouchedAfterDefault.legalBalls).toBe(0);

    // Also explicitly verify standalone compensated rollback path
    await expect(
      recordDelivery(
        match.id,
        { bowler: 'Starc', deliveryType: 'normal', batterRuns: 6 },
        {
          forceStandalone: true,
          onBeforeMatchUpdate() {
            throw new Error('Simulated standalone failure');
          },
        },
      ),
    ).rejects.toThrow('Simulated standalone failure');

    expect(await Ball.countDocuments({ matchId: match.id })).toBe(0);
    const untouchedAfterStandalone = await Match.findById(match.id);
    expect(untouchedAfterStandalone.lastSeq).toBe(0);
    expect(untouchedAfterStandalone.totalRuns).toBe(0);
    expect(untouchedAfterStandalone.legalBalls).toBe(0);
  });

  it('wires MongoDB session transactions to both Ball.create and Match.findOneAndUpdate and rolls back on error', async () => {
    const fakeSession = {
      withTransaction: vi.fn(async (fn) => fn()),
      endSession: vi.fn(async () => {}),
    };
    const startSessionSpy = vi.spyOn(mongoose, 'startSession').mockResolvedValue(fakeSession);

    const matchDoc = {
      _id: '507f1f77bcf86cd799439011',
      __v: 0,
      lastSeq: 0,
      toObject: () => makeMatchState(),
    };
    const fakeMatchModel = {
      findById: vi.fn(() => ({
        session: vi.fn().mockResolvedValue(matchDoc),
      })),
      findOneAndUpdate: vi.fn().mockRejectedValue(new Error('Simulated DB write error')),
    };
    const fakeBallModel = {
      create: vi.fn(async (docs) => [{ ...docs[0], _id: '507f1f77bcf86cd799439099' }]),
    };
    const fakeOutboxModel = {
      create: vi.fn(async (docs) => [{ ...docs[0], _id: '507f1f77bcf86cd799439098' }]),
    };
    const fakeAIJobModel = {
      create: vi.fn(async (docs) => [{ ...docs[0], _id: '507f1f77bcf86cd799439097' }]),
    };

    try {
      await expect(
        recordDelivery(
          '507f1f77bcf86cd799439011',
          { bowler: 'Starc', deliveryType: 'normal', batterRuns: 4 },
          {
            MatchModel: fakeMatchModel,
            BallModel: fakeBallModel,
            OutboxModel: fakeOutboxModel,
            AIJobModel: fakeAIJobModel,
          },
        ),
      ).rejects.toThrow('Simulated DB write error');

      expect(startSessionSpy).toHaveBeenCalledTimes(1);
      expect(fakeSession.withTransaction).toHaveBeenCalledTimes(1);
      expect(fakeBallModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ seq: 1, totalRuns: 4 })],
        { session: fakeSession },
      );
      expect(fakeOutboxModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ seq: 1, eventType: 'DELIVERY_RECORDED', status: 'pending' })],
        { session: fakeSession },
      );
      expect(fakeAIJobModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ jobType: 'commentary', seq: 1, status: 'pending' })],
        { session: fakeSession },
      );
      expect(fakeMatchModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: '507f1f77bcf86cd799439011', lastSeq: 0, __v: 0 },
        expect.objectContaining({ $inc: { __v: 1 } }),
        expect.objectContaining({ session: fakeSession, returnDocument: 'after' }),
      );
      expect(fakeSession.endSession).toHaveBeenCalledTimes(1);
    } finally {
      startSessionSpy.mockRestore();
    }
  });

  it('supports limit query on GET /api/matches/:id/balls returning latest N ascending and preserves full since recovery', async () => {
    const createRes = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        teamA: 'India',
        teamB: 'Australia',
        oversLimit: 5,
        striker: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
      });
    const matchId = createRes.body.match.id;

    for (let i = 0; i < 5; i += 1) {
      await request(app)
        .post(`/api/matches/${matchId}/balls`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ bowler: 'Starc', deliveryType: 'normal', batterRuns: i % 4 });
    }

    // Latest 3 balls returned in ascending seq order [3, 4, 5] with lean JSON shape (id/matchId, no _id/__v)
    const limitedRes = await request(app).get(`/api/matches/${matchId}/balls?limit=3`);
    expect(limitedRes.status).toBe(200);
    expect(limitedRes.body.balls.map((b) => b.seq)).toEqual([3, 4, 5]);
    expect(limitedRes.body.balls[0].id).toBeTypeOf('string');
    expect(limitedRes.body.balls[0].matchId).toBe(matchId);
    expect(limitedRes.body.balls[0]._id).toBeUndefined();
    expect(limitedRes.body.balls[0].__v).toBeUndefined();

    // When since is provided, NEVER truncate recovery events even if limit is also passed
    const sinceRes = await request(app).get(`/api/matches/${matchId}/balls?since=1&limit=2`);
    expect(sinceRes.status).toBe(200);
    expect(sinceRes.body.balls.map((b) => b.seq)).toEqual([2, 3, 4, 5]);

    // Invalid limit rejected cleanly with HTTP 400
    expect((await request(app).get(`/api/matches/${matchId}/balls?limit=0`)).status).toBe(400);
    expect((await request(app).get(`/api/matches/${matchId}/balls?limit=201`)).status).toBe(400);
  });

  it('resolves demo match and serves match/balls with a single match lookup (no redundant findById)', async () => {
    const match = await createSampleMatch({ oversLimit: 2 });
    await Match.findByIdAndUpdate(match.id, { $set: { isDemo: true } });

    const findOneSpy = vi.spyOn(Match, 'findOne');
    const findByIdSpy = vi.spyOn(Match, 'findById');
    const existsSpy = vi.spyOn(Match, 'exists');
    try {
      const resolved = await resolveMatch('demo', Match, { loadMatch: true });
      expect(resolved.matchId).toBe(match.id);
      expect(resolved.match.id).toBe(match.id);
      expect(resolved.match.overs).toBe('0.0');
      expect(resolved.match._id).toBeUndefined();
      expect(resolved.match.__v).toBeUndefined();
      expect(findOneSpy).toHaveBeenCalledTimes(1);
      expect(findByIdSpy).not.toHaveBeenCalled();

      findOneSpy.mockClear();
      findByIdSpy.mockClear();
      existsSpy.mockClear();

      const matchRes = await request(app).get('/api/matches/demo');
      expect(matchRes.status).toBe(200);
      expect(matchRes.body.match.id).toBe(match.id);
      expect(matchRes.body.match.overs).toBe('0.0');
      expect(findOneSpy).toHaveBeenCalledTimes(1);
      expect(findByIdSpy).not.toHaveBeenCalled();

      findOneSpy.mockClear();
      findByIdSpy.mockClear();
      existsSpy.mockClear();

      const ballsRes = await request(app).get(`/api/matches/${match.id}/balls?limit=5`);
      expect(ballsRes.status).toBe(200);
      expect(findByIdSpy).toHaveBeenCalledTimes(1);
      expect(existsSpy).not.toHaveBeenCalled();
    } finally {
      findOneSpy.mockRestore();
      findByIdSpy.mockRestore();
      existsSpy.mockRestore();
    }
  });
});
