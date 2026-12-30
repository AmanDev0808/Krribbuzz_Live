import mongoose from 'mongoose';
import { Ball } from '../models/Ball.js';
import crypto from 'node:crypto';
import {
  acquireDistributedLock,
  releaseDistributedLock,
  startLockRenewal,
} from '../utils/distributedJobLock.js';
import { Match } from '../models/Match.js';
import { Outbox } from '../models/Outbox.js';
import { PREDICTION_BUCKETS, Prediction } from '../models/Prediction.js';
import { AppError } from '../utils/AppError.js';
import {
  buildLeaderboardUpdatedOutboxEvent,
  buildOverCompletedOutboxEvent,
  buildPredictionSettledOutboxEvent,
} from './eventContracts.js';

const DEFAULT_MAX_RETRIES = 10;

class RetryableConflictError extends Error {
  constructor(message = 'Concurrent match modification detected') {
    super(message);
    this.name = 'RetryableConflictError';
    this.isRetryableConflict = true;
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

function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof RetryableConflictError || err.isRetryableConflict) return true;
  if (err.code === 112 || err.codeName === 'WriteConflict') return true;
  if (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError')) {
    return true;
  }
  if (Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  return false;
}

function waitBackoff(attempt) {
  const baseMs = Math.min(5 * (attempt + 1), 30);
  const jitterMs = Math.floor(Math.random() * 10);
  return new Promise((resolve) => setTimeout(resolve, baseMs + jitterMs));
}

function ensureValidObjectId(id, label = 'match id') {
  if (!mongoose.isValidObjectId(id)) {
    throw AppError.badRequest(`Invalid ${label}`);
  }
}

/**
 * Bucket mapping:
 *   0 -> 0–5 runs
 *   1 -> 6–10 runs
 *   2 -> 11+ runs
 */
export function runsToBucket(actualRuns) {
  if (!Number.isInteger(actualRuns) || actualRuns < 0) {
    throw new Error('actualRuns must be a non-negative integer');
  }
  if (actualRuns <= 5) return 0;
  if (actualRuns <= 10) return 1;
  return 2;
}

/**
 * Scoring rules:
 *   Exact bucket match   -> 10 points
 *   Adjacent bucket      -> 3 points
 *   Otherwise            -> 0 points
 */
export function calculatePredictionPoints(predictedBucket, actualBucket) {
  if (!PREDICTION_BUCKETS.includes(predictedBucket) || !PREDICTION_BUCKETS.includes(actualBucket)) {
    throw new Error('Buckets must be 0, 1, or 2');
  }
  const diff = Math.abs(predictedBucket - actualBucket);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

function validatePredictionWindow(match, { innings, over }) {
  if (!match) {
    throw AppError.notFound('Match not found');
  }

  if (match.status === 'completed') {
    throw AppError.conflict('Cannot submit predictions for a completed match', 'MATCH_COMPLETED');
  }

  if (innings !== 1 && innings !== 2) {
    throw AppError.badRequest('innings must be 1 or 2');
  }

  if (!Number.isInteger(over) || over < 1 || over > match.oversLimit) {
    throw AppError.badRequest(`over must be an integer between 1 and ${match.oversLimit}`);
  }

  if (innings < match.currentInnings) {
    throw AppError.conflict(
      `Innings ${innings} has already completed`,
      'INNINGS_ALREADY_COMPLETED',
    );
  }

  if (innings === match.currentInnings && match.status === 'innings_break') {
    throw AppError.conflict(
      `Innings ${innings} has already completed`,
      'INNINGS_ALREADY_COMPLETED',
    );
  }

  // API `over` is 1-indexed (1..oversLimit).
  // match.lockedOver is the highest 1-indexed over whose first delivery has started (0 = none).
  if (innings === match.currentInnings && over <= match.lockedOver) {
    throw AppError.conflict(
      `Prediction window for innings ${innings}, over ${over} is already locked`,
      'OVER_ALREADY_STARTED',
    );
  }
}

async function executeSubmitAttempt({ matchId, userId, innings, over, bucket, session, deps }) {
  const MatchModel = deps.MatchModel ?? Match;
  const PredictionModel = deps.PredictionModel ?? Prediction;

  const findQuery = MatchModel.findById(matchId);
  const match = session ? await findQuery.session(session) : await findQuery;

  validatePredictionWindow(match, { innings, over });

  if (typeof deps.onBeforeLock === 'function') {
    await deps.onBeforeLock({ match, session, mode: session ? 'transaction' : 'standalone' });
  }

  // Atomically validate the window and bump Match.__v so any concurrent recordDelivery()
  // starting this same over serializes against this prediction submission.
  const openWindowCondition = {
    _id: match._id,
    cycleNumber: match.cycleNumber,
    status: { $ne: 'completed' },
    __v: match.__v,
    $or: [
      { currentInnings: { $lt: innings } },
      {
        currentInnings: innings,
        status: { $ne: 'innings_break' },
        lockedOver: { $lt: over },
      },
    ],
  };

  const lockResult = await MatchModel.findOneAndUpdate(
    openWindowCondition,
    { $inc: { __v: 1 } },
    { returnDocument: 'after', ...(session ? { session } : {}) },
  );

  if (!lockResult) {
    const latestQuery = MatchModel.findById(match._id);
    const latest = session ? await latestQuery.session(session) : await latestQuery;
    // Re-validate to produce an accurate domain error if the over actually started or match ended.
    validatePredictionWindow(latest, { innings, over });
    throw new RetryableConflictError('Concurrent match state update while validating prediction');
  }

  const predictionDoc = {
    matchId: match._id,
    cycleNumber: match.cycleNumber,
    userId,
    innings,
    over,
    bucket,
    pointsAwarded: 0,
    status: 'pending',
    actualRuns: null,
    actualBucket: null,
    settledAt: null,
  };

  try {
    const created = session
      ? (await PredictionModel.create([predictionDoc], { session }))[0]
      : await PredictionModel.create(predictionDoc);
    return {
      prediction: created,
      persistenceMode: session ? 'transaction' : 'standalone_conditional',
    };
  } catch (err) {
    if (err?.code === 11000) {
      throw AppError.conflict(
        `You have already submitted a prediction for innings ${innings}, over ${over}`,
        'PREDICTION_ALREADY_EXISTS',
      );
    }
    throw err;
  }
}

export async function submitPrediction(matchId, userId, { innings, over, bucket }, deps = {}) {
  ensureValidObjectId(matchId, 'match id');
  ensureValidObjectId(userId, 'user id');

  if (!PREDICTION_BUCKETS.includes(bucket)) {
    throw AppError.badRequest('bucket must be 0 (0-5), 1 (6-10), or 2 (11+)');
  }

  const maxRetries = deps.maxRetries ?? DEFAULT_MAX_RETRIES;
  let useStandalone = deps.forceStandalone === true;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      if (useStandalone) {
        return await executeSubmitAttempt({
          matchId,
          userId,
          innings,
          over,
          bucket,
          session: null,
          deps,
        });
      }

      const session = await mongoose.startSession();
      try {
        let outcome = null;
        await session.withTransaction(async () => {
          outcome = await executeSubmitAttempt({
            matchId,
            userId,
            innings,
            over,
            bucket,
            session,
            deps,
          });
        });
        return outcome;
      } catch (err) {
        if (isTransactionsUnsupportedError(err)) {
          useStandalone = true;
          return await executeSubmitAttempt({
            matchId,
            userId,
            innings,
            over,
            bucket,
            session: null,
            deps,
          });
        }
        throw err;
      } finally {
        await session.endSession();
      }
    } catch (err) {
      if (isRetryableError(err) && attempt < maxRetries) {
        await waitBackoff(attempt);
        continue;
      }
      if (isRetryableError(err)) {
        throw AppError.conflict(
          'Could not submit prediction due to concurrent match updates; please retry',
          'CONCURRENCY_CONFLICT',
        );
      }
      throw err;
    }
  }

  throw AppError.conflict(
    'Could not submit prediction due to concurrent match updates; please retry',
    'CONCURRENCY_CONFLICT',
  );
}

/**
 * Computes actual runs for a completed over from persisted Ball documents.
 * Note: `apiOver` is 1-indexed; Ball.over is 0-indexed (`ballOver = apiOver - 1`).
 * Includes batter runs and all extras (wides, no-balls, byes, leg-byes) via Ball.totalRuns.
 */
export async function calculateOverActualRuns({
  matchId,
  cycleNumber,
  innings,
  over,
  session = null,
  BallModel = Ball,
}) {
  const internalOver = over - 1;
  const query = BallModel.find({
    matchId,
    cycleNumber,
    innings,
    over: internalOver,
  }).select('totalRuns');

  const balls = session ? await query.session(session).lean() : await query.lean();
  const actualRuns = balls.reduce((sum, b) => sum + (b.totalRuns || 0), 0);
  return {
    actualRuns,
    actualBucket: runsToBucket(actualRuns),
    ballCount: balls.length,
  };
}

/**
 * Idempotently settles all pending predictions for a completed over.
 * Uses conditional status:'pending' updates so duplicate settlement never double-awards points.
 */
export async function settleOverPredictions(
  { matchId, cycleNumber, innings, over, triggerSeq = null },
  deps = {},
) {
  const PredictionModel = deps.PredictionModel ?? Prediction;
  const BallModel = deps.BallModel ?? Ball;
  const OutboxModel = deps.OutboxModel ?? Outbox;
  const session = deps.session ?? null;
  const emitOutboxEvents = deps.emitOutboxEvents ?? true;

  const { actualRuns, actualBucket } = await calculateOverActualRuns({
    matchId,
    cycleNumber,
    innings,
    over,
    session,
    BallModel,
  });

  const pendingQuery = PredictionModel.find({
    matchId,
    cycleNumber,
    innings,
    over,
    status: 'pending',
  });
  const pendingPredictions = session ? await pendingQuery.session(session) : await pendingQuery;

  const settledAt = new Date();
  let settledCount = 0;

  for (const pred of pendingPredictions) {
    const pointsAwarded = calculatePredictionPoints(pred.bucket, actualBucket);
    const updated = await PredictionModel.findOneAndUpdate(
      { _id: pred._id, status: 'pending' },
      {
        $set: {
          status: 'settled',
          actualRuns,
          actualBucket,
          pointsAwarded,
          settledAt,
        },
      },
      { returnDocument: 'after', ...(session ? { session } : {}) },
    );
    if (updated) {
      settledCount += 1;
    }
  }

  if (emitOutboxEvents && triggerSeq !== null && triggerSeq >= 1) {
    const eventsToCreate = [
      buildOverCompletedOutboxEvent({
        matchId,
        cycleNumber,
        innings,
        over,
        seq: triggerSeq,
        actualRuns,
        actualBucket,
      }),
      buildPredictionSettledOutboxEvent({
        matchId,
        cycleNumber,
        innings,
        over,
        seq: triggerSeq,
        actualRuns,
        actualBucket,
        settledCount,
      }),
    ];

    if (settledCount > 0) {
      const topEntries = await getMatchLeaderboard(matchId, { limit: 10, session });
      eventsToCreate.push(
        buildLeaderboardUpdatedOutboxEvent({
          matchId,
          cycleNumber,
          innings,
          over,
          seq: triggerSeq,
          topEntries,
        }),
      );
    }

    for (const outboxDoc of eventsToCreate) {
      try {
        if (session) {
          await OutboxModel.create([outboxDoc], { session });
        } else {
          await OutboxModel.create(outboxDoc);
        }
      } catch (err) {
        // Ignore duplicate (matchId, seq, eventType) on idempotent settlement retries.
        if (err?.code !== 11000) {
          throw err;
        }
      }
    }
  }

  return {
    actualRuns,
    actualBucket,
    settledCount,
  };
}

function hasInningsOrCycleEnded(match, cycleNumber, innings) {
  if (!match) return false;
  if (match.cycleNumber > cycleNumber) return true;
  if (match.cycleNumber === cycleNumber && match.currentInnings > innings) return true;
  if (
    match.cycleNumber === cycleNumber &&
    match.currentInnings === innings &&
    (match.status === 'innings_break' || match.status === 'completed')
  ) {
    return true;
  }
  return false;
}

/**
 * Recovers any pending predictions belonging to:
 * 1. Completed overs (6+ legal balls persisted), OR
 * 2. Incomplete overs whose innings, match, or demo cycle has already ended.
 * Uses idempotent conditional updates inside settleOverPredictions() so multiple
 * backend instances can execute recovery concurrently without double-awarding points.
 */
export async function recoverPendingOverSettlements(matchId, deps = {}) {
  const PredictionModel = deps.PredictionModel ?? Prediction;
  const BallModel = deps.BallModel ?? Ball;
  const MatchModel = deps.MatchModel ?? Match;
  const isLockLost = typeof deps.isLockLost === 'function' ? deps.isLockLost : () => false;

  const filter = { status: 'pending' };
  if (matchId) {
    ensureValidObjectId(matchId, 'match id');
    filter.matchId = new mongoose.Types.ObjectId(String(matchId));
  }

  const pendingGroups = await PredictionModel.aggregate([
    { $match: filter },
    {
      $group: {
        _id: {
          matchId: '$matchId',
          cycleNumber: '$cycleNumber',
          innings: '$innings',
          over: '$over',
        },
      },
    },
  ]);

  const matchCache = new Map();
  const results = [];

  for (const group of pendingGroups) {
    if (isLockLost()) {
      break;
    }
    const { matchId: gMatchId, cycleNumber, innings, over } = group._id;
    const gMatchIdStr = gMatchId.toString();

    const legalBallsInOver = await BallModel.countDocuments({
      matchId: gMatchId,
      cycleNumber,
      innings,
      over: over - 1,
      isLegal: true,
    });

    let shouldSettle = legalBallsInOver >= 6;
    let isIncompleteOver = false;

    if (!shouldSettle) {
      let match = matchCache.get(gMatchIdStr);
      if (match === undefined) {
        match = await MatchModel.findById(gMatchId)
          .select('cycleNumber currentInnings status')
          .lean();
        matchCache.set(gMatchIdStr, match);
      }

      if (hasInningsOrCycleEnded(match, cycleNumber, innings)) {
        shouldSettle = true;
        isIncompleteOver = true;
      }
    }

    if (shouldSettle) {
      const lastBall = await BallModel.findOne({
        matchId: gMatchId,
        cycleNumber,
        innings,
        over: over - 1,
      })
        .sort({ seq: -1 })
        .select('seq')
        .lean();

      const settled = await settleOverPredictions(
        {
          matchId: gMatchId,
          cycleNumber,
          innings,
          over,
          triggerSeq: lastBall?.seq ?? null,
        },
        deps,
      );
      results.push({
        matchId: gMatchIdStr,
        cycleNumber,
        innings,
        over,
        incompleteOver: isIncompleteOver,
        ...settled,
      });
    }
  }

  return results;
}

/**
 * Lifecycle runner that performs automatic startup recovery of pending prediction
 * settlements, retries with bounded exponential backoff on temporary DB errors,
 * and runs periodic recovery without blocking unrelated backend startup.
 */
export function createSettlementRecoveryRunner(options = {}) {
  const instanceId = options.instanceId ?? 'instance-1';
  const matchId = options.matchId ?? undefined;
  const intervalMs = options.intervalMs ?? 30_000;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 1_000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 15_000;
  const maxStartupRetries = options.maxStartupRetries ?? 5;
  const lockTtlMs = options.lockTtlMs ?? Math.max(intervalMs, 30_000);
  const lockKey = options.lockKey ?? `lock:settlement_recovery:${matchId || 'all'}`;
  const getRedisClient = options.getRedisClient;
  const recoverFn = options.recoverFn ?? recoverPendingOverSettlements;
  const deps = options.deps ?? {};
  const log =
    options.logger ??
    ((level, event, details = {}) => {
      const entry = JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        component: 'SettlementRecovery',
        instanceId,
        event,
        ...details,
      });
      if (level === 'error') console.error(entry);
      else if (level === 'warn') console.warn(entry);
      else console.log(entry);
    });

  let running = false;
  let periodicTimer = null;
  let retryTimer = null;
  let inFlightPromise = null;
  let consecutiveFailures = 0;
  let skippedCount = 0;
  let activeLock = null;

  function clearTimers() {
    if (periodicTimer) {
      clearTimeout(periodicTimer);
      periodicTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleNextPeriodic() {
    if (!running || intervalMs <= 0 || periodicTimer) return;
    periodicTimer = setTimeout(() => {
      periodicTimer = null;
      void runOnce('periodic');
    }, intervalMs);
    periodicTimer.unref?.();
  }

  function computeRetryDelayMs(failureCount) {
    const exp = Math.max(0, Math.min(failureCount - 1, 10));
    return Math.min(baseRetryDelayMs * 2 ** exp, maxRetryDelayMs);
  }

  function scheduleRetry() {
    if (!running || retryTimer) return;
    if (consecutiveFailures > maxStartupRetries) {
      log('warn', 'recovery_retry_cap_reached', {
        consecutiveFailures,
        nextPeriodicIntervalMs: intervalMs,
      });
      return;
    }

    const delayMs = computeRetryDelayMs(consecutiveFailures);
    log('warn', 'recovery_retry_scheduled', {
      attempt: consecutiveFailures,
      delayMs,
    });

    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runOnce('retry');
    }, delayMs);
    retryTimer.unref?.();
  }

  async function runOnce(trigger = 'manual') {
    if (inFlightPromise) {
      skippedCount += 1;
      log('warn', 'recovery_skipped', { trigger, reason: 'already_running' });
      return { ok: false, skipped: true, reason: 'already_running' };
    }

    inFlightPromise = (async () => {
      let lockRenewal = null;
      let lockLost = false;

      try {
        const ownerId = `${instanceId}:${crypto.randomUUID()}`;
        const lock = await acquireDistributedLock({
          key: lockKey,
          ownerId,
          ttlMs: lockTtlMs,
          ...(getRedisClient ? { getRedisClient } : {}),
        });

        if (!lock.acquired) {
          skippedCount += 1;
          log('info', 'recovery_skipped', { trigger, reason: 'lock_held', lockKey });
          return { ok: false, skipped: true, reason: 'lock_held' };
        }

        activeLock = { key: lockKey, ownerId, mode: lock.mode };
        lockRenewal = startLockRenewal({
          key: lockKey,
          ownerId,
          mode: lock.mode,
          ttlMs: lockTtlMs,
          ...(options.lockRenewIntervalMs !== undefined
            ? { renewIntervalMs: options.lockRenewIntervalMs }
            : {}),
          ...(getRedisClient ? { getRedisClient } : {}),
          onLockLost: () => {
            lockLost = true;
            log('warn', 'recovery_lock_lost', { trigger, lockKey });
          },
        });
        log('info', 'recovery_started', { trigger, lockMode: lock.mode });

        const results = await recoverFn(matchId, {
          ...deps,
          isLockLost: () => lockLost,
        });
        consecutiveFailures = 0;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        const totalSettled = results.reduce((sum, r) => sum + (r.settledCount || 0), 0);
        log('info', 'recovery_completed', {
          trigger,
          lockLost,
          oversRecovered: results.length,
          predictionsSettled: totalSettled,
        });
        return { ok: true, results, ...(lockLost ? { lockLost: true } : {}) };
      } catch (err) {
        consecutiveFailures += 1;
        log('error', 'recovery_failed', {
          trigger,
          consecutiveFailures,
          error: err?.message || String(err),
        });
        if (running) {
          scheduleRetry();
        }
        return { ok: false, error: err };
      } finally {
        if (lockRenewal) {
          await lockRenewal.stop();
        }
        const lockToRelease = activeLock;
        activeLock = null;
        if (lockToRelease && !lockLost) {
          await releaseDistributedLock({
            ...lockToRelease,
            ...(getRedisClient ? { getRedisClient } : {}),
          });
        }
        inFlightPromise = null;
        if (running && trigger !== 'startup') {
          scheduleNextPeriodic();
        }
      }
    })();

    return inFlightPromise;
  }

  async function start() {
    if (running) return null;
    running = true;

    const initialResult = await runOnce('startup');
    if (running && intervalMs > 0) {
      scheduleNextPeriodic();
    }

    return initialResult;
  }

  async function stop() {
    running = false;
    clearTimers();
    if (inFlightPromise) {
      await inFlightPromise;
    }
    if (activeLock) {
      const lockToRelease = activeLock;
      activeLock = null;
      await releaseDistributedLock({
        ...lockToRelease,
        ...(getRedisClient ? { getRedisClient } : {}),
      });
    }
    log('info', 'recovery_stopped', {});
  }

  return {
    start,
    stop,
    runOnce,
    getStatus: () => ({
      running,
      consecutiveFailures,
      inFlight: Boolean(inFlightPromise),
    }),
  };
}

/**
 * Aggregates settled prediction points into a deterministically ranked leaderboard.
 * Tie-breaking: totalPoints DESC, exactHits DESC, userId ASC.
 * Projects only safe public user fields (`name`), never emails, hashes, or tokens.
 */
export async function getMatchLeaderboard(matchId, options = {}) {
  ensureValidObjectId(matchId, 'match id');

  const { cycleNumber, limit = 50, session = null } = options;
  const matchFilter = {
    matchId: new mongoose.Types.ObjectId(String(matchId)),
    status: 'settled',
  };

  if (cycleNumber !== undefined) {
    matchFilter.cycleNumber = cycleNumber;
  }

  const pipeline = [
    { $match: matchFilter },
    {
      $group: {
        _id: '$userId',
        totalPoints: { $sum: '$pointsAwarded' },
        settledPredictions: { $sum: 1 },
        exactHits: {
          $sum: { $cond: [{ $eq: ['$pointsAwarded', 10] }, 1, 0] },
        },
        adjacentHits: {
          $sum: { $cond: [{ $eq: ['$pointsAwarded', 3] }, 1, 0] },
        },
      },
    },
    {
      $sort: {
        totalPoints: -1,
        exactHits: -1,
        _id: 1,
      },
    },
    { $limit: Math.min(Math.max(1, Number(limit) || 50), 200) },
    {
      $lookup: {
        from: 'users',
        localField: '_id',
        foreignField: '_id',
        as: 'user',
      },
    },
    {
      $unwind: {
        path: '$user',
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $project: {
        _id: 0,
        userId: { $toString: '$_id' },
        name: { $ifNull: ['$user.name', 'Fan'] },
        totalPoints: 1,
        settledPredictions: 1,
        exactHits: 1,
        adjacentHits: 1,
      },
    },
  ];

  const agg = Prediction.aggregate(pipeline);
  const rows = session ? await agg.session(session) : await agg;

  return rows.map((row, idx) => ({
    rank: idx + 1,
    userId: row.userId,
    name: row.name,
    totalPoints: row.totalPoints,
    settledPredictions: row.settledPredictions,
    exactHits: row.exactHits,
    adjacentHits: row.adjacentHits,
  }));
}

/**
 * Retrieves an authenticated fan's own predictions for a match (scoped to userId
 * and current or specified cycleNumber), sorted by innings DESC, over DESC.
 */
function formatPredictionLeanDoc(doc) {
  if (!doc) return doc;
  const { _id, __v, ...rest } = doc;
  return {
    ...rest,
    id: _id?.toString(),
    matchId: rest.matchId?.toString(),
    userId: rest.userId?.toString(),
  };
}

export async function getMyPredictions(matchId, userId, options = {}, deps = {}) {
  ensureValidObjectId(matchId, 'match id');
  ensureValidObjectId(userId, 'user id');

  const MatchModel = deps.MatchModel ?? Match;
  const PredictionModel = deps.PredictionModel ?? Prediction;

  const hasExplicitCycle =
    options.cycleNumber !== undefined &&
    options.cycleNumber !== null &&
    Number.isInteger(Number(options.cycleNumber)) &&
    Number(options.cycleNumber) >= 1;

  let targetCycle;
  if (hasExplicitCycle) {
    const exists = await MatchModel.exists({ _id: matchId });
    if (!exists) {
      throw AppError.notFound('Match not found');
    }
    targetCycle = Number(options.cycleNumber);
  } else {
    const match = await MatchModel.findById(matchId).select('cycleNumber').lean();
    if (!match) {
      throw AppError.notFound('Match not found');
    }
    targetCycle = match.cycleNumber ?? 1;
  }

  const predictions = await PredictionModel.find({
    matchId: new mongoose.Types.ObjectId(String(matchId)),
    userId: new mongoose.Types.ObjectId(String(userId)),
    cycleNumber: targetCycle,
  })
    .sort({ innings: -1, over: -1 })
    .lean()
    .exec();

  return {
    matchId: String(matchId),
    cycleNumber: targetCycle,
    predictions: predictions.map((doc) =>
      typeof doc.toJSON === 'function' ? doc.toJSON() : formatPredictionLeanDoc(doc),
    ),
  };
}
