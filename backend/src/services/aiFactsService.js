import { Ball } from '../models/Ball.js';
import { Match } from '../models/Match.js';

function computeBattingAndBowlingLeaders(balls) {
  const batterStats = new Map();
  const bowlerStats = new Map();

  for (const ball of balls) {
    if (ball.batter) {
      const b = batterStats.get(ball.batter) ?? { name: ball.batter, runs: 0, balls: 0, out: false };
      b.runs += ball.batterRuns || 0;
      if (ball.deliveryType !== 'wide') {
        b.balls += 1;
      }
      if (ball.wicket?.isWicket && ball.wicket.dismissedBatter === ball.batter) {
        b.out = true;
      }
      batterStats.set(ball.batter, b);
    }

    if (ball.bowler) {
      const bw = bowlerStats.get(ball.bowler) ?? {
        name: ball.bowler,
        runsConceded: 0,
        wickets: 0,
        legalBalls: 0,
      };
      const byeRuns = (ball.extras?.bye || 0) + (ball.extras?.legBye || 0);
      bw.runsConceded += (ball.totalRuns || 0) - byeRuns;
      if (ball.isLegal) {
        bw.legalBalls += 1;
      }
      if (ball.wicket?.isWicket && ball.wicket.kind !== 'run_out') {
        bw.wickets += 1;
      }
      bowlerStats.set(ball.bowler, bw);
    }
  }

  const topBatters = [...batterStats.values()]
    .sort((a, b) => b.runs - a.runs || a.balls - b.balls)
    .slice(0, 5)
    .map((b) => ({
      name: b.name,
      runs: b.runs,
      balls: b.balls,
      dismissed: b.out,
    }));

  const topBowlers = [...bowlerStats.values()]
    .sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)
    .slice(0, 5)
    .map((bw) => ({
      name: bw.name,
      wickets: bw.wickets,
      runsConceded: bw.runsConceded,
      overs: `${Math.floor(bw.legalBalls / 6)}.${bw.legalBalls % 6}`,
    }));

  return { topBatters, topBowlers };
}

export function buildDeliveryCommentaryFacts({ ball, match, matchUpdate }) {
  return {
    matchId: ball.matchId?._id ? ball.matchId._id.toString() : String(ball.matchId),
    cycleNumber: match.cycleNumber ?? 1,
    teamA: match.teamA,
    teamB: match.teamB,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    innings: ball.innings,
    seq: ball.seq,
    over: ball.over + 1,
    ballInOver: ball.ballNumber,
    batter: ball.batter,
    nonStriker: ball.nonStriker,
    bowler: ball.bowler,
    deliveryType: ball.deliveryType,
    isLegal: ball.isLegal,
    batterRuns: ball.batterRuns,
    extras: {
      wide: ball.extras?.wide ?? 0,
      noBall: ball.extras?.noBall ?? 0,
      bye: ball.extras?.bye ?? 0,
      legBye: ball.extras?.legBye ?? 0,
      total: ball.extras?.total ?? 0,
    },
    totalRuns: ball.totalRuns,
    wicket: {
      isWicket: Boolean(ball.wicket?.isWicket),
      kind: ball.wicket?.kind ?? null,
      dismissedBatter: ball.wicket?.dismissedBatter ?? null,
      newBatter: ball.wicket?.newBatter ?? null,
    },
    scoreboard: {
      totalRuns: matchUpdate.totalRuns,
      wickets: matchUpdate.wickets,
      overs: `${matchUpdate.currentOver}.${matchUpdate.ballInOver}`,
      status: matchUpdate.status,
      target: matchUpdate.target ?? null,
      result: matchUpdate.result ?? null,
    },
  };
}

export async function buildInningsFacts(matchId, { cycleNumber, innings }, deps = {}) {
  const MatchModel = deps.MatchModel ?? Match;
  const BallModel = deps.BallModel ?? Ball;

  const [match, balls] = await Promise.all([
    MatchModel.findById(matchId).lean(),
    BallModel.find({ matchId, cycleNumber, innings }).sort({ seq: 1 }).lean(),
  ]);

  if (!match) {
    throw new Error('Match not found for innings summary');
  }

  if (balls.length === 0) {
    throw new Error('Cannot summarize an innings with zero persisted deliveries');
  }

  const isFirstInningsSummary =
    innings === 1 && match.cycleNumber === cycleNumber && match.firstInnings;
  const isCurrentInningsSummary =
    match.cycleNumber === cycleNumber && match.currentInnings === innings;

  const legalBalls = isFirstInningsSummary
    ? match.firstInnings.legalBalls
    : isCurrentInningsSummary
      ? match.legalBalls
      : balls.filter((b) => b.isLegal).length;
  const totalRuns = isFirstInningsSummary
    ? match.firstInnings.totalRuns
    : isCurrentInningsSummary
      ? match.totalRuns
      : balls.reduce((sum, b) => sum + (b.totalRuns || 0), 0);
  const wickets = isFirstInningsSummary
    ? match.firstInnings.wickets
    : isCurrentInningsSummary
      ? match.wickets
      : balls.filter((b) => b.wicket?.isWicket).length;
  const fours = balls.filter((b) => b.batterRuns === 4).length;
  const sixes = balls.filter((b) => b.batterRuns === 6).length;
  const extrasTotal = balls.reduce((sum, b) => sum + (b.extras?.total || 0), 0);
  const battingTeam = isFirstInningsSummary
    ? match.firstInnings.battingTeam
    : innings === 1 && match.currentInnings === 2
      ? match.bowlingTeam
      : match.battingTeam;
  const bowlingTeam = isFirstInningsSummary
    ? match.firstInnings.bowlingTeam
    : innings === 1 && match.currentInnings === 2
      ? match.battingTeam
      : match.bowlingTeam;

  const { topBatters, topBowlers } = computeBattingAndBowlingLeaders(balls);

  return {
    matchId: String(matchId),
    cycleNumber,
    innings,
    teamA: match.teamA,
    teamB: match.teamB,
    battingTeam,
    bowlingTeam,
    finalScore: totalRuns,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    oversLimit: match.oversLimit,
    fours,
    sixes,
    extrasTotal,
    target: match.target ?? null,
    result: match.result ?? null,
    topBatters,
    topBowlers,
  };
}

export async function buildAskMatchFacts(matchId, deps = {}) {
  const MatchModel = deps.MatchModel ?? Match;
  const BallModel = deps.BallModel ?? Ball;

  const match = await MatchModel.findById(matchId).lean();
  if (!match) {
    return null;
  }

  const cycleNumber = match.cycleNumber ?? 1;
  const balls = await BallModel.find({
    matchId,
    cycleNumber,
    innings: match.currentInnings,
  })
    .sort({ seq: 1 })
    .lean();

  const totalBallsLimit = (match.oversLimit ?? 20) * 6;
  const ballsRemaining = Math.max(0, totalBallsLimit - (match.legalBalls ?? 0));
  const runsRequired =
    match.currentInnings === 2 && typeof match.target === 'number'
      ? Math.max(0, match.target - (match.totalRuns ?? 0))
      : null;

  const { topBatters, topBowlers } = computeBattingAndBowlingLeaders(balls);
  const recentBalls = balls.slice(-6).map((b) => ({
    seq: b.seq,
    over: `${b.over}.${b.ballNumber}`,
    batter: b.batter,
    bowler: b.bowler,
    deliveryType: b.deliveryType,
    totalRuns: b.totalRuns,
    isWicket: Boolean(b.wicket?.isWicket),
  }));

  return {
    matchId: String(matchId),
    cycleNumber,
    teamA: match.teamA,
    teamB: match.teamB,
    status: match.status,
    currentInnings: match.currentInnings,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    currentScore: match.totalRuns,
    wickets: match.wickets,
    wicketsRemaining: Math.max(0, 10 - (match.wickets ?? 0)),
    overs: `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`,
    oversLimit: match.oversLimit,
    legalBalls: match.legalBalls,
    ballsRemaining,
    striker: match.striker,
    nonStriker: match.nonStriker,
    target: match.target ?? null,
    runsRequired,
    firstInnings: match.firstInnings ?? null,
    winner: match.winner ?? null,
    result: match.result ?? null,
    topBatters,
    topBowlers,
    recentBalls,
  };
}
