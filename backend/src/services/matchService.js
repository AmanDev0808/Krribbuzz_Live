import mongoose from 'mongoose';
import { Ball } from '../models/Ball.js';
import { AIJob } from '../models/AIJob.js';
import { Match } from '../models/Match.js';
import { Outbox } from '../models/Outbox.js';
import { AppError } from '../utils/AppError.js';
import { enqueueCommentaryJob, enqueueInningsSummaryJob } from './aiJobWorker.js';
import {
  buildDeliveryOutboxEvent,
  buildPredictionLockedOutboxEvent,
} from './eventContracts.js';
import { settleOverPredictions } from './predictionService.js';
import { calculateNextDeliveryState } from './scoringEngine.js';

const DEFAULT_MAX_CONCURRENCY_RETRIES = 20;

class ConcurrencyConflictError extends Error {
  constructor(message = 'Concurrent match modification detected') {
    super(message);
    this.name = 'ConcurrencyConflictError';
    this.isConcurrencyConflict = true;
  }
}

function isTransactionsUnsupportedError(err) {
  if (!err) return false;
  const message = String(err.message || '');
  return (
    err.code === 20 ||
    err.codeName === 'IllegalOperation' ||
    /Transaction numbers are only allowed on a replica set/i.test(message) ||
    /Sessions are not supported/i.test(message) ||
    /transactions are not supported/i.test(message)
  );
}

function isRetryableConcurrencyError(err) {
  if (!err) return false;
  if (err instanceof ConcurrencyConflictError || err.isConcurrencyConflict) {
    return true;
  }
  if (err.code === 11000) {
    // Duplicate (matchId, seq) under concurrent writes
    return true;
  }
  if (err.code === 112 || err.codeName === 'WriteConflict') {
    return true;
  }
  if (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError')) {
    return true;
  }
  if (Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  return false;
}

function waitBackoff(attempt) {
  const baseMs = Math.min(5 * (attempt + 1), 40);
  const jitterMs = Math.floor(Math.random() * 15);
  return new Promise((resolve) => setTimeout(resolve, baseMs + jitterMs));
}

function ensureValidObjectId(id, label = 'match id') {
  if (!mongoose.isValidObjectId(id)) {
    throw AppError.badRequest(`Invalid ${label}`);
  }
}

function formatMatchLeanDoc(doc) {
  if (!doc) return doc;
  const { _id, __v, ...rest } = doc;
  return {
    ...rest,
    id: _id?.toString(),
    overs: `${rest.currentOver ?? 0}.${rest.ballInOver ?? 0}`,
  };
}

export async function resolveMatch(idOrAlias, MatchModel = Match, { loadMatch = false } = {}) {
  const raw = typeof idOrAlias === 'string' ? idOrAlias.trim() : String(idOrAlias || '').trim();
  if (!raw) {
    throw AppError.badRequest('Invalid match id');
  }

  if (raw === 'demo') {
    const configuredId = process.env.SIMULATOR_MATCH_ID?.trim();
    const selectFields = loadMatch ? undefined : '_id';

    if (configuredId && mongoose.isValidObjectId(configuredId)) {
      const query = MatchModel.findById(configuredId);
      if (selectFields) query.select(selectFields);
      const configured = await query.lean();
      if (configured) {
        return {
          matchId: configured._id.toString(),
          match: loadMatch ? formatMatchLeanDoc(configured) : null,
        };
      }
    }

    const findDemo = async (filter, sort = { createdAt: -1 }) => {
      const query = MatchModel.findOne(filter).sort(sort);
      if (selectFields) query.select(selectFields);
      return query.lean();
    };

    const demoMatch =
      (await findDemo({ isDemo: true })) ||
      (await findDemo({ status: 'live' })) ||
      (await findDemo({}));

    if (!demoMatch) {
      throw AppError.notFound('Demo match not found');
    }

    return {
      matchId: demoMatch._id.toString(),
      match: loadMatch ? formatMatchLeanDoc(demoMatch) : null,
    };
  }

  ensureValidObjectId(raw, 'match id');
  if (loadMatch) {
    const doc = await MatchModel.findById(raw).lean();
    if (!doc) {
      throw AppError.notFound('Match not found');
    }
    return {
      matchId: doc._id.toString(),
      match: formatMatchLeanDoc(doc),
    };
  }

  return { matchId: raw, match: null };
}

export async function resolveMatchId(idOrAlias, MatchModel = Match) {
  const { matchId } = await resolveMatch(idOrAlias, MatchModel, { loadMatch: false });
  return matchId;
}

export async function createMatch({
  teamA,
  teamB,
  battingTeam,
  oversLimit = 20,
  currentInnings = 1,
  target = null,
  striker,
  nonStriker,
  status = 'live',
}) {
  const cleanTeamA = teamA.trim();
  const cleanTeamB = teamB.trim();

  if (cleanTeamA.toLowerCase() === cleanTeamB.toLowerCase()) {
    throw AppError.badRequest('teamA and teamB must be different teams');
  }

  const chosenBatting = battingTeam ? battingTeam.trim() : cleanTeamA;
  let resolvedBatting;
  let resolvedBowling;

  if (chosenBatting.toLowerCase() === cleanTeamA.toLowerCase()) {
    resolvedBatting = cleanTeamA;
    resolvedBowling = cleanTeamB;
  } else if (chosenBatting.toLowerCase() === cleanTeamB.toLowerCase()) {
    resolvedBatting = cleanTeamB;
    resolvedBowling = cleanTeamA;
  } else {
    throw AppError.badRequest('battingTeam must match either teamA or teamB');
  }

  const cleanStriker = striker.trim();
  const cleanNonStriker = nonStriker.trim();

  if (cleanStriker === cleanNonStriker) {
    throw AppError.badRequest('striker and nonStriker must be different players');
  }

  if (currentInnings === 1 && target !== null && target !== undefined) {
    throw AppError.badRequest('target is only valid for the 2nd innings');
  }

  const match = await Match.create({
    teamA: cleanTeamA,
    teamB: cleanTeamB,
    oversLimit,
    status,
    currentInnings,
    battingTeam: resolvedBatting,
    bowlingTeam: resolvedBowling,
    striker: cleanStriker,
    nonStriker: cleanNonStriker,
    target: target ?? null,
  });

  return match;
}

export async function listMatches(filters = {}) {
  const query = {};
  if (filters.status) {
    query.status = filters.status;
  }

  return Match.find(query).sort({ createdAt: -1 });
}

export async function getMatchById(matchId) {
  ensureValidObjectId(matchId);

  const match = await Match.findById(matchId).lean();
  if (!match) {
    throw AppError.notFound('Match not found');
  }

  return formatMatchLeanDoc(match);
}

const MAX_BALLS_LIMIT = 200;

function formatBallLeanDoc(doc) {
  if (!doc) return doc;
  const { _id, __v, ...rest } = doc;
  return {
    ...rest,
    id: _id?.toString(),
    matchId: doc.matchId?.toString(),
  };
}

export async function getMatchBalls(matchId, { since, limit, skipMatchCheck = false } = {}) {
  ensureValidObjectId(matchId);

  if (!skipMatchCheck) {
    const exists = await Match.exists({ _id: matchId });
    if (!exists) {
      throw AppError.notFound('Match not found');
    }
  }

  const query = { matchId };
  if (since !== undefined) {
    // Preserve full delta/recovery semantics without truncating missed events.
    query.seq = { $gt: since };
    const docs = await Ball.find(query).sort({ seq: 1 }).lean();
    return docs.map(formatBallLeanDoc);
  }

  if (limit !== undefined) {
    const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit))), MAX_BALLS_LIMIT);
    const latestDocs = await Ball.find(query).sort({ seq: -1 }).limit(safeLimit).lean();
    latestDocs.reverse();
    return latestDocs.map(formatBallLeanDoc);
  }

  const docs = await Ball.find(query).sort({ seq: 1 }).lean();
  return docs.map(formatBallLeanDoc);
}

export async function startSecondInnings(matchId, { striker, nonStriker }, options = {}) {
  ensureValidObjectId(matchId);

  const cleanStriker = striker.trim();
  const cleanNonStriker = nonStriker.trim();

  if (cleanStriker === cleanNonStriker) {
    throw AppError.badRequest('striker and nonStriker must be different players');
  }

  const match = await Match.findById(matchId);
  if (!match) {
    throw AppError.notFound('Match not found');
  }

  const { fencingToken } = options;
  if (fencingToken !== undefined && match.fencingToken !== fencingToken) {
    throw AppError.conflict(
      `Stale fencing token: expected ${match.fencingToken}, received ${fencingToken}`,
      'STALE_FENCING_TOKEN',
    );
  }

  if (match.currentInnings !== 1 || match.status !== 'innings_break') {
    throw AppError.conflict(
      'Second innings can only be started when the match is in innings_break after the 1st innings',
      'INVALID_INNINGS_TRANSITION',
    );
  }

  const filter = {
    _id: match._id,
    currentInnings: 1,
    status: 'innings_break',
    __v: match.__v,
    ...(fencingToken !== undefined ? { fencingToken } : {}),
  };

  const updated = await Match.findOneAndUpdate(
    filter,
    {
      $set: {
        currentInnings: 2,
        status: 'live',
        battingTeam: match.bowlingTeam,
        bowlingTeam: match.battingTeam,
        totalRuns: 0,
        wickets: 0,
        legalBalls: 0,
        currentOver: 0,
        ballInOver: 0,
        lockedOver: 0,
        striker: cleanStriker,
        nonStriker: cleanNonStriker,
      },
      $inc: { __v: 1 },
    },
    { returnDocument: 'after', runValidators: true },
  );

  if (!updated) {
    if (fencingToken !== undefined) {
      const latest = await Match.findById(match._id).select('fencingToken').lean();
      if (latest && latest.fencingToken !== fencingToken) {
        throw AppError.conflict(
          `Stale fencing token: expected ${latest.fencingToken}, received ${fencingToken}`,
          'STALE_FENCING_TOKEN',
        );
      }
    }
    throw AppError.conflict('Concurrent modification while starting second innings', 'CONFLICT');
  }

  return updated;
}

export async function registerMatchFencingToken(matchId, { leaderId, fencingToken }) {
  ensureValidObjectId(matchId);

  if (!Number.isInteger(fencingToken) || fencingToken < 1) {
    throw AppError.badRequest('fencingToken must be a positive integer');
  }

  const updated = await Match.findOneAndUpdate(
    {
      _id: matchId,
      fencingToken: { $lt: fencingToken },
    },
    {
      $set: {
        fencingToken,
        leaderId: leaderId ? String(leaderId).trim() : null,
      },
      $inc: { __v: 1 },
    },
    { returnDocument: 'after', runValidators: true },
  );

  if (!updated) {
    const existing = await Match.findById(matchId).select('fencingToken').lean();
    if (!existing) {
      throw AppError.notFound('Match not found');
    }
    throw AppError.conflict(
      `Cannot register stale fencing token ${fencingToken}; authoritative token is ${existing.fencingToken}`,
      'STALE_FENCING_TOKEN',
    );
  }

  return updated;
}

export async function startNewDemoCycle(matchId, { striker, nonStriker }, options = {}) {
  ensureValidObjectId(matchId);

  const cleanStriker = striker.trim();
  const cleanNonStriker = nonStriker.trim();

  if (cleanStriker === cleanNonStriker) {
    throw AppError.badRequest('striker and nonStriker must be different players');
  }

  const match = await Match.findById(matchId);
  if (!match) {
    throw AppError.notFound('Match not found');
  }

  const { fencingToken } = options;
  if (fencingToken !== undefined && match.fencingToken !== fencingToken) {
    throw AppError.conflict(
      `Stale fencing token: expected ${match.fencingToken}, received ${fencingToken}`,
      'STALE_FENCING_TOKEN',
    );
  }

  if (match.status !== 'completed') {
    throw AppError.conflict(
      'A new demo cycle can only start after the current cycle is completed',
      'INVALID_CYCLE_TRANSITION',
    );
  }

  const filter = {
    _id: match._id,
    status: 'completed',
    cycleNumber: match.cycleNumber,
    __v: match.__v,
    ...(fencingToken !== undefined ? { fencingToken } : {}),
  };

  const updated = await Match.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'live',
        currentInnings: 1,
        battingTeam: match.teamA,
        bowlingTeam: match.teamB,
        totalRuns: 0,
        wickets: 0,
        legalBalls: 0,
        currentOver: 0,
        ballInOver: 0,
        lockedOver: 0,
        striker: cleanStriker,
        nonStriker: cleanNonStriker,
        target: null,
        firstInnings: null,
        winner: null,
        result: null,
      },
      $inc: {
        cycleNumber: 1,
        __v: 1,
      },
    },
    { returnDocument: 'after', runValidators: true },
  );

  if (!updated) {
    if (fencingToken !== undefined) {
      const latest = await Match.findById(match._id).select('fencingToken').lean();
      if (latest && latest.fencingToken !== fencingToken) {
        throw AppError.conflict(
          `Stale fencing token: expected ${latest.fencingToken}, received ${fencingToken}`,
          'STALE_FENCING_TOKEN',
        );
      }
    }
    throw AppError.conflict('Concurrent modification while starting new demo cycle', 'CONFLICT');
  }

  return updated;
}

async function executeScoringAttempt({
  matchId,
  deliveryInput,
  expectedSeq,
  session,
  deps,
  onBallSaved,
  onOutboxSaved,
  onAIJobSaved,
}) {
  const MatchModel = deps.MatchModel ?? Match;
  const BallModel = deps.BallModel ?? Ball;
  const OutboxModel = deps.OutboxModel ?? Outbox;
  const AIJobModel = deps.AIJobModel ?? AIJob;
  const fencingToken = deps.fencingToken;

  const findQuery = MatchModel.findById(matchId);
  const match = session ? await findQuery.session(session) : await findQuery;

  if (!match) {
    throw AppError.notFound('Match not found');
  }

  if (fencingToken !== undefined && match.fencingToken !== fencingToken) {
    throw AppError.conflict(
      `Stale fencing token: expected ${match.fencingToken}, received ${fencingToken}`,
      'STALE_FENCING_TOKEN',
    );
  }

  if (expectedSeq !== undefined && match.lastSeq !== expectedSeq) {
    throw AppError.conflict(
      `Stale match state: expected seq ${expectedSeq}, current seq is ${match.lastSeq}`,
      'STALE_MATCH_STATE',
    );
  }

  const computed = calculateNextDeliveryState(match.toObject({ transform: false }), deliveryInput);
  const apiOver = (match.currentOver ?? 0) + 1;
  const cycleNumber = match.cycleNumber ?? 1;
  const isOverStart = apiOver > (match.lockedOver ?? 0);

  if (isOverStart) {
    computed.matchUpdate.lockedOver = apiOver;
  }

  const savedBall = session
    ? (await BallModel.create([computed.ball], { session }))[0]
    : await BallModel.create(computed.ball);

  onBallSaved?.(savedBall);

  if (typeof deps.onBeforeOutboxCreate === 'function') {
    await deps.onBeforeOutboxCreate({
      mode: session ? 'transaction' : 'standalone',
      session,
      match,
      ball: savedBall,
      computed,
    });
  }

  const outboxDoc = buildDeliveryOutboxEvent({
    ball: savedBall,
    match,
    matchUpdate: computed.matchUpdate,
  });

  const savedOutbox = session
    ? (await OutboxModel.create([outboxDoc], { session }))[0]
    : await OutboxModel.create(outboxDoc);

  onOutboxSaved?.(savedOutbox);

  if (isOverStart && deps.emitPredictionEvents !== false) {
    const lockOutboxDoc = buildPredictionLockedOutboxEvent({
      matchId: match._id,
      cycleNumber,
      innings: match.currentInnings,
      over: apiOver,
      seq: savedBall.seq,
    });
    const savedLockOutbox = session
      ? (await OutboxModel.create([lockOutboxDoc], { session }))[0]
      : await OutboxModel.create(lockOutboxDoc);
    onOutboxSaved?.(savedLockOutbox);
  }

  if (deps.enqueueAIJobs !== false) {
    if (typeof deps.onBeforeAIJobCreate === 'function') {
      await deps.onBeforeAIJobCreate({
        mode: session ? 'transaction' : 'standalone',
        session,
        match,
        ball: savedBall,
        computed,
      });
    }

    const commentaryJob = await enqueueCommentaryJob(
      {
        ball: savedBall,
        match,
        matchUpdate: computed.matchUpdate,
        meta: computed.meta,
        commentaryMode: deps.commentaryMode,
        session,
      },
      { AIJobModel },
    );
    if (commentaryJob) onAIJobSaved?.(commentaryJob);

    if (computed.meta.inningsEnded) {
      const summaryJob = await enqueueInningsSummaryJob(
        { match, matchUpdate: computed.matchUpdate, session },
        { AIJobModel },
      );
      if (summaryJob) onAIJobSaved?.(summaryJob);
    }
  }

  if (typeof deps.onBeforeMatchUpdate === 'function') {
    await deps.onBeforeMatchUpdate({
      mode: session ? 'transaction' : 'standalone',
      session,
      match,
      ball: savedBall,
      outboxEvent: savedOutbox,
      computed,
    });
  }

  const updateOptions = {
    returnDocument: 'after',
    runValidators: true,
    ...(session ? { session } : {}),
  };

  const matchUpdateFilter = {
    _id: match._id,
    lastSeq: match.lastSeq,
    __v: match.__v,
    ...(fencingToken !== undefined ? { fencingToken } : {}),
  };

  const updatedMatch = await MatchModel.findOneAndUpdate(
    matchUpdateFilter,
    {
      $set: computed.matchUpdate,
      $inc: { __v: 1 },
    },
    updateOptions,
  );

  if (!updatedMatch) {
    if (fencingToken !== undefined) {
      const latestQuery = MatchModel.findById(match._id);
      const latest = session ? await latestQuery.session(session) : await latestQuery;
      if (latest && latest.fencingToken !== fencingToken) {
        throw AppError.conflict(
          `Stale fencing token: expected ${latest.fencingToken}, received ${fencingToken}`,
          'STALE_FENCING_TOKEN',
        );
      }
    }
    throw new ConcurrencyConflictError('Concurrent modification detected while updating match');
  }

  let settlement = null;
  if (
    (computed.meta.overCompleted || computed.meta.inningsEnded) &&
    deps.settlePredictions !== false
  ) {
    settlement = await settleOverPredictions(
      {
        matchId: match._id,
        cycleNumber,
        innings: match.currentInnings,
        over: apiOver,
        triggerSeq: savedBall.seq,
      },
      {
        BallModel,
        OutboxModel,
        session,
        emitOutboxEvents: deps.emitPredictionEvents !== false,
      },
    );
  }

  return {
    ball: savedBall,
    match: updatedMatch,
    outboxEvent: savedOutbox,
    predictionLocked: isOverStart ? { cycleNumber, innings: match.currentInnings, over: apiOver } : null,
    settlement,
    persistenceMode: session ? 'transaction' : 'standalone_compensated',
  };
}

async function runAttemptWithTransaction(matchId, deliveryInput, expectedSeq, deps) {
  const session = await mongoose.startSession();

  try {
    let outcome = null;
    await session.withTransaction(async () => {
      outcome = await executeScoringAttempt({
        matchId,
        deliveryInput,
        expectedSeq,
        session,
        deps,
      });
    });
    return outcome;
  } finally {
    await session.endSession();
  }
}

async function runAttemptStandalone(matchId, deliveryInput, expectedSeq, deps) {
  const BallModel = deps.BallModel ?? Ball;
  const OutboxModel = deps.OutboxModel ?? Outbox;
  const AIJobModel = deps.AIJobModel ?? AIJob;
  let savedBallId = null;
  const savedOutboxIds = [];
  const savedAIJobIds = [];

  try {
    return await executeScoringAttempt({
      matchId,
      deliveryInput,
      expectedSeq,
      session: null,
      deps,
      onBallSaved(savedBall) {
        savedBallId = savedBall._id;
      },
      onOutboxSaved(savedOutbox) {
        if (savedOutbox?._id) {
          savedOutboxIds.push(savedOutbox._id);
        }
      },
      onAIJobSaved(savedJob) {
        if (savedJob?._id) {
          savedAIJobIds.push(savedJob._id);
        }
      },
    });
  } catch (err) {
    // Compensate in reverse order when native transactions are unsupported.
    if (savedAIJobIds.length > 0) {
      await AIJobModel.deleteMany({ _id: { $in: savedAIJobIds } }).catch(() => {});
    }
    if (savedOutboxIds.length > 0) {
      await OutboxModel.deleteMany({ _id: { $in: savedOutboxIds } }).catch(() => {});
    }
    if (savedBallId) {
      await BallModel.deleteOne({ _id: savedBallId }).catch(() => {});
    }
    throw err;
  }
}

export async function recordDelivery(matchId, deliveryInput, deps = {}) {
  ensureValidObjectId(matchId);

  const expectedSeq = deliveryInput?.expectedSeq;
  const maxRetries = deps.maxRetries ?? DEFAULT_MAX_CONCURRENCY_RETRIES;
  let useStandalone = deps.forceStandalone === true;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      if (useStandalone) {
        return await runAttemptStandalone(matchId, deliveryInput, expectedSeq, deps);
      }

      try {
        return await runAttemptWithTransaction(matchId, deliveryInput, expectedSeq, deps);
      } catch (err) {
        if (isTransactionsUnsupportedError(err)) {
          useStandalone = true;
          return await runAttemptStandalone(matchId, deliveryInput, expectedSeq, deps);
        }
        throw err;
      }
    } catch (err) {
      if (isRetryableConcurrencyError(err) && attempt < maxRetries) {
        await waitBackoff(attempt);
        continue;
      }

      if (isRetryableConcurrencyError(err)) {
        throw AppError.conflict(
          'Could not record delivery due to concurrent updates; please retry',
          'CONCURRENCY_CONFLICT',
        );
      }

      throw err;
    }
  }

  throw AppError.conflict(
    'Could not record delivery due to concurrent updates; please retry',
    'CONCURRENCY_CONFLICT',
  );
}
