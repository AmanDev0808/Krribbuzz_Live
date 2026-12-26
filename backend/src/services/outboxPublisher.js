import crypto from 'node:crypto';
import { getRedisClients } from '../config/redis.js';
import { Outbox } from '../models/Outbox.js';
import { buildEventEnvelope, getMatchChannel } from './eventContracts.js';

const DEFAULT_LEASE_DURATION_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;
const DEFAULT_BATCH_SIZE = 25;

export function createOutboxPublisher(options = {}) {
  const OutboxModel = options.OutboxModel ?? Outbox;
  const getPublisherClient = options.getPublisherClient ?? (() => getRedisClients().pub);
  const workerId =
    options.workerId ?? `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const enableChangeStream = options.enableChangeStream ?? true;
  const onError =
    options.onError ??
    ((msg, err) => {
      console.error(`[OutboxPublisher:${workerId}] ${msg}: ${err?.message || err}`);
    });
  const onEventPublished = options.onEventPublished ?? null;

  let running = false;
  let changeStream = null;
  let changeStreamActive = false;
  let pollTimer = null;
  let activeDrainPromise = null;
  let drainQueued = false;

  async function claimNextPendingEvent() {
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + leaseDurationMs);

    return OutboxModel.findOneAndUpdate(
      {
        status: 'pending',
        nextAttemptAt: { $lte: now },
        $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
      },
      {
        $set: {
          lockedBy: workerId,
          lockedUntil,
        },
      },
      {
        sort: { createdAt: 1, seq: 1 },
        returnDocument: 'after',
      },
    );
  }

  function computeRetryDelayMs(nextRetryCount) {
    const exponent = Math.max(0, Math.min(nextRetryCount - 1, 10));
    return Math.min(baseRetryDelayMs * 2 ** exponent, maxRetryDelayMs);
  }

  async function recordPublishFailure(event, err) {
    const nextRetryCount = (event.retryCount || 0) + 1;
    const delayMs = computeRetryDelayMs(nextRetryCount);
    const nextAttemptAt = new Date(Date.now() + delayMs);

    await OutboxModel.findOneAndUpdate(
      { _id: event._id, status: 'pending' },
      {
        $set: {
          retryCount: nextRetryCount,
          lastError: err?.message || 'Redis publication failed',
          lockedBy: null,
          lockedUntil: null,
          nextAttemptAt,
        },
      },
      { returnDocument: 'after' },
    ).catch((updateErr) => {
      onError('Failed to record outbox retry metadata', updateErr);
    });
  }

  async function publishClaimedEvent(event) {
    const pubClient = getPublisherClient();
    if (!pubClient || pubClient.isReady === false || typeof pubClient.publish !== 'function') {
      throw new Error('Redis publisher client is unavailable or not ready');
    }

    const envelope = buildEventEnvelope(event);
    const channel = getMatchChannel(envelope.matchId);
    const serialized = JSON.stringify(envelope);

    await pubClient.publish(channel, serialized);

    // Only mark published AFTER Redis publish resolves.
    try {
      const updated = await OutboxModel.findOneAndUpdate(
        { _id: event._id, status: 'pending' },
        {
          $set: {
            status: 'published',
            publishedAt: new Date(),
            lockedBy: null,
            lockedUntil: null,
            lastError: null,
          },
        },
        { returnDocument: 'after' },
      );

      onEventPublished?.({ event: updated ?? event, envelope, channel });
      return true;
    } catch (markErr) {
      // Redis publish succeeded, but marking published failed: leave pending for safe idempotent retry.
      onError('Event published to Redis, but failed to mark outbox record as published', markErr);
      await OutboxModel.findOneAndUpdate(
        { _id: event._id, status: 'pending', lockedBy: workerId },
        {
          $set: {
            lastError: markErr?.message || 'Failed to mark event as published',
            lockedBy: null,
            lockedUntil: null,
          },
        },
      ).catch(() => {});
      return false;
    }
  }

  async function processPendingEvents() {
    let processedCount = 0;

    while (running || processedCount === 0) {
      let claimed = null;
      try {
        claimed = await claimNextPendingEvent();
      } catch (err) {
        onError('Failed to claim pending outbox event', err);
        break;
      }

      if (!claimed) {
        break;
      }

      processedCount += 1;

      try {
        await publishClaimedEvent(claimed);
      } catch (err) {
        onError(`Failed to publish outbox event ${claimed.eventId}`, err);
        await recordPublishFailure(claimed, err);
      }

      if (processedCount >= batchSize) {
        // Yield to event loop if more work remains; schedule another drain if still running.
        if (running) {
          drainQueued = true;
        }
        break;
      }

      if (!running) {
        break;
      }
    }

    return processedCount;
  }

  function scheduleDrain() {
    if (!running) return Promise.resolve(0);

    if (activeDrainPromise) {
      drainQueued = true;
      return activeDrainPromise;
    }

    activeDrainPromise = (async () => {
      let totalProcessed = 0;
      try {
        do {
          drainQueued = false;
          totalProcessed += await processPendingEvents();
        } while (drainQueued && running);
      } finally {
        activeDrainPromise = null;
      }
      return totalProcessed;
    })();

    return activeDrainPromise;
  }

  async function closeChangeStream() {
    const stream = changeStream;
    changeStream = null;
    changeStreamActive = false;
    if (!stream) return;

    try {
      if (typeof stream.removeAllListeners === 'function') {
        stream.removeAllListeners();
      }
      if (typeof stream.close === 'function') {
        await stream.close();
      }
    } catch {
      // Ignore stream close errors during fallback or shutdown.
    }
  }

  function startChangeStream() {
    if (!enableChangeStream || typeof OutboxModel.watch !== 'function') {
      changeStreamActive = false;
      return;
    }

    try {
      const pipeline = [
        {
          $match: {
            operationType: 'insert',
            'fullDocument.status': 'pending',
          },
        },
      ];
      const stream = OutboxModel.watch(pipeline, { fullDocument: 'updateLookup' });
      changeStream = stream;
      changeStreamActive = true;

      stream.on('change', () => {
        scheduleDrain();
      });

      stream.on('error', (err) => {
        onError('Change Stream unavailable; continuing with polling fallback', err);
        void closeChangeStream();
      });

      stream.on('close', () => {
        changeStreamActive = false;
      });
    } catch (err) {
      onError('Change Stream initialization failed; using polling fallback', err);
      changeStreamActive = false;
      changeStream = null;
    }
  }

  async function start() {
    if (running) return;
    running = true;

    startChangeStream();

    pollTimer = setInterval(() => {
      void scheduleDrain();
    }, pollIntervalMs);
    pollTimer.unref?.();

    // Immediately recover any pending events left from prior runs.
    await scheduleDrain();
  }

  async function stop() {
    running = false;
    drainQueued = false;

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    await closeChangeStream();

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
        return await processPendingEvents();
      } finally {
        running = wasRunning;
      }
    },
    getStatus: () => ({
      workerId,
      running,
      changeStreamActive,
    }),
  };
}
