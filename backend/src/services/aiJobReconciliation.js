import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { AIJob } from '../models/AIJob.js';
import { Ball } from '../models/Ball.js';
import { Match } from '../models/Match.js';
import {
  acquireDistributedLock,
  releaseDistributedLock,
  startLockRenewal,
} from '../utils/distributedJobLock.js';
import { shouldGenerateAICommentary } from './aiCommentaryPolicy.js';
import { enqueueCommentaryJob, enqueueInningsSummaryJob } from './aiJobWorker.js';

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BASE_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;
const DEFAULT_MAX_STARTUP_RETRIES = 5;

function buildFallbackMatchUpdateFromMatch(match, ball) {
  const isCurrentInnings =
    (match.cycleNumber ?? 1) === (ball.cycleNumber ?? 1) &&
    match.currentInnings === ball.innings;

  if (isCurrentInnings) {
    return {
      totalRuns: match.totalRuns ?? 0,
      wickets: match.wickets ?? 0,
      currentOver: match.currentOver ?? 0,
      ballInOver: match.ballInOver ?? 0,
      status: match.status ?? 'live',
      target: match.target ?? null,
      result: match.result ?? null,
    };
  }

  return {
    totalRuns: 0,
    wickets: 0,
    currentOver: ball.over ?? 0,
    ballInOver: ball.ballNumber ?? 0,
    status: 'completed',
    target: match.target ?? null,
    result: match.result ?? null,
  };
}

/**
 * Idempotently reconciles persisted Ball records and completed innings that lack
 * their corresponding durable AIJob records.
 * Processes records in bounded batches to avoid loading full match history into memory.
 */
export async function reconcileMissingAIJobs(options = {}, deps = {}) {
  const BallModel = deps.BallModel ?? Ball;
  const MatchModel = deps.MatchModel ?? Match;
  const AIJobModel = deps.AIJobModel ?? AIJob;
  const batchSize = Math.min(Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE), 500);
  const matchIdFilter = options.matchId
    ? new mongoose.Types.ObjectId(String(options.matchId))
    : null;
  const log = options.logger ?? null;
  const isLockLost = typeof options.isLockLost === 'function' ? options.isLockLost : () => false;
  const commentaryMode =
    options.commentaryMode ?? process.env.AI_COMMENTARY_MODE ?? 'selective';

  const stats = {
    commentaryMissingDetected: 0,
    commentaryJobsCreated: 0,
    commentaryDuplicatesSkipped: 0,
    summaryMissingDetected: 0,
    summaryJobsCreated: 0,
    summaryDuplicatesSkipped: 0,
    batchesProcessed: 0,
  };

  // 1. Bounded-batch Commentary reconciliation: scan persisted Balls by _id cursor.
  let lastBallId = null;
  const matchCache = new Map();

  while (true) {
    if (isLockLost()) {
      log?.('warn', 'reconciliation_aborted_lock_lost', { phase: 'commentary' });
      return { ...stats, abortedLockLost: true };
    }

    const ballQuery = {};
    if (matchIdFilter) ballQuery.matchId = matchIdFilter;
    if (lastBallId) ballQuery._id = { $gt: lastBallId };

    const ballBatch = await BallModel.find(ballQuery)
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();

    if (ballBatch.length === 0) {
      break;
    }

    stats.batchesProcessed += 1;
    lastBallId = ballBatch[ballBatch.length - 1]._id;

    const batchMatchIds = [...new Set(ballBatch.map((b) => b.matchId.toString()))];
    const batchSeqs = [...new Set(ballBatch.map((b) => b.seq))];

    const existingJobs = await AIJobModel.find({
      jobType: 'commentary',
      matchId: { $in: batchMatchIds },
      seq: { $in: batchSeqs },
    })
      .select('matchId seq')
      .lean();

    const existingJobKeys = new Set(
      existingJobs.map((j) => `${j.matchId.toString()}:${j.seq}`),
    );

    const missingBalls = ballBatch.filter((b) => {
      if (existingJobKeys.has(`${b.matchId.toString()}:${b.seq}`)) {
        return false;
      }
      const policy = shouldGenerateAICommentary({
        ball: b,
        mode: commentaryMode,
      });
      return policy.generate;
    });

    if (missingBalls.length > 0) {
      stats.commentaryMissingDetected += missingBalls.length;
      log?.('info', 'reconciliation_missing_detected', {
        jobType: 'commentary',
        count: missingBalls.length,
      });

      const uncachedMatchIds = batchMatchIds.filter((id) => !matchCache.has(id));
      if (uncachedMatchIds.length > 0) {
        const matches = await MatchModel.find({ _id: { $in: uncachedMatchIds } }).lean();
        for (const m of matches) {
          matchCache.set(m._id.toString(), m);
        }
      }

      for (const ball of missingBalls) {
        if (isLockLost()) {
          log?.('warn', 'reconciliation_aborted_lock_lost', { phase: 'commentary_enqueue' });
          return { ...stats, abortedLockLost: true };
        }
        const match = matchCache.get(ball.matchId.toString());
        if (!match) continue;

        const matchUpdate = buildFallbackMatchUpdateFromMatch(match, ball);
        const created = await enqueueCommentaryJob(
          {
            ball,
            match: { ...match, cycleNumber: ball.cycleNumber ?? match.cycleNumber ?? 1 },
            matchUpdate,
            commentaryMode,
          },
          { AIJobModel },
        );

        if (created) {
          stats.commentaryJobsCreated += 1;
          log?.('info', 'reconciliation_job_created', {
            jobType: 'commentary',
            matchId: ball.matchId.toString(),
            seq: ball.seq,
          });
        } else {
          stats.commentaryDuplicatesSkipped += 1;
          log?.('info', 'reconciliation_duplicate_skipped', {
            jobType: 'commentary',
            matchId: ball.matchId.toString(),
            seq: ball.seq,
          });
        }
      }
    }

    if (ballBatch.length < batchSize) {
      break;
    }
  }

  // 2. Bounded-batch Innings Summary reconciliation: scan Match documents by _id cursor.
  let lastMatchId = null;

  while (true) {
    if (isLockLost()) {
      log?.('warn', 'reconciliation_aborted_lock_lost', { phase: 'innings_summary' });
      return { ...stats, abortedLockLost: true };
    }

    const matchQuery = {
      $or: [
        { status: { $in: ['innings_break', 'completed'] } },
        { firstInnings: { $ne: null } },
      ],
    };
    if (matchIdFilter) matchQuery._id = matchIdFilter;
    if (lastMatchId) {
      matchQuery._id = matchIdFilter
        ? { $eq: matchIdFilter, $gt: lastMatchId }
        : { $gt: lastMatchId };
    }

    const matchBatch = await MatchModel.find(matchQuery)
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();

    if (matchBatch.length === 0) {
      break;
    }

    lastMatchId = matchBatch[matchBatch.length - 1]._id;

    const candidates = [];
    for (const match of matchBatch) {
      const cycleNumber = match.cycleNumber ?? 1;
      if (match.firstInnings) {
        candidates.push({
          match,
          cycleNumber,
          innings: 1,
          finalStatus: 'innings_break',
        });
      }
      if (match.status === 'innings_break') {
        if (!(match.firstInnings && match.currentInnings === 1)) {
          candidates.push({
            match,
            cycleNumber,
            innings: match.currentInnings,
            finalStatus: 'innings_break',
          });
        }
      } else if (match.status === 'completed') {
        candidates.push({
          match,
          cycleNumber,
          innings: match.currentInnings,
          finalStatus: 'completed',
        });
      }
    }

    if (candidates.length > 0) {
      const candidateMatchIds = [...new Set(candidates.map((c) => c.match._id.toString()))];
      const existingSummaries = await AIJobModel.find({
        jobType: 'innings_summary',
        matchId: { $in: candidateMatchIds },
      })
        .select('matchId cycleNumber innings')
        .lean();

      const existingSummaryKeys = new Set(
        existingSummaries.map(
          (j) => `${j.matchId.toString()}:${j.cycleNumber}:${j.innings}`,
        ),
      );

      for (const item of candidates) {
        if (isLockLost()) {
          log?.('warn', 'reconciliation_aborted_lock_lost', { phase: 'summary_enqueue' });
          return { ...stats, abortedLockLost: true };
        }
        const key = `${item.match._id.toString()}:${item.cycleNumber}:${item.innings}`;
        if (existingSummaryKeys.has(key)) continue;

        // Verify at least 1 persisted Ball exists for this innings before creating a summary job.
        const hasBalls = await BallModel.exists({
          matchId: item.match._id,
          cycleNumber: item.cycleNumber,
          innings: item.innings,
        });
        if (!hasBalls) continue;

        stats.summaryMissingDetected += 1;
        log?.('info', 'reconciliation_missing_detected', {
          jobType: 'innings_summary',
          matchId: item.match._id.toString(),
          cycleNumber: item.cycleNumber,
          innings: item.innings,
        });

        const created = await enqueueInningsSummaryJob(
          {
            match: {
              ...item.match,
              cycleNumber: item.cycleNumber,
              currentInnings: item.innings,
            },
            matchUpdate: { status: item.finalStatus },
          },
          { AIJobModel },
        );

        if (created) {
          stats.summaryJobsCreated += 1;
          log?.('info', 'reconciliation_job_created', {
            jobType: 'innings_summary',
            matchId: item.match._id.toString(),
            cycleNumber: item.cycleNumber,
            innings: item.innings,
          });
        } else {
          stats.summaryDuplicatesSkipped += 1;
          log?.('info', 'reconciliation_duplicate_skipped', {
            jobType: 'innings_summary',
            matchId: item.match._id.toString(),
            cycleNumber: item.cycleNumber,
            innings: item.innings,
          });
        }
      }
    }

    if (matchBatch.length < batchSize) {
      break;
    }
  }

  return stats;
}

export function createAIJobReconciliationRunner(options = {}) {
  const instanceId = options.instanceId ?? 'instance-1';
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const maxStartupRetries = options.maxStartupRetries ?? DEFAULT_MAX_STARTUP_RETRIES;
  const matchId = options.matchId ?? undefined;
  const commentaryMode = options.commentaryMode ?? undefined;
  const lockTtlMs = options.lockTtlMs ?? Math.max(intervalMs, 30_000);
  const lockKey = options.lockKey ?? `lock:ai_job_reconciliation:${matchId || 'all'}`;
  const getRedisClient = options.getRedisClient;
  const reconcileFn = options.reconcileFn ?? reconcileMissingAIJobs;
  const deps = options.deps ?? {};

  const log =
    options.logger ??
    ((level, event, details = {}) => {
      const entry = JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        component: 'AIJobReconciliation',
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
      log('warn', 'reconciliation_retry_cap_reached', {
        consecutiveFailures,
        nextPeriodicIntervalMs: intervalMs,
      });
      return;
    }

    const delayMs = computeRetryDelayMs(consecutiveFailures);
    log('warn', 'reconciliation_retry_scheduled', {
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
      log('warn', 'reconciliation_skipped', { trigger, reason: 'already_running' });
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
          log('info', 'reconciliation_skipped', { trigger, reason: 'lock_held', lockKey });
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
            log('warn', 'reconciliation_lock_lost', { trigger, lockKey });
          },
        });
        log('info', 'reconciliation_started', { trigger, lockMode: lock.mode });

        const stats = await reconcileFn(
          {
            batchSize,
            matchId,
            ...(commentaryMode !== undefined ? { commentaryMode } : {}),
            logger: log,
            isLockLost: () => lockLost,
          },
          deps,
        );
        consecutiveFailures = 0;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        log('info', 'reconciliation_completed', { trigger, lockLost, ...stats });
        return { ok: true, stats, ...(lockLost ? { lockLost: true } : {}) };
      } catch (err) {
        consecutiveFailures += 1;
        log('error', 'reconciliation_failed', {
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

    const initial = await runOnce('startup');
    if (running && intervalMs > 0) {
      scheduleNextPeriodic();
    }

    return initial;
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
    log('info', 'reconciliation_stopped', {});
  }

  return {
    start,
    stop,
    runOnce,
    getStatus: () => ({
      running,
      consecutiveFailures,
      skippedCount,
      inFlight: Boolean(inFlightPromise),
    }),
  };
}
