import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { AIJob } from '../models/AIJob.js';
import { Commentary } from '../models/Commentary.js';
import { InningsSummary } from '../models/InningsSummary.js';
import { Outbox } from '../models/Outbox.js';
import { AppError } from '../utils/AppError.js';
import { buildDeliveryCommentaryFacts, buildInningsFacts } from './aiFactsService.js';
import { shouldGenerateAICommentary } from './aiCommentaryPolicy.js';
import { classifyAIProviderError, createAIProviderFromConfig } from './aiProvider.js';
import {
  getAIUsageSnapshot,
  isDailyQuotaExhausted,
  recordAIFailure,
  recordAIRequest,
  recordAIRetry,
  recordAISuccess,
} from './aiUsageTracker.js';
import {
  buildAICommentaryOutboxEvent,
  buildAIInningsSummaryOutboxEvent,
} from './eventContracts.js';

const DEFAULT_LEASE_DURATION_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;
const DEFAULT_MAX_CONCURRENCY = 3;
const DEFAULT_MAX_ATTEMPTS = 4;

export async function enqueueCommentaryJob(
  {
    ball,
    match,
    matchUpdate,
    meta = null,
    commentaryMode = null,
    session = null,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
  },
  deps = {},
) {
  const effectiveMode =
    commentaryMode ?? deps.commentaryMode ?? process.env.AI_COMMENTARY_MODE ?? 'selective';
  const policy = shouldGenerateAICommentary({
    ball,
    match,
    matchUpdate,
    meta,
    mode: effectiveMode,
  });
  if (!policy.generate) {
    return null;
  }

  const AIJobModel = deps.AIJobModel ?? AIJob;
  const facts = buildDeliveryCommentaryFacts({ ball, match, matchUpdate });

  const jobDoc = {
    jobType: 'commentary',
    matchId: ball.matchId,
    cycleNumber: match.cycleNumber ?? 1,
    innings: ball.innings,
    seq: ball.seq,
    payload: facts,
    status: 'pending',
    attempts: 0,
    maxAttempts,
    nextAttemptAt: new Date(),
  };

  try {
    return session
      ? (await AIJobModel.create([jobDoc], { session }))[0]
      : await AIJobModel.create(jobDoc);
  } catch (err) {
    if (err?.code === 11000) {
      return null;
    }
    throw err;
  }
}

export async function enqueueInningsSummaryJob(
  { match, matchUpdate, session = null, maxAttempts = DEFAULT_MAX_ATTEMPTS },
  deps = {},
) {
  const AIJobModel = deps.AIJobModel ?? AIJob;
  const cycleNumber = match.cycleNumber ?? 1;
  const innings = match.currentInnings;

  const jobDoc = {
    jobType: 'innings_summary',
    matchId: match._id,
    cycleNumber,
    innings,
    seq: null,
    payload: {
      matchId: match._id.toString(),
      cycleNumber,
      innings,
      finalStatus: matchUpdate.status,
    },
    status: 'pending',
    attempts: 0,
    maxAttempts,
    nextAttemptAt: new Date(),
  };

  try {
    return session
      ? (await AIJobModel.create([jobDoc], { session }))[0]
      : await AIJobModel.create(jobDoc);
  } catch (err) {
    if (err?.code === 11000) {
      return null;
    }
    throw err;
  }
}

export function createAIJobWorker(options = {}) {
  const AIJobModel = options.AIJobModel ?? AIJob;
  const CommentaryModel = options.CommentaryModel ?? Commentary;
  const InningsSummaryModel = options.InningsSummaryModel ?? InningsSummary;
  const OutboxModel = options.OutboxModel ?? Outbox;
  const workerId =
    options.workerId ?? `ai-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_MAX_CONCURRENCY);
  const aiTimeoutMs = Math.max(0, Number(options.aiTimeoutMs ?? 0) || 0);
  const requestedLeaseMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const leaseDurationMs = aiTimeoutMs > 0 ? Math.max(requestedLeaseMs, aiTimeoutMs + 5_000) : requestedLeaseMs;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const unavailableBaseRetryDelayMs =
    options.unavailableBaseRetryDelayMs ?? Math.min(Math.max(baseRetryDelayMs * 4, 2_000), maxRetryDelayMs);
  const unavailableWorkerCooldownMs = options.unavailableWorkerCooldownMs ?? 2_000;
  const maxRequestsPerMinute = Math.max(0, Number(options.maxRequestsPerMinute ?? 0) || 0);
  const minRequestIntervalMs =
    options.minRequestIntervalMs !== undefined
      ? Math.max(0, Number(options.minRequestIntervalMs) || 0)
      : maxRequestsPerMinute > 0
        ? Math.ceil(60_000 / maxRequestsPerMinute)
        : 0;
  const aiProvider =
    options.aiProvider !== undefined ? options.aiProvider : createAIProviderFromConfig();

  let allowedJobTypes = null;
  if (options.jobTypes !== undefined && options.jobTypes !== null && options.jobTypes !== '') {
    const rawList = Array.isArray(options.jobTypes)
      ? options.jobTypes
      : String(options.jobTypes)
          .split(',')
          .map((item) => item.trim());
    const validTypes = new Set(['commentary', 'innings_summary']);
    if (rawList.length === 0 || rawList.some((t) => !validTypes.has(t))) {
      throw new Error('AIJobWorker jobTypes must contain only commentary or innings_summary');
    }
    allowedJobTypes = [...new Set(rawList)];
  }

  let filterMatchId = null;
  if (options.matchId !== undefined && options.matchId !== null && String(options.matchId).trim() !== '') {
    const rawMatchId = String(options.matchId).trim();
    if (!mongoose.isValidObjectId(rawMatchId)) {
      throw new Error('AIJobWorker matchId must be a valid ObjectId');
    }
    filterMatchId = new mongoose.Types.ObjectId(rawMatchId);
  }

  let filterCycleNumber = null;
  if (
    options.cycleNumber !== undefined &&
    options.cycleNumber !== null &&
    String(options.cycleNumber).trim() !== ''
  ) {
    const parsedCycle = Number(options.cycleNumber);
    if (!Number.isInteger(parsedCycle) || parsedCycle < 1) {
      throw new Error('AIJobWorker cycleNumber must be a positive integer');
    }
    filterCycleNumber = parsedCycle;
  }

  let maxJobsPerRun = null;
  if (
    options.maxJobsPerRun !== undefined &&
    options.maxJobsPerRun !== null &&
    String(options.maxJobsPerRun).trim() !== ''
  ) {
    const parsedMaxJobs = Number(options.maxJobsPerRun);
    if (!Number.isInteger(parsedMaxJobs) || parsedMaxJobs < 1) {
      throw new Error('AIJobWorker maxJobsPerRun must be a positive integer');
    }
    maxJobsPerRun = parsedMaxJobs;
  }

  const log =
    options.logger ??
    ((level, event, details = {}) => {
      const entry = JSON.stringify({
        component: 'AIJobWorker',
        workerId,
        event,
        ...details,
      });
      if (level === 'error') console.error(entry);
      else if (level === 'warn') console.warn(entry);
      else console.log(entry);
    });

  let running = false;
  let pollTimer = null;
  let activeDrainPromise = null;
  let drainQueued = false;
  let rateLimitUntilMs = 0;
  let unavailableCooldownUntilMs = 0;
  let nextAllowedRequestAtMs = 0;
  let claimedJobsCount = 0;

  function hasReachedMaxJobsLimit() {
    return maxJobsPerRun !== null && claimedJobsCount >= maxJobsPerRun;
  }

  function stopPollingOnLimit() {
    running = false;
    drainQueued = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    log('info', 'ai_worker_max_jobs_reached', {
      maxJobsPerRun,
      claimedJobsCount,
    });
  }

  function computeRetryDelayMs(attempts) {
    const exp = Math.max(0, Math.min(attempts - 1, 10));
    return Math.min(baseRetryDelayMs * 2 ** exp, maxRetryDelayMs);
  }

  function computeUnavailableRetryDelayMs(attempts, providerRetryDelayMs) {
    if (typeof providerRetryDelayMs === 'number' && providerRetryDelayMs > 0) {
      return Math.min(providerRetryDelayMs, maxRetryDelayMs);
    }
    const exp = Math.max(0, Math.min(attempts - 1, 10));
    const baseExpDelay = Math.min(unavailableBaseRetryDelayMs * 2 ** exp, maxRetryDelayMs);
    const maxJitter = Math.min(Math.floor(baseExpDelay * 0.25), 1_000);
    const jitter = maxJitter > 0 ? Math.floor(Math.random() * (maxJitter + 1)) : 0;
    return Math.min(baseExpDelay + jitter, maxRetryDelayMs);
  }

  function isWorkerInCooldown(now = Date.now()) {
    return now < rateLimitUntilMs || now < unavailableCooldownUntilMs || isDailyQuotaExhausted(now);
  }

  async function waitForPacingSlot() {
    if (minRequestIntervalMs <= 0) return true;
    const now = Date.now();
    const scheduledAt = Math.max(now, nextAllowedRequestAtMs);
    nextAllowedRequestAtMs = scheduledAt + minRequestIntervalMs;
    const waitMs = scheduledAt - now;
    if (waitMs <= 0) return true;

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
    return running;
  }

  async function claimNextPendingJob() {
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + leaseDurationMs);
    const baseFilter = {
      status: 'pending',
      nextAttemptAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
    };
    if (filterMatchId) {
      baseFilter.matchId = filterMatchId;
    }
    if (filterCycleNumber !== null) {
      baseFilter.cycleNumber = filterCycleNumber;
    }

    const update = {
      $set: {
        lockedBy: workerId,
        lockedUntil,
      },
    };

    const allowInningsSummary =
      !allowedJobTypes || allowedJobTypes.includes('innings_summary');
    const allowCommentary = !allowedJobTypes || allowedJobTypes.includes('commentary');

    // Priority 3: Claim completed-innings summary jobs before commentary jobs.
    if (allowInningsSummary) {
      const summaryJob = await AIJobModel.findOneAndUpdate(
        { ...baseFilter, jobType: 'innings_summary' },
        update,
        { sort: { createdAt: -1 }, returnDocument: 'after' },
      );
      if (summaryJob) {
        return summaryJob;
      }
    }

    // Priority 4: Claim commentary jobs in chronological order.
    if (allowCommentary) {
      return AIJobModel.findOneAndUpdate(
        { ...baseFilter, jobType: 'commentary' },
        update,
        {
          sort: { createdAt: 1, seq: 1 },
          returnDocument: 'after',
        },
      );
    }

    return null;
  }

  async function processCommentaryJob(job) {
    const existing = await CommentaryModel.findOne({
      matchId: job.matchId,
      seq: job.seq,
    }).lean();

    if (existing) {
      return { deduplicated: true };
    }

    recordAIRequest('commentary');
    const generated = await aiProvider.generateCommentary(job.payload);

    let commentaryDoc;
    try {
      commentaryDoc = await CommentaryModel.create({
        matchId: job.matchId,
        cycleNumber: job.cycleNumber,
        innings: job.innings,
        seq: job.seq,
        text: generated.text,
        status: 'ready',
      });
    } catch (err) {
      if (err?.code === 11000) {
        return { deduplicated: true };
      }
      throw err;
    }

    try {
      await OutboxModel.create(buildAICommentaryOutboxEvent({ commentary: commentaryDoc }));
    } catch (err) {
      if (err?.code !== 11000) {
        throw err;
      }
    }

    return { deduplicated: false, commentaryId: commentaryDoc._id.toString() };
  }

  async function processInningsSummaryJob(job) {
    const existing = await InningsSummaryModel.findOne({
      matchId: job.matchId,
      cycleNumber: job.cycleNumber,
      innings: job.innings,
    }).lean();

    if (existing) {
      return { deduplicated: true };
    }

    const facts = await buildInningsFacts(job.matchId, {
      cycleNumber: job.cycleNumber,
      innings: job.innings,
    });

    recordAIRequest('innings_summary');
    const generated = await aiProvider.generateInningsSummary(facts);

    let summaryDoc;
    try {
      summaryDoc = await InningsSummaryModel.create({
        matchId: job.matchId,
        cycleNumber: job.cycleNumber,
        innings: job.innings,
        overview: generated.overview,
        finalScore: facts.finalScore,
        wickets: facts.wickets,
        overs: facts.overs,
        battingContributions: generated.battingContributions ?? [],
        bowlingContributions: generated.bowlingContributions ?? [],
        highlights: generated.highlights,
        status: 'ready',
      });
    } catch (err) {
      if (err?.code === 11000) {
        return { deduplicated: true };
      }
      throw err;
    }

    try {
      await OutboxModel.create(buildAIInningsSummaryOutboxEvent({ summary: summaryDoc }));
    } catch (err) {
      if (err?.code !== 11000) {
        throw err;
      }
    }

    return { deduplicated: false, summaryId: summaryDoc._id.toString() };
  }

  async function executeClaimedJob(job) {
    const startedAt = Date.now();
    try {
      if (!aiProvider) {
        throw new Error('AI provider is not configured');
      }

      let outcome;
      if (job.jobType === 'commentary') {
        outcome = await processCommentaryJob(job);
      } else if (job.jobType === 'innings_summary') {
        outcome = await processInningsSummaryJob(job);
      } else {
        throw new Error(`Unsupported AI jobType '${job.jobType}'`);
      }

      await AIJobModel.findOneAndUpdate(
        { _id: job._id, status: 'pending', lockedBy: workerId },
        {
          $set: {
            status: 'completed',
            completedAt: new Date(),
            lockedBy: null,
            lockedUntil: null,
            lastError: null,
          },
        },
      );

      if (!outcome?.deduplicated && (job.jobType === 'commentary' || job.jobType === 'innings_summary')) {
        recordAISuccess(job.jobType);
      }

      log('info', 'ai_job_completed', {
        jobId: job._id.toString(),
        jobType: job.jobType,
        matchId: job.matchId.toString(),
        seq: job.seq,
        latencyMs: Date.now() - startedAt,
        deduplicated: Boolean(outcome?.deduplicated),
      });
    } catch (err) {
      const nextAttempts = (job.attempts || 0) + 1;
      const maxAttempts = job.maxAttempts || DEFAULT_MAX_ATTEMPTS;
      const isTerminal = nextAttempts >= maxAttempts;
      const classified = classifyAIProviderError(err);
      const errorMsg = classified.sanitizedMessage;
      const feature = job.jobType === 'innings_summary' ? 'innings_summary' : 'commentary';
      const effective429DelayMs = classified.isDailyQuota
        ? classified.dailyRetryDelayMs ?? classified.retryDelayMs
        : classified.retryDelayMs;

      recordAIFailure(feature, {
        isRateLimited: classified.isRateLimited,
        isDailyQuota: classified.isDailyQuota,
        retryDelayMs: effective429DelayMs ?? 0,
        message: errorMsg,
      });

      const delayMs = classified.isRateLimited
        ? effective429DelayMs
        : classified.isUnavailable || classified.isGatewayTimeout
          ? computeUnavailableRetryDelayMs(nextAttempts, classified.retryDelayMs)
          : computeRetryDelayMs(nextAttempts);

      if (classified.isRateLimited && effective429DelayMs) {
        const cooldownUntil = Date.now() + effective429DelayMs;
        if (cooldownUntil > rateLimitUntilMs) {
          rateLimitUntilMs = cooldownUntil;
          nextAllowedRequestAtMs = Math.max(nextAllowedRequestAtMs, cooldownUntil);
          log('warn', 'ai_worker_rate_limit_cooldown', {
            status: classified.status,
            code: classified.code,
            isDailyQuota: Boolean(classified.isDailyQuota),
            retryDelayMs: effective429DelayMs,
          });
        }
      } else if (classified.isUnavailable) {
        const workerCooldown = Math.min(delayMs, unavailableWorkerCooldownMs);
        if (workerCooldown > 0) {
          const cooldownUntil = Date.now() + workerCooldown;
          if (cooldownUntil > unavailableCooldownUntilMs) {
            unavailableCooldownUntilMs = cooldownUntil;
            nextAllowedRequestAtMs = Math.max(nextAllowedRequestAtMs, cooldownUntil);
            log('warn', 'ai_worker_unavailable_cooldown', {
              status: classified.status,
              code: classified.code,
              retryDelayMs: workerCooldown,
            });
          }
        }
      }

      if (isTerminal) {
        await AIJobModel.findOneAndUpdate(
          { _id: job._id, status: 'pending' },
          {
            $set: {
              status: 'failed',
              attempts: nextAttempts,
              lastError: errorMsg,
              lockedBy: null,
              lockedUntil: null,
            },
          },
        ).catch(() => {});

        log('error', 'ai_job_failed_terminal', {
          jobId: job._id.toString(),
          jobType: job.jobType,
          matchId: job.matchId.toString(),
          seq: job.seq,
          attempt: nextAttempts,
          attempts: nextAttempts,
          latencyMs: Date.now() - startedAt,
          status: classified.status,
          code: classified.code,
          error: errorMsg,
        });
      } else {
        recordAIRetry(feature);
        await AIJobModel.findOneAndUpdate(
          { _id: job._id, status: 'pending' },
          {
            $set: {
              attempts: nextAttempts,
              lastError: errorMsg,
              lockedBy: null,
              lockedUntil: null,
              nextAttemptAt: new Date(Date.now() + delayMs),
            },
          },
        ).catch(() => {});

        log('warn', 'ai_job_retry_scheduled', {
          jobId: job._id.toString(),
          jobType: job.jobType,
          matchId: job.matchId.toString(),
          seq: job.seq,
          attempt: nextAttempts,
          attempts: nextAttempts,
          delayMs,
          retryDelayMs: delayMs,
          status: classified.status,
          code: classified.code,
          error: errorMsg,
        });
      }
    }
  }

  async function processBatch() {
    if (!aiProvider) return 0;
    if (isWorkerInCooldown() || hasReachedMaxJobsLimit()) {
      return 0;
    }

    let processed = 0;
    const inFlight = new Set();

    while (running) {
      while (inFlight.size < concurrency && running) {
        if (isWorkerInCooldown() || hasReachedMaxJobsLimit()) {
          break;
        }
        const canProceed = await waitForPacingSlot();
        if (!canProceed || !running || isWorkerInCooldown() || hasReachedMaxJobsLimit()) {
          break;
        }

        let claimed = null;
        try {
          claimed = await claimNextPendingJob();
        } catch (err) {
          log('error', 'ai_job_claim_failed', { error: err?.message || String(err) });
          break;
        }

        if (!claimed) break;

        claimedJobsCount += 1;
        processed += 1;
        const p = executeClaimedJob(claimed).finally(() => {
          inFlight.delete(p);
        });
        inFlight.add(p);
      }

      if (inFlight.size === 0) break;
      await Promise.race(inFlight);
    }

    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }

    if (hasReachedMaxJobsLimit() && running) {
      stopPollingOnLimit();
    }

    return processed;
  }

  function scheduleDrain() {
    if (!running || !aiProvider || hasReachedMaxJobsLimit()) return Promise.resolve(0);

    if (activeDrainPromise) {
      drainQueued = true;
      return activeDrainPromise;
    }

    activeDrainPromise = (async () => {
      let total = 0;
      try {
        do {
          drainQueued = false;
          total += await processBatch();
        } while (drainQueued && running && !hasReachedMaxJobsLimit());
      } finally {
        activeDrainPromise = null;
      }
      return total;
    })();

    return activeDrainPromise;
  }

  async function start() {
    if (running || !aiProvider || hasReachedMaxJobsLimit()) return;
    running = true;

    pollTimer = setInterval(() => {
      void scheduleDrain();
    }, pollIntervalMs);
    pollTimer.unref?.();

    await scheduleDrain();
  }

  async function stop() {
    running = false;
    drainQueued = false;

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    if (activeDrainPromise) {
      await activeDrainPromise;
    }
  }

  return {
    workerId,
    start,
    stop,
    triggerDrain: scheduleDrain,
    processOnce: async () => {
      const wasRunning = running;
      running = true;
      try {
        return await processBatch();
      } finally {
        running = wasRunning;
      }
    },
    getStatus: () => ({
      workerId,
      running,
      hasProvider: Boolean(aiProvider),
      concurrency,
      maxJobsPerRun,
      claimedJobsCount,
      limitReached: hasReachedMaxJobsLimit(),
      filters: {
        jobTypes: allowedJobTypes,
        matchId: filterMatchId ? filterMatchId.toString() : null,
        cycleNumber: filterCycleNumber,
      },
      usage: getAIUsageSnapshot(),
    }),
  };
}

function formatCommentaryLeanDoc(doc) {
  if (!doc) return doc;
  const { _id, __v, ...rest } = doc;
  return {
    ...rest,
    id: _id?.toString(),
    matchId: rest.matchId?.toString(),
  };
}

function formatInningsSummaryLeanDoc(doc) {
  if (!doc) return doc;
  const { _id, __v, ...rest } = doc;
  return {
    ...rest,
    id: _id?.toString(),
    matchId: rest.matchId?.toString(),
  };
}

export async function getMatchCommentary(
  matchId,
  { cycleNumber, innings, page = 1, limit = 20 } = {},
) {
  if (!mongoose.isValidObjectId(matchId)) {
    throw AppError.badRequest('Invalid match id');
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(Math.max(1, Number(limit) || 20), 100);
  const query = { matchId };

  if (cycleNumber !== undefined) query.cycleNumber = Number(cycleNumber);
  if (innings !== undefined) query.innings = Number(innings);

  const [items, total] = await Promise.all([
    Commentary.find(query)
      .sort({ seq: 1 })
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    Commentary.countDocuments(query),
  ]);

  return {
    commentary: items.map(formatCommentaryLeanDoc),
    pagination: {
      page: pageNum,
      limit: pageSize,
      total,
      hasMore: pageNum * pageSize < total,
    },
  };
}

export async function getMatchInningsSummary(matchId, { cycleNumber, innings } = {}) {
  if (!mongoose.isValidObjectId(matchId)) {
    throw AppError.badRequest('Invalid match id');
  }

  const query = { matchId };
  if (cycleNumber !== undefined) query.cycleNumber = Number(cycleNumber);
  if (innings !== undefined) query.innings = Number(innings);

  const summary = await InningsSummary.findOne(query)
    .sort({
      cycleNumber: -1,
      innings: -1,
    })
    .lean();

  if (!summary) {
    return {
      status: 'pending',
      summary: null,
    };
  }

  return {
    status: 'ready',
    summary: formatInningsSummaryLeanDoc(summary),
  };
}
