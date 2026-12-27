import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { connectDB, disconnectDB } from './config/db.js';
import { getAIConfig, getSimulatorConfig, loadEnv } from './config/env.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { createAIJobReconciliationRunner } from './services/aiJobReconciliation.js';
import { createAIJobWorker } from './services/aiJobWorker.js';
import { createMatchSubscriptionManager } from './services/matchSubscriptionManager.js';
import { createOutboxPublisher } from './services/outboxPublisher.js';
import { createSettlementRecoveryRunner } from './services/predictionService.js';
import { createSimulatorService } from './services/simulatorService.js';
import { createWebSocketService } from './services/wsService.js';

export async function startServer({
  attachSignalHandlers = true,
  startOutboxPublisher = true,
  outboxOptions = {},
  wsOptions = {},
  simulatorOptions = {},
  settlementRecoveryOptions = {},
  aiWorkerOptions = {},
  aiReconciliationOptions = {},
} = {}) {
  let server = null;
  let wsService = null;
  let outboxPublisher = null;
  let aiJobWorker = null;
  let aiJobReconciliationRunner = null;
  let subscriptionManager = null;
  let settlementRecoveryRunner = null;
  let simulatorService = null;
  let shuttingDown = false;

  async function shutdown(signal, { exitCode = 0, exitProcess = true } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`[Shutdown] Received ${signal}, closing services gracefully...`);

    const forceTimer = setTimeout(() => {
      console.error('[Shutdown] Forced exit after timeout');
      if (exitProcess) {
        process.exit(1);
      }
    }, 5000);
    forceTimer.unref();

    try {
      if (simulatorService) {
        await simulatorService.stop();
      }

      if (aiJobWorker) {
        await aiJobWorker.stop();
      }

      if (aiJobReconciliationRunner) {
        await aiJobReconciliationRunner.stop();
      }

      if (settlementRecoveryRunner) {
        await settlementRecoveryRunner.stop();
      }

      if (wsService) {
        await wsService.close();
      }

      if (server) {
        await new Promise((resolveClose, rejectClose) => {
          server.close((err) => (err ? rejectClose(err) : resolveClose()));
        });
        console.log('[HTTP] Server closed');
      }

      if (outboxPublisher) {
        await outboxPublisher.stop();
      }
      if (subscriptionManager) {
        await subscriptionManager.shutdown();
      }

      await disconnectRedis();
      await disconnectDB();

      clearTimeout(forceTimer);
      console.log('[Shutdown] All connections closed cleanly');
      if (exitProcess) {
        process.exit(exitCode);
      }
    } catch (err) {
      clearTimeout(forceTimer);
      console.error(`[Shutdown] Error during cleanup: ${err.message}`);
      if (exitProcess) {
        process.exit(1);
      }
      throw err;
    }
  }

  try {
    // 1. Load and validate environment configuration
    const env = loadEnv();
    const simulatorConfig = getSimulatorConfig();
    const aiConfig = getAIConfig();

    // 2. Connect to MongoDB
    await connectDB(env.mongoUri);

    // 3. Connect to Redis (pub & sub clients)
    await connectRedis(env.redisUrl);

    // 4. Start the Express HTTP server & attach WebSocket server immediately
    //    so /api/health, REST endpoints, and /ws are reachable without waiting
    //    for background AI job draining.
    subscriptionManager = createMatchSubscriptionManager();
    const app = createApp({
      getSimulatorService: () => simulatorService,
    });
    server = http.createServer(app);
    wsService = createWebSocketService({
      httpServer: server,
      subscriptionManager,
      ...wsOptions,
    });

    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(env.port, () => {
        server.removeListener('error', rejectListen);
        resolveListen();
      });
    });

    const address = server.address();
    const listeningPort = typeof address === 'object' && address ? address.port : env.port;

    console.log(
      `[Krikbuzz Live] Server listening on port ${listeningPort} (env=${env.nodeEnv}, instanceId=${env.instanceId})`,
    );

    // 5. Automatically recover any pending prediction settlements & AI jobs after restart
    //    (does not block server startup if a temporary DB error occurs; retries in background)
    settlementRecoveryRunner = createSettlementRecoveryRunner({
      instanceId: env.instanceId,
      ...settlementRecoveryOptions,
    });
    await settlementRecoveryRunner.start();

    aiJobReconciliationRunner = createAIJobReconciliationRunner({
      instanceId: env.instanceId,
      commentaryMode: aiConfig.commentaryMode,
      ...aiReconciliationOptions,
    });
    await aiJobReconciliationRunner.start();

    // 6. Initialize cross-instance event publisher
    outboxPublisher = createOutboxPublisher({
      workerId: env.instanceId,
      ...outboxOptions,
    });
    if (startOutboxPublisher) {
      await outboxPublisher.start();
    }

    // 7. Start continuous match simulator if enabled
    if (simulatorConfig.enabled || simulatorOptions.enabled) {
      simulatorService = createSimulatorService({
        instanceId: env.instanceId,
        matchId: simulatorOptions.matchId ?? simulatorConfig.matchId,
        deliveryIntervalMs:
          simulatorOptions.deliveryIntervalMs ?? simulatorConfig.deliveryIntervalMs,
        leaseDurationMs: simulatorOptions.leaseDurationMs ?? simulatorConfig.leaseDurationMs,
        renewIntervalMs: simulatorOptions.renewIntervalMs ?? simulatorConfig.renewIntervalMs,
        ...simulatorOptions,
      });
      await simulatorService.start();
    }

    // 8. Start durable AI job worker in the background so pending Gemini queues
    //    never block HTTP/WebSocket readiness or server startup.
    //    Respect AI_WORKER_ENABLED=false so background jobs can be paused
    //    without disabling interactive Ask Match or Fan Chat Moderation.
    const shouldStartAIWorker =
      (aiConfig.workerEnabled || aiWorkerOptions.enabled === true) &&
      aiWorkerOptions.enabled !== false &&
      (aiConfig.provider !== 'disabled' || Boolean(aiWorkerOptions.aiProvider));

    if (shouldStartAIWorker) {
      const { enabled: _ignoredEnabled, ...workerOpts } = aiWorkerOptions;
      aiJobWorker = createAIJobWorker({
        workerId: `${env.instanceId}-ai`,
        concurrency: aiConfig.maxConcurrency,
        maxRequestsPerMinute: aiConfig.maxRpm,
        aiTimeoutMs: aiConfig.timeoutMs,
        jobTypes: aiConfig.workerJobTypes,
        matchId: aiConfig.workerMatchId,
        cycleNumber: aiConfig.workerCycleNumber,
        maxJobsPerRun: aiConfig.workerMaxJobsPerRun,
        ...workerOpts,
      });
      void aiJobWorker.start().catch((err) => {
        console.error(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'error',
            component: 'AIJobWorker',
            instanceId: env.instanceId,
            event: 'ai_worker_background_start_error',
            error: err.message,
          }),
        );
      });
    } else if (aiConfig.provider !== 'disabled') {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'warn',
          component: 'AIJobWorker',
          instanceId: env.instanceId,
          event: 'ai_worker_disabled',
          reason: 'AI_WORKER_ENABLED=false',
          commentaryMode: aiConfig.commentaryMode,
          reconciliationActive: true,
          message:
            'Background AIJobWorker is disabled on this instance (expected if offloaded to a separate worker or paused for quota safety). AIJobReconciliation remains active and will enqueue missing jobs.',
        }),
      );
    }

    if (attachSignalHandlers) {
      process.once('SIGINT', () => shutdown('SIGINT', { exitCode: 0, exitProcess: true }));
      process.once('SIGTERM', () => shutdown('SIGTERM', { exitCode: 0, exitProcess: true }));
    }

    return {
      server,
      wsService,
      env,
      port: listeningPort,
      outboxPublisher,
      aiJobWorker,
      aiJobReconciliationRunner,
      subscriptionManager,
      settlementRecoveryRunner,
      simulatorService,
      shutdown,
    };
  } catch (err) {
    console.error(`[Startup] Initialization failed: ${err.message}`);
    await Promise.allSettled([
      simulatorService?.stop(),
      aiJobWorker?.stop(),
      aiJobReconciliationRunner?.stop(),
      settlementRecoveryRunner?.stop(),
      wsService?.close(),
      server ? new Promise((r) => server.close(() => r())) : Promise.resolve(),
      outboxPublisher?.stop(),
      subscriptionManager?.shutdown(),
      disconnectRedis(),
      disconnectDB(),
    ]);
    throw err;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  startServer().catch(() => {
    process.exit(1);
  });
}
