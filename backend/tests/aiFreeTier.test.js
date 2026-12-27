import net from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { getAIConfig } from '../src/config/env.js';
import { startServer } from '../src/index.js';
import { AIJob } from '../src/models/AIJob.js';
import { Ball } from '../src/models/Ball.js';
import { Commentary } from '../src/models/Commentary.js';
import { InningsSummary } from '../src/models/InningsSummary.js';
import { Match } from '../src/models/Match.js';
import { Outbox } from '../src/models/Outbox.js';
import { isOverCompletedDelivery, shouldGenerateAICommentary } from '../src/services/aiCommentaryPolicy.js';
import { createAIJobReconciliationRunner, reconcileMissingAIJobs } from '../src/services/aiJobReconciliation.js';
import { createSettlementRecoveryRunner } from '../src/services/predictionService.js';
import { createAIJobWorker, enqueueCommentaryJob, enqueueInningsSummaryJob } from '../src/services/aiJobWorker.js';
import { classifyAIProviderError } from '../src/services/aiProvider.js';
import {
  getAIUsageSnapshot,
  isDailyQuotaExhausted,
  resetAIUsageTracker,
} from '../src/services/aiUsageTracker.js';
import { askMatchQuestion, clearAskMatchCache } from '../src/services/askMatchService.js';
import { createModerationService } from '../src/services/moderationService.js';

const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/krikbuzz_live_freetier_test';

describe('Gemini Free Tier Optimizations', () => {
  beforeAll(async () => {
    await connectDB(TEST_MONGO_URI);
    await Promise.all([
      Match.syncIndexes(),
      Ball.syncIndexes(),
      AIJob.syncIndexes(),
      Commentary.syncIndexes(),
      InningsSummary.syncIndexes(),
      Outbox.syncIndexes(),
    ]);
  });

  beforeEach(async () => {
    resetAIUsageTracker();
    clearAskMatchCache();
    await Promise.all([
      Match.deleteMany({}),
      Ball.deleteMany({}),
      AIJob.deleteMany({}),
      Commentary.deleteMany({}),
      InningsSummary.deleteMany({}),
      Outbox.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      Match.deleteMany({}),
      Ball.deleteMany({}),
      AIJob.deleteMany({}),
      Commentary.deleteMany({}),
      InningsSummary.deleteMany({}),
      Outbox.deleteMany({}),
    ]);
    await disconnectDB();
  });

  async function seedMatchAndBalls() {
    const match = await Match.create({
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      totalRuns: 10,
      wickets: 0,
      legalBalls: 2,
      currentOver: 0,
      ballInOver: 2,
      striker: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      lastSeq: 2,
      cycleNumber: 1,
    });

    const b1 = await Ball.create({
      matchId: match._id,
      cycleNumber: 1,
      innings: 1,
      seq: 1,
      over: 0,
      ballNumber: 1,
      batter: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      bowler: 'Mitchell Starc',
      batterRuns: 4,
      extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
      totalRuns: 4,
      isLegal: true,
      deliveryType: 'normal',
      wicket: { isWicket: false },
    });

    const b2 = await Ball.create({
      matchId: match._id,
      cycleNumber: 1,
      innings: 1,
      seq: 2,
      over: 0,
      ballNumber: 2,
      batter: 'Rohit Sharma',
      nonStriker: 'Shubman Gill',
      bowler: 'Mitchell Starc',
      batterRuns: 6,
      extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
      totalRuns: 6,
      isLegal: true,
      deliveryType: 'normal',
      wicket: { isWicket: false },
    });

    return { match, b1, b2 };
  }

  it('prevents duplicate commentary & summary Gemini calls when records already exist', async () => {
    const { match, b1 } = await seedMatchAndBalls();

    await Commentary.create({
      matchId: match._id,
      cycleNumber: 1,
      innings: 1,
      seq: 1,
      text: 'Existing commentary',
      status: 'ready',
    });

    await InningsSummary.create({
      matchId: match._id,
      cycleNumber: 1,
      innings: 1,
      overview: 'Existing overview',
      finalScore: 10,
      wickets: 0,
      overs: '0.2',
      highlights: ['H1', 'H2', 'H3'],
      status: 'ready',
    });

    await enqueueCommentaryJob({
      ball: b1,
      match,
      matchUpdate: {
        totalRuns: 4,
        wickets: 0,
        currentOver: 0,
        ballInOver: 1,
        status: 'live',
      },
    });
    await enqueueInningsSummaryJob({
      match,
      matchUpdate: { status: 'innings_break' },
    });

    const aiProvider = {
      generateCommentary: vi.fn(),
      generateInningsSummary: vi.fn(),
    };

    const worker = createAIJobWorker({
      aiProvider,
      concurrency: 1,
      logger: () => {},
    });

    await worker.processOnce();

    expect(aiProvider.generateCommentary).not.toHaveBeenCalled();
    expect(aiProvider.generateInningsSummary).not.toHaveBeenCalled();

    const usage = getAIUsageSnapshot();
    expect(usage.totalRequests).toBe(0);
  });

  it('prioritizes innings_summary jobs ahead of commentary jobs and tracks per-feature usage', async () => {
    const { match, b1, b2 } = await seedMatchAndBalls();

    await enqueueCommentaryJob({
      ball: b1,
      match,
      matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
    });
    await enqueueCommentaryJob({
      ball: b2,
      match,
      matchUpdate: { totalRuns: 10, wickets: 0, currentOver: 0, ballInOver: 2, status: 'live' },
    });
    await enqueueInningsSummaryJob({
      match,
      matchUpdate: { status: 'innings_break' },
    });

    const callOrder = [];
    const aiProvider = {
      generateCommentary: vi.fn(async (facts) => {
        callOrder.push(`commentary:${facts.seq}`);
        return { text: `Ball ${facts.seq} commentary.` };
      }),
      generateInningsSummary: vi.fn(async () => {
        callOrder.push('innings_summary');
        return {
          overview: 'Solid start.',
          battingContributions: [],
          bowlingContributions: [],
          highlights: ['H1', 'H2', 'H3'],
        };
      }),
    };

    const worker = createAIJobWorker({
      aiProvider,
      concurrency: 1,
      logger: () => {},
    });

    await worker.processOnce();

    expect(callOrder).toEqual(['innings_summary', 'commentary:1', 'commentary:2']);

    const usage = getAIUsageSnapshot();
    expect(usage.totalRequests).toBe(3);
    expect(usage.successfulRequests).toBe(3);
    expect(usage.byFeature.innings_summary.successes).toBe(1);
    expect(usage.byFeature.commentary.successes).toBe(2);
  });

  it('detects daily quota exhaustion, pauses worker retries, and routes Ask Match to deterministic fallback', async () => {
    const { match, b1 } = await seedMatchAndBalls();

    const dailyErr = Object.assign(
      new Error(
        JSON.stringify({
          error: {
            code: 429,
            message:
              'GenerateRequestsPerDayPerProjectPerModel-FreeTier quota exceeded. Retry in 7200s.',
            details: [{ retryDelay: '7200s' }],
          },
        }),
      ),
      { status: 429 },
    );

    const classified = classifyAIProviderError(dailyErr);
    expect(classified.isRateLimited).toBe(true);
    expect(classified.isDailyQuota).toBe(true);
    expect(classified.dailyRetryDelayMs).toBeGreaterThan(300_000);

    await enqueueCommentaryJob({
      ball: b1,
      match,
      matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
    });

    const aiProvider = {
      generateCommentary: vi.fn().mockRejectedValue(dailyErr),
      answerMatchQuestion: vi.fn(),
    };

    const worker = createAIJobWorker({
      aiProvider,
      concurrency: 1,
      logger: () => {},
    });

    await worker.processOnce();

    expect(isDailyQuotaExhausted()).toBe(true);
    const usage = getAIUsageSnapshot();
    expect(usage.rateLimited429).toBe(1);
    expect(usage.dailyQuotaExhausted).toBe(true);

    // Subsequent worker drain does NOT make another doomed Gemini call while daily quota is exhausted
    await worker.processOnce();
    expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);

    // Ask Match immediately uses deterministic fallback without calling Gemini
    const askRes = await askMatchQuestion(
      match._id.toString(),
      { id: new mongoose.Types.ObjectId().toString() },
      { question: 'What is the current score?' },
      { rateLimiter: null, aiProvider, useCache: false },
    );
    expect(askRes.source).toBe('deterministic_fallback');
    expect(askRes.answer).toContain('10/0');
    expect(aiProvider.answerMatchQuestion).not.toHaveBeenCalled();

    // Moderation still fails closed (503) when provider fails
    const modService = createModerationService({
      provider: {
        name: 'gemini',
        async moderate() {
          throw dailyErr;
        },
      },
      logger: () => {},
    });
    await expect(modService.evaluateMessage('Nice shot!')).rejects.toMatchObject({
      statusCode: 503,
      code: 'MODERATION_UNAVAILABLE',
    });
    expect(getAIUsageSnapshot().byFeature.moderation.rateLimited429).toBe(1);
  });

  it('caches Ask Match answers for identical match state and invalidates on score change', async () => {
    const { match } = await seedMatchAndBalls();
    const user = { id: new mongoose.Types.ObjectId().toString() };

    const aiProvider = {
      answerMatchQuestion: vi.fn(async (facts) => ({
        answer: `AI insight at ${facts.currentScore}/${facts.wickets}`,
      })),
    };

    const r1 = await askMatchQuestion(
      match._id.toString(),
      user,
      { question: 'How is the momentum?' },
      { rateLimiter: null, aiProvider, useCache: true },
    );
    const r2 = await askMatchQuestion(
      match._id.toString(),
      user,
      { question: 'How is the momentum?' },
      { rateLimiter: null, aiProvider, useCache: true },
    );

    expect(r1.source).toBe('ai_provider');
    expect(r2.source).toBe('cache');
    expect(aiProvider.answerMatchQuestion).toHaveBeenCalledTimes(1);
    expect(getAIUsageSnapshot().cacheHits).toBe(1);

    // Advance match score -> cache key changes -> triggers fresh AI call
    await Match.updateOne(
      { _id: match._id },
      { $set: { totalRuns: 14, legalBalls: 3, ballInOver: 3 } },
    );

    const r3 = await askMatchQuestion(
      match._id.toString(),
      user,
      { question: 'How is the momentum?' },
      { rateLimiter: null, aiProvider, useCache: true },
    );
    expect(r3.source).toBe('ai_provider');
    expect(r3.answer).toContain('14/0');
    expect(aiProvider.answerMatchQuestion).toHaveBeenCalledTimes(2);
  });

  describe('AI_WORKER_ENABLED startup control', () => {
    function createMockRedisServer() {
      const server = net.createServer((socket) => {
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
            else if (cmd === 'QUIT') {
              socket.write('+OK\r\n');
              socket.end();
            } else {
              socket.write('+OK\r\n');
            }
          }
        });
      });
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve({ server, port: server.address().port });
        });
      });
    }

    it('parses AI_WORKER_ENABLED properly and defaults to true when omitted', () => {
      expect(getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key' }).workerEnabled).toBe(true);
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: '' }).workerEnabled,
      ).toBe(true);
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: 'true' }).workerEnabled,
      ).toBe(true);
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: '1' }).workerEnabled,
      ).toBe(true);
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: 'false' }).workerEnabled,
      ).toBe(false);
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: '0' }).workerEnabled,
      ).toBe(false);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_ENABLED: 'maybe' }),
      ).toThrow(/AI_WORKER_ENABLED must be true or false/i);
    });

    it('does not start aiJobWorker when AI_WORKER_ENABLED=false, keeps pending jobs untouched, and preserves interactive AI & simulator behavior', async () => {
      const { match, b1 } = await seedMatchAndBalls();
      await enqueueCommentaryJob({
        ball: b1,
        match,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });

      const { server: redisServer, port: redisPort } = await createMockRedisServer();
      const prevEnv = {
        PORT: process.env.PORT,
        MONGO_URI: process.env.MONGO_URI,
        REDIS_URL: process.env.REDIS_URL,
        SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED,
        SIMULATOR_MATCH_ID: process.env.SIMULATOR_MATCH_ID,
        AI_PROVIDER: process.env.AI_PROVIDER,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        AI_WORKER_ENABLED: process.env.AI_WORKER_ENABLED,
      };

      const mockProvider = {
        generateCommentary: vi.fn(),
        answerMatchQuestion: vi.fn(async () => ({ answer: 'Interactive AI still works!' })),
      };

      let srv;
      try {
        process.env.PORT = '4097';
        process.env.MONGO_URI = TEST_MONGO_URI;
        process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
        process.env.SIMULATOR_ENABLED = 'false';
        process.env.AI_PROVIDER = 'gemini';
        process.env.GEMINI_API_KEY = 'gem-test-key';
        process.env.AI_WORKER_ENABLED = 'false';

        srv = await startServer({
          attachSignalHandlers: false,
          startOutboxPublisher: false,
          settlementRecoveryOptions: { intervalMs: 0, logger: () => {} },
          aiReconciliationOptions: { intervalMs: 0, logger: () => {} },
          aiWorkerOptions: { aiProvider: mockProvider, pollIntervalMs: 50 },
        });

        expect(srv.aiJobWorker).toBeNull();
        expect(srv.simulatorService).toBeNull();

        await new Promise((r) => setTimeout(r, 120));
        expect(mockProvider.generateCommentary).not.toHaveBeenCalled();

        const pendingJob = await AIJob.findOne({ matchId: match._id, jobType: 'commentary', seq: 1 }).lean();
        expect(pendingJob.status).toBe('pending');
        expect(pendingJob.attempts).toBe(0);

        // Interactive Ask Match & Moderation remain enabled
        const askRes = await askMatchQuestion(
          match._id.toString(),
          { id: new mongoose.Types.ObjectId().toString() },
          { question: 'How is the pitch?' },
          { rateLimiter: null, aiProvider: mockProvider, useCache: false },
        );
        expect(askRes.source).toBe('ai_provider');
        expect(askRes.answer).toBe('Interactive AI still works!');

        const modService = createModerationService({
          provider: {
            name: 'gemini',
            async moderate() {
              return { allowed: true };
            },
          },
          logger: () => {},
        });
        await expect(modService.evaluateMessage('Great boundary!')).resolves.toEqual({
          allowed: true,
          source: 'gemini',
        });
      } finally {
        if (srv) await srv.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        await connectDB(TEST_MONGO_URI);
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        await new Promise((r) => redisServer.close(r));
      }
    });

    it('starts aiJobWorker when AI_WORKER_ENABLED=true or omitted, and preserves simulator startup when AI_WORKER_ENABLED=false', async () => {
      const { server: redisServer, port: redisPort } = await createMockRedisServer();
      const prevEnv = {
        PORT: process.env.PORT,
        MONGO_URI: process.env.MONGO_URI,
        REDIS_URL: process.env.REDIS_URL,
        SIMULATOR_ENABLED: process.env.SIMULATOR_ENABLED,
        SIMULATOR_MATCH_ID: process.env.SIMULATOR_MATCH_ID,
        AI_PROVIDER: process.env.AI_PROVIDER,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        AI_WORKER_ENABLED: process.env.AI_WORKER_ENABLED,
      };

      const mockProvider = {
        generateCommentary: vi.fn(async () => ({ text: 'Test commentary' })),
      };

      let srvEnabled;
      let srvDefault;
      let srvSimOnly;
      try {
        process.env.PORT = '4097';
        process.env.MONGO_URI = TEST_MONGO_URI;
        process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
        process.env.SIMULATOR_ENABLED = 'false';
        process.env.AI_PROVIDER = 'gemini';
        process.env.GEMINI_API_KEY = 'gem-test-key';
        process.env.AI_WORKER_ENABLED = 'true';

        srvEnabled = await startServer({
          attachSignalHandlers: false,
          startOutboxPublisher: false,
          settlementRecoveryOptions: { intervalMs: 0, logger: () => {} },
          aiReconciliationOptions: { intervalMs: 0, logger: () => {} },
          aiWorkerOptions: { aiProvider: mockProvider, pollIntervalMs: 5000 },
        });
        expect(srvEnabled.aiJobWorker).not.toBeNull();
        await srvEnabled.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        srvEnabled = null;

        // Empty/omitted AI_WORKER_ENABLED defaults to true (empty string prevents dotenv from injecting local .env)
        process.env.AI_WORKER_ENABLED = '';
        srvDefault = await startServer({
          attachSignalHandlers: false,
          startOutboxPublisher: false,
          settlementRecoveryOptions: { intervalMs: 0, logger: () => {} },
          aiReconciliationOptions: { intervalMs: 0, logger: () => {} },
          aiWorkerOptions: { aiProvider: mockProvider, pollIntervalMs: 5000 },
        });
        expect(srvDefault.aiJobWorker).not.toBeNull();
        await srvDefault.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        srvDefault = null;

        // Simulator startup remains independent when AI_WORKER_ENABLED=false
        process.env.AI_WORKER_ENABLED = 'false';
        process.env.SIMULATOR_ENABLED = 'true';
        process.env.SIMULATOR_MATCH_ID = '';
        srvSimOnly = await startServer({
          attachSignalHandlers: false,
          startOutboxPublisher: false,
          settlementRecoveryOptions: { intervalMs: 0, logger: () => {} },
          aiReconciliationOptions: { intervalMs: 0, logger: () => {} },
          simulatorOptions: { enabled: true, matchId: null, deliveryIntervalMs: 2500 },
        });
        expect(srvSimOnly.aiJobWorker).toBeNull();
        expect(srvSimOnly.simulatorService).not.toBeNull();
      } finally {
        if (srvEnabled) await srvEnabled.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        if (srvDefault) await srvDefault.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        if (srvSimOnly) await srvSimOnly.shutdown('SIGTERM', { exitCode: 0, exitProcess: false });
        await connectDB(TEST_MONGO_URI);
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        await new Promise((r) => redisServer.close(r));
      }
    });
  });

  describe('AI job queue isolation filters', () => {
    it('validates AI_WORKER_JOB_TYPES, AI_WORKER_MATCH_ID, and AI_WORKER_CYCLE_NUMBER strictly and defaults to null', () => {
      const defaults = getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key' });
      expect(defaults.workerJobTypes).toBeNull();
      expect(defaults.workerMatchId).toBeNull();
      expect(defaults.workerCycleNumber).toBeNull();

      const validId = new mongoose.Types.ObjectId().toString();
      const configured = getAIConfig({
        AI_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'gem-key',
        AI_WORKER_JOB_TYPES: 'innings_summary, commentary, innings_summary',
        AI_WORKER_MATCH_ID: validId,
        AI_WORKER_CYCLE_NUMBER: '62',
      });
      expect(configured.workerJobTypes).toEqual(['innings_summary', 'commentary']);
      expect(configured.workerMatchId).toBe(validId);
      expect(configured.workerCycleNumber).toBe(62);

      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_JOB_TYPES: 'unknown' }),
      ).toThrow(/AI_WORKER_JOB_TYPES/i);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_JOB_TYPES: 'commentary,' }),
      ).toThrow(/AI_WORKER_JOB_TYPES/i);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_MATCH_ID: 'not-an-id' }),
      ).toThrow(/AI_WORKER_MATCH_ID/i);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_CYCLE_NUMBER: '0' }),
      ).toThrow(/AI_WORKER_CYCLE_NUMBER/i);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_CYCLE_NUMBER: 'abc' }),
      ).toThrow(/AI_WORKER_CYCLE_NUMBER/i);
    });

    it('processes only innings_summary jobs without falling back to commentary', async () => {
      const { match, b1 } = await seedMatchAndBalls();
      await enqueueCommentaryJob({
        ball: b1,
        match,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });
      await enqueueInningsSummaryJob({
        match,
        matchUpdate: { status: 'innings_break' },
      });

      const aiProvider = {
        generateCommentary: vi.fn(),
        generateInningsSummary: vi.fn(async () => ({
          overview: 'Summary only.',
          highlights: ['H1', 'H2', 'H3'],
        })),
      };

      const worker = createAIJobWorker({
        aiProvider,
        jobTypes: ['innings_summary'],
        concurrency: 2,
        logger: () => {},
      });

      const processed = await worker.processOnce();
      expect(processed).toBe(1);
      expect(aiProvider.generateInningsSummary).toHaveBeenCalledTimes(1);
      expect(aiProvider.generateCommentary).not.toHaveBeenCalled();

      // Second drain finds no eligible summary jobs and does NOT fall back to commentary
      const secondPass = await worker.processOnce();
      expect(secondPass).toBe(0);
      expect(aiProvider.generateCommentary).not.toHaveBeenCalled();

      const commentaryJob = await AIJob.findOne({ matchId: match._id, jobType: 'commentary', seq: 1 }).lean();
      expect(commentaryJob.status).toBe('pending');
      expect(commentaryJob.attempts).toBe(0);
      expect(commentaryJob.lockedBy).toBeNull();
    });

    it('processes only commentary jobs and leaves innings_summary jobs untouched', async () => {
      const { match, b1 } = await seedMatchAndBalls();
      await enqueueCommentaryJob({
        ball: b1,
        match,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });
      await enqueueInningsSummaryJob({
        match,
        matchUpdate: { status: 'innings_break' },
      });

      const aiProvider = {
        generateCommentary: vi.fn(async () => ({ text: 'Commentary only.' })),
        generateInningsSummary: vi.fn(),
      };

      const worker = createAIJobWorker({
        aiProvider,
        jobTypes: ['commentary'],
        concurrency: 2,
        logger: () => {},
      });

      const processed = await worker.processOnce();
      expect(processed).toBe(1);
      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);
      expect(aiProvider.generateInningsSummary).not.toHaveBeenCalled();

      const summaryJob = await AIJob.findOne({ matchId: match._id, jobType: 'innings_summary' }).lean();
      expect(summaryJob.status).toBe('pending');
      expect(summaryJob.attempts).toBe(0);
    });

    it('filters by matchId, cycleNumber, and combined filters while keeping excluded jobs untouched', async () => {
      const { match: match1, b1: m1b1, b2: m1b2 } = await seedMatchAndBalls({ cycleNumber: 1 });
      const { match: match2, b1: m2b1 } = await seedMatchAndBalls({ cycleNumber: 1 });

      // Match 1 cycle 1 commentary
      await enqueueCommentaryJob({
        ball: m1b1,
        match: match1,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });

      // Match 1 cycle 2 commentary + summary
      match1.cycleNumber = 2;
      m1b2.seq = 2;
      await enqueueCommentaryJob({
        ball: m1b2,
        match: match1,
        matchUpdate: { totalRuns: 10, wickets: 0, currentOver: 0, ballInOver: 2, status: 'innings_break' },
      });
      await enqueueInningsSummaryJob({
        match: match1,
        matchUpdate: { status: 'innings_break' },
      });

      // Match 2 cycle 1 commentary
      await enqueueCommentaryJob({
        ball: m2b1,
        match: match2,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });

      const aiProvider = {
        generateCommentary: vi.fn(async (facts) => ({ text: `Commentary seq ${facts.seq}` })),
        generateInningsSummary: vi.fn(),
      };

      // Combined filter: commentary + match1 + cycle 2
      const worker = createAIJobWorker({
        aiProvider,
        jobTypes: ['commentary'],
        matchId: match1._id.toString(),
        cycleNumber: 2,
        concurrency: 2,
        logger: () => {},
      });

      const processed = await worker.processOnce();
      expect(processed).toBe(1);
      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);
      expect(aiProvider.generateInningsSummary).not.toHaveBeenCalled();

      // Excluded jobs retain original pending state and 0 attempts
      const m1c1 = await AIJob.findOne({ matchId: match1._id, cycleNumber: 1, jobType: 'commentary' }).lean();
      const m1c2Summary = await AIJob.findOne({ matchId: match1._id, cycleNumber: 2, jobType: 'innings_summary' }).lean();
      const m2c1 = await AIJob.findOne({ matchId: match2._id, cycleNumber: 1, jobType: 'commentary' }).lean();
      expect(m1c1.status).toBe('pending');
      expect(m1c1.attempts).toBe(0);
      expect(m1c2Summary.status).toBe('pending');
      expect(m1c2Summary.attempts).toBe(0);
      expect(m2c1.status).toBe('pending');
      expect(m2c1.attempts).toBe(0);

      // No eligible jobs remaining -> claims 0
      expect(await worker.processOnce()).toBe(0);
    });

    it('supports concurrent filtered workers without duplicates and preserves unrestricted priority when omitted', async () => {
      const { match, b1, b2 } = await seedMatchAndBalls();
      await enqueueCommentaryJob({
        ball: b1,
        match,
        matchUpdate: { totalRuns: 4, wickets: 0, currentOver: 0, ballInOver: 1, status: 'live' },
      });
      await enqueueCommentaryJob({
        ball: b2,
        match,
        matchUpdate: { totalRuns: 10, wickets: 0, currentOver: 0, ballInOver: 2, status: 'innings_break' },
      });
      await enqueueInningsSummaryJob({
        match,
        matchUpdate: { status: 'innings_break' },
      });

      const order = [];
      const aiProvider = {
        generateCommentary: vi.fn(async (facts) => {
          order.push(`commentary:${facts.seq}`);
          return { text: `Line ${facts.seq}` };
        }),
        generateInningsSummary: vi.fn(async () => {
          order.push('innings_summary');
          return { overview: 'Summary', highlights: ['H1', 'H2', 'H3'] };
        }),
      };

      const w1 = createAIJobWorker({
        workerId: 'filtered-w1',
        aiProvider,
        jobTypes: ['commentary'],
        matchId: match._id.toString(),
        cycleNumber: 1,
        concurrency: 2,
        logger: () => {},
      });
      const w2 = createAIJobWorker({
        workerId: 'filtered-w2',
        aiProvider,
        jobTypes: ['commentary'],
        matchId: match._id.toString(),
        cycleNumber: 1,
        concurrency: 2,
        logger: () => {},
      });

      await Promise.all([w1.processOnce(), w2.processOnce()]);
      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(2);
      expect(aiProvider.generateInningsSummary).not.toHaveBeenCalled();

      // Unrestricted worker claims remaining innings_summary
      const unrestricted = createAIJobWorker({
        workerId: 'unrestricted-w',
        aiProvider,
        concurrency: 1,
        logger: () => {},
      });
      expect(unrestricted.getStatus().filters).toEqual({
        jobTypes: null,
        matchId: null,
        cycleNumber: null,
      });
      await unrestricted.processOnce();
      expect(order).toContain('innings_summary');
    });
  });

  describe('AI_WORKER_MAX_JOBS_PER_RUN bounded execution', () => {
    async function seedCommentaryJobs(count, { cycleNumber = 1 } = {}) {
      const match = await Match.create({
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
        lastSeq: count,
        cycleNumber,
      });

      const jobs = [];
      for (let seq = 1; seq <= count; seq += 1) {
        const ball = await Ball.create({
          matchId: match._id,
          cycleNumber,
          innings: 1,
          seq,
          over: Math.floor((seq - 1) / 6),
          ballNumber: ((seq - 1) % 6) + 1,
          batter: 'Rohit Sharma',
          nonStriker: 'Shubman Gill',
          bowler: 'Mitchell Starc',
          batterRuns: 1,
          extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
          totalRuns: 1,
          isLegal: true,
          deliveryType: 'normal',
          wicket: { isWicket: false },
        });
        const job = await enqueueCommentaryJob({
          ball,
          match,
          matchUpdate: { totalRuns: seq, wickets: 0, currentOver: 0, ballInOver: seq, status: 'live' },
          commentaryMode: 'all',
        });
        jobs.push(job);
      }
      return { match, jobs };
    }

    it('parses AI_WORKER_MAX_JOBS_PER_RUN strictly and defaults to null when omitted', () => {
      expect(getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key' }).workerMaxJobsPerRun).toBeNull();
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_MAX_JOBS_PER_RUN: '' })
          .workerMaxJobsPerRun,
      ).toBeNull();
      expect(
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_MAX_JOBS_PER_RUN: '3' })
          .workerMaxJobsPerRun,
      ).toBe(3);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_MAX_JOBS_PER_RUN: '0' }),
      ).toThrow(/AI_WORKER_MAX_JOBS_PER_RUN/i);
      expect(() =>
        getAIConfig({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'gem-key', AI_WORKER_MAX_JOBS_PER_RUN: 'abc' }),
      ).toThrow(/AI_WORKER_MAX_JOBS_PER_RUN/i);
    });

    it('stops polling automatically after processing a maximum of 1 job and never claims more', async () => {
      const { match } = await seedCommentaryJobs(3);
      const aiProvider = {
        generateCommentary: vi.fn(async (facts) => ({ text: `Ball ${facts.seq}` })),
      };

      const worker = createAIJobWorker({
        aiProvider,
        maxJobsPerRun: 1,
        concurrency: 2,
        pollIntervalMs: 25,
        logger: () => {},
      });

      await worker.start();
      await new Promise((r) => setTimeout(r, 80));

      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);
      expect(worker.getStatus()).toMatchObject({
        running: false,
        maxJobsPerRun: 1,
        claimedJobsCount: 1,
        limitReached: true,
      });

      // Subsequent drain or processOnce does not claim any additional jobs
      expect(await worker.processOnce()).toBe(0);
      expect(await worker.triggerDrain()).toBe(0);
      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);

      const remainingPending = await AIJob.countDocuments({ matchId: match._id, status: 'pending' });
      expect(remainingPending).toBe(2);
      await worker.stop();
    });

    it('enforces maxJobsPerRun=3 safely even when concurrency=5 and preserves queue filters', async () => {
      const { match: match1 } = await seedCommentaryJobs(5, { cycleNumber: 1 });
      const { match: match2 } = await seedCommentaryJobs(2, { cycleNumber: 1 });

      const aiProvider = {
        generateCommentary: vi.fn(async (facts) => {
          await new Promise((r) => setTimeout(r, 15));
          return { text: `Match1 ball ${facts.seq}` };
        }),
      };

      const worker = createAIJobWorker({
        aiProvider,
        maxJobsPerRun: 3,
        concurrency: 5,
        jobTypes: ['commentary'],
        matchId: match1._id.toString(),
        cycleNumber: 1,
        pollIntervalMs: 25,
        logger: () => {},
      });

      await worker.start();

      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(3);
      expect(worker.getStatus().claimedJobsCount).toBe(3);
      expect(worker.getStatus().limitReached).toBe(true);
      expect(await AIJob.countDocuments({ matchId: match1._id, status: 'completed' })).toBe(3);
      expect(await AIJob.countDocuments({ matchId: match1._id, status: 'pending' })).toBe(2);
      expect(await AIJob.countDocuments({ matchId: match2._id, status: 'pending' })).toBe(2);
      await worker.stop();
    });

    it('counts failed jobs and retries toward maxJobsPerRun without exceeding the cap', async () => {
      const { match } = await seedCommentaryJobs(2);
      const aiProvider = {
        generateCommentary: vi.fn().mockRejectedValue(new Error('Simulated provider error')),
      };

      const worker = createAIJobWorker({
        aiProvider,
        maxJobsPerRun: 1,
        concurrency: 1,
        baseRetryDelayMs: 0,
        pollIntervalMs: 20,
        logger: () => {},
      });

      await worker.start();
      await new Promise((r) => setTimeout(r, 60));

      // Job 1 failed and was rescheduled for retry, but the 1-job cap prevents claiming the retry
      expect(aiProvider.generateCommentary).toHaveBeenCalledTimes(1);
      expect(worker.getStatus()).toMatchObject({
        running: false,
        claimedJobsCount: 1,
        limitReached: true,
      });

      const job1 = await AIJob.findOne({ matchId: match._id, seq: 1 }).lean();
      const job2 = await AIJob.findOne({ matchId: match._id, seq: 2 }).lean();
      expect(job1.status).toBe('pending');
      expect(job1.attempts).toBe(1);
      expect(job2.status).toBe('pending');
      expect(job2.attempts).toBe(0);
      await worker.stop();
    });

    it('preserves unlimited processing when maxJobsPerRun is omitted', async () => {
      const { match } = await seedCommentaryJobs(4);
      const aiProvider = {
        generateCommentary: vi.fn(async (facts) => ({ text: `Unlimited ${facts.seq}` })),
      };

      const worker = createAIJobWorker({
        aiProvider,
        concurrency: 2,
        logger: () => {},
      });

      const processed = await worker.processOnce();
      expect(processed).toBe(4);
      expect(worker.getStatus()).toMatchObject({
        maxJobsPerRun: null,
        claimedJobsCount: 4,
        limitReached: false,
      });
      expect(await AIJob.countDocuments({ matchId: match._id, status: 'completed' })).toBe(4);
    });
  });

  describe('Selective AI commentary optimization', () => {
    it('reuses authoritative over-completion logic and handles wides/no-balls on ballNumber 6', () => {
      // Wide on ballNumber 6 is NOT legal -> over NOT completed
      const wideSixth = { deliveryType: 'wide', isLegal: false, ballNumber: 6, batterRuns: 0, wicket: { isWicket: false } };
      expect(isOverCompletedDelivery({ ball: wideSixth })).toBe(false);
      expect(shouldGenerateAICommentary({ ball: wideSixth, mode: 'selective' })).toEqual({
        generate: false,
        reasons: [],
      });

      // No-ball on ballNumber 6 is NOT legal -> over NOT completed
      const nbSixth = { deliveryType: 'no_ball', isLegal: false, ballNumber: 6, batterRuns: 1, wicket: { isWicket: false } };
      expect(isOverCompletedDelivery({ ball: nbSixth })).toBe(false);
      expect(shouldGenerateAICommentary({ ball: nbSixth, mode: 'selective' })).toEqual({
        generate: false,
        reasons: [],
      });

      // Legal delivery on ballNumber 6 -> over completed
      const legalSixth = { deliveryType: 'normal', isLegal: true, ballNumber: 6, batterRuns: 0, wicket: { isWicket: false } };
      expect(isOverCompletedDelivery({ ball: legalSixth })).toBe(true);
      expect(shouldGenerateAICommentary({ ball: legalSixth, mode: 'selective' })).toEqual({
        generate: true,
        reasons: ['over_completed'],
      });

      // Dot ball / single skipped; boundary / wicket / milestone / innings end triggered
      expect(
        shouldGenerateAICommentary({
          ball: { deliveryType: 'normal', isLegal: true, ballNumber: 2, batterRuns: 1, wicket: { isWicket: false } },
          match: { totalRuns: 10 },
          matchUpdate: { totalRuns: 11 },
          mode: 'selective',
        }).generate,
      ).toBe(false);

      // Multiple simultaneous events produce single true decision with all reasons
      const multi = shouldGenerateAICommentary({
        ball: { deliveryType: 'normal', isLegal: true, ballNumber: 6, batterRuns: 6, wicket: { isWicket: false } },
        match: { totalRuns: 46 },
        matchUpdate: { totalRuns: 52 },
        meta: { overCompleted: true, inningsEnded: true },
        mode: 'selective',
      });
      expect(multi.generate).toBe(true);
      expect(multi.reasons).toEqual(['boundary', 'over_completed', 'innings_ended', 'team_milestone']);

      // Explicit mode='all' preserves backward-compatible every-ball behavior
      expect(shouldGenerateAICommentary({ ball: wideSixth, mode: 'all' })).toEqual({
        generate: true,
        reasons: ['mode_all'],
      });
    });

    it('reconciliation skips intentionally omitted ordinary deliveries and backfills key moments', async () => {
      const match = await Match.create({
        teamA: 'India',
        teamB: 'Australia',
        oversLimit: 20,
        status: 'live',
        currentInnings: 1,
        battingTeam: 'India',
        bowlingTeam: 'Australia',
        totalRuns: 6,
        wickets: 1,
        legalBalls: 3,
        currentOver: 0,
        ballInOver: 3,
        striker: 'Rohit Sharma',
        nonStriker: 'Shubman Gill',
        lastSeq: 4,
        cycleNumber: 1,
      });

      await Ball.create([
        {
          matchId: match._id, cycleNumber: 1, innings: 1, seq: 1, over: 0, ballNumber: 1,
          batter: 'Rohit Sharma', nonStriker: 'Shubman Gill', bowler: 'Mitchell Starc',
          batterRuns: 1, extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 }, totalRuns: 1,
          isLegal: true, deliveryType: 'normal', wicket: { isWicket: false },
        },
        {
          matchId: match._id, cycleNumber: 1, innings: 1, seq: 2, over: 0, ballNumber: 2,
          batter: 'Shubman Gill', nonStriker: 'Rohit Sharma', bowler: 'Mitchell Starc',
          batterRuns: 4, extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 }, totalRuns: 4,
          isLegal: true, deliveryType: 'normal', wicket: { isWicket: false },
        },
        {
          matchId: match._id, cycleNumber: 1, innings: 1, seq: 3, over: 0, ballNumber: 3,
          batter: 'Shubman Gill', nonStriker: 'Rohit Sharma', bowler: 'Mitchell Starc',
          batterRuns: 0, extras: { wide: 1, noBall: 0, bye: 0, legBye: 0, total: 1 }, totalRuns: 1,
          isLegal: false, deliveryType: 'wide', wicket: { isWicket: false },
        },
        {
          matchId: match._id, cycleNumber: 1, innings: 1, seq: 4, over: 0, ballNumber: 3,
          batter: 'Shubman Gill', nonStriker: 'Rohit Sharma', bowler: 'Mitchell Starc',
          batterRuns: 0, extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 }, totalRuns: 0,
          isLegal: true, deliveryType: 'normal', wicket: { isWicket: true, kind: 'bowled', dismissedBatter: 'Shubman Gill' },
        },
      ]);

      const stats = await reconcileMissingAIJobs({
        matchId: match._id.toString(),
        commentaryMode: 'selective',
      });

      expect(stats.commentaryMissingDetected).toBe(2);
      expect(stats.commentaryJobsCreated).toBe(2);

      const createdSeqs = (
        await AIJob.find({ matchId: match._id, jobType: 'commentary' }).sort({ seq: 1 }).lean()
      ).map((j) => j.seq);
      expect(createdSeqs).toEqual([2, 4]);
    });
  });

  describe('Overlap-safe periodic runners & distributed lock', () => {
    it('prevents overlapping reconciliation ticks, forwards commentaryMode, and respects Redis lock', async () => {
      const logs = [];
      let calls = 0;
      let receivedMode = null;
      let releaseRun;

      const runner = createAIJobReconciliationRunner({
        instanceId: 'overlap-test-1',
        commentaryMode: 'selective',
        intervalMs: 0,
        logger: (level, event, details) => logs.push({ level, event, ...details }),
        reconcileFn: async (opts) => {
          calls += 1;
          receivedMode = opts.commentaryMode;
          await new Promise((r) => {
            releaseRun = r;
          });
          return { commentaryMissingDetected: 0, commentaryJobsCreated: 0 };
        },
      });

      const first = runner.runOnce('periodic');
      await new Promise((r) => setTimeout(r, 15));
      const second = await runner.runOnce('periodic');
      expect(second).toMatchObject({ ok: false, skipped: true, reason: 'already_running' });
      expect(calls).toBe(1);
      expect(receivedMode).toBe('selective');
      expect(logs.some((l) => l.event === 'reconciliation_skipped' && l.reason === 'already_running')).toBe(true);

      releaseRun();
      await first;
      await runner.stop();

      // Distributed lock held by another instance skips cleanly
      const lockLogs = [];
      const lockedRunner = createAIJobReconciliationRunner({
        instanceId: 'overlap-test-2',
        intervalMs: 0,
        getRedisClient: () => ({
          isReady: true,
          set: vi.fn().mockResolvedValue(null),
          eval: vi.fn().mockResolvedValue(0),
        }),
        logger: (level, event, details) => lockLogs.push({ level, event, ...details }),
        reconcileFn: vi.fn(),
      });
      const lockedResult = await lockedRunner.runOnce('periodic');
      expect(lockedResult).toMatchObject({ ok: false, skipped: true, reason: 'lock_held' });
      expect(lockLogs.some((l) => l.event === 'reconciliation_skipped' && l.reason === 'lock_held')).toBe(true);
    });

    it('prevents overlapping settlement recovery ticks and logs recovery_skipped', async () => {
      const logs = [];
      let calls = 0;
      let releaseRun;

      const runner = createSettlementRecoveryRunner({
        instanceId: 'recovery-overlap-1',
        intervalMs: 0,
        logger: (level, event, details) => logs.push({ level, event, ...details }),
        recoverFn: async () => {
          calls += 1;
          await new Promise((r) => {
            releaseRun = r;
          });
          return [];
        },
      });

      const first = runner.runOnce('periodic');
      await new Promise((r) => setTimeout(r, 15));
      const second = await runner.runOnce('periodic');
      expect(second).toMatchObject({ ok: false, skipped: true, reason: 'already_running' });
      expect(calls).toBe(1);
      expect(logs.some((l) => l.event === 'recovery_skipped' && l.reason === 'already_running')).toBe(true);

      releaseRun();
      await first;
      await runner.stop();
    });
  });
});
