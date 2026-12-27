import { describe, expect, it, vi } from 'vitest';
import { createAIJobReconciliationRunner } from '../src/services/aiJobReconciliation.js';
import { createSettlementRecoveryRunner } from '../src/services/predictionService.js';
import {
  acquireDistributedLock,
  releaseDistributedLock,
  renewDistributedLock,
  startLockRenewal,
} from '../src/utils/distributedJobLock.js';

function createFakeRedisStore() {
  const store = new Map();
  const client = {
    isReady: true,
    set: vi.fn(async (key, val, opts) => {
      if (opts?.NX && store.has(key)) return null;
      store.set(key, val);
      return 'OK';
    }),
    eval: vi.fn(async (script, { keys, arguments: args }) => {
      const [key] = keys;
      const [ownerId] = args;
      const current = store.get(key);
      if (script.includes('pexpire')) {
        return current === ownerId ? 1 : 0;
      }
      if (script.includes('del')) {
        if (current === ownerId) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      return 0;
    }),
  };
  return { store, client };
}

describe('Distributed Job Lock Reliability', () => {
  it('resets inFlightPromise and logs error when lock acquisition throws unexpectedly, allowing subsequent runs', async () => {
    let shouldThrow = true;
    const { client: healthyRedis } = createFakeRedisStore();
    const getRedisClient = () => {
      if (shouldThrow) {
        throw new Error('Unexpected Redis client failure');
      }
      return healthyRedis;
    };

    // Reconciliation runner
    const recLogs = [];
    const recFn = vi.fn().mockResolvedValue({
      commentaryMissingDetected: 0,
      commentaryJobsCreated: 0,
    });
    const recRunner = createAIJobReconciliationRunner({
      instanceId: 'lock-throw-rec',
      intervalMs: 0,
      baseRetryDelayMs: 10,
      getRedisClient,
      logger: (level, event, details) => recLogs.push({ level, event, ...details }),
      reconcileFn: recFn,
    });

    const recFail = await recRunner.runOnce('periodic');
    expect(recFail.ok).toBe(false);
    expect(recRunner.getStatus().inFlight).toBe(false);
    expect(recRunner.getStatus().consecutiveFailures).toBe(1);
    expect(recLogs.some((l) => l.event === 'reconciliation_failed')).toBe(true);
    expect(recFn).not.toHaveBeenCalled();

    shouldThrow = false;
    const recOk = await recRunner.runOnce('retry');
    expect(recOk.ok).toBe(true);
    expect(recRunner.getStatus().inFlight).toBe(false);
    expect(recRunner.getStatus().consecutiveFailures).toBe(0);
    expect(recFn).toHaveBeenCalledTimes(1);
    await recRunner.stop();

    // Settlement recovery runner
    shouldThrow = true;
    const settleLogs = [];
    const recoverFn = vi.fn().mockResolvedValue([]);
    const settleRunner = createSettlementRecoveryRunner({
      instanceId: 'lock-throw-settle',
      intervalMs: 0,
      baseRetryDelayMs: 10,
      getRedisClient,
      logger: (level, event, details) => settleLogs.push({ level, event, ...details }),
      recoverFn,
    });

    const settleFail = await settleRunner.runOnce('periodic');
    expect(settleFail.ok).toBe(false);
    expect(settleRunner.getStatus().inFlight).toBe(false);
    expect(settleRunner.getStatus().consecutiveFailures).toBe(1);
    expect(settleLogs.some((l) => l.event === 'recovery_failed')).toBe(true);
    expect(recoverFn).not.toHaveBeenCalled();

    shouldThrow = false;
    const settleOk = await settleRunner.runOnce('retry');
    expect(settleOk.ok).toBe(true);
    expect(settleRunner.getStatus().inFlight).toBe(false);
    expect(settleRunner.getStatus().consecutiveFailures).toBe(0);
    expect(recoverFn).toHaveBeenCalledTimes(1);
    await settleRunner.stop();
  });

  it('renews lock atomically only for the correct owner and fails when ownership changes', async () => {
    const { store, client } = createFakeRedisStore();

    const acquired = await acquireDistributedLock({
      key: 'lock:test:renew',
      ownerId: 'owner-A',
      ttlMs: 200,
      getRedisClient: () => client,
    });
    expect(acquired).toEqual({ acquired: true, mode: 'redis' });

    // Correct owner renews successfully
    expect(
      await renewDistributedLock({
        key: 'lock:test:renew',
        ownerId: 'owner-A',
        mode: 'redis',
        ttlMs: 200,
        getRedisClient: () => client,
      }),
    ).toBe(true);

    // Ownership changes -> renewal fails
    store.set('lock:test:renew', 'owner-B');
    expect(
      await renewDistributedLock({
        key: 'lock:test:renew',
        ownerId: 'owner-A',
        mode: 'redis',
        ttlMs: 200,
        getRedisClient: () => client,
      }),
    ).toBe(false);
  });

  it('never releases another owner lock', async () => {
    const { store, client } = createFakeRedisStore();
    store.set('lock:test:release', 'owner-B');

    expect(
      await releaseDistributedLock({
        key: 'lock:test:release',
        ownerId: 'owner-A',
        mode: 'redis',
        getRedisClient: () => client,
      }),
    ).toBe(false);
    expect(store.get('lock:test:release')).toBe('owner-B');

    expect(
      await releaseDistributedLock({
        key: 'lock:test:release',
        ownerId: 'owner-B',
        mode: 'redis',
        getRedisClient: () => client,
      }),
    ).toBe(true);
    expect(store.has('lock:test:release')).toBe(false);
  });

  it('detects lost lock during execution and avoids releasing the new owner lock', async () => {
    const { store, client } = createFakeRedisStore();
    const logs = [];
    let sawLockLost = false;

    const runner = createAIJobReconciliationRunner({
      instanceId: 'lock-lost-rec',
      lockKey: 'lock:test:lost',
      lockTtlMs: 90,
      lockRenewIntervalMs: 25,
      intervalMs: 0,
      getRedisClient: () => client,
      logger: (level, event, details) => logs.push({ level, event, ...details }),
      reconcileFn: async ({ isLockLost }) => {
        store.set('lock:test:lost', 'other-instance');
        await new Promise((r) => setTimeout(r, 60));
        sawLockLost = isLockLost();
        return { commentaryMissingDetected: 0, commentaryJobsCreated: 0 };
      },
    });

    const res = await runner.runOnce('periodic');
    expect(res.ok).toBe(true);
    expect(res.lockLost).toBe(true);
    expect(sawLockLost).toBe(true);
    expect(logs.some((l) => l.event === 'reconciliation_lock_lost')).toBe(true);
    expect(store.get('lock:test:lost')).toBe('other-instance');
    await runner.stop();
  });

  it('preserves overlap prevention and local-only fallback without unnecessary Redis calls', async () => {
    const unavailableRedis = { isReady: false, set: vi.fn(), eval: vi.fn() };
    const localAcquire = await acquireDistributedLock({
      key: 'lock:test:local',
      ownerId: 'local-1',
      getRedisClient: () => unavailableRedis,
    });
    expect(localAcquire).toEqual({ acquired: true, mode: 'local_only' });

    const localRenewal = startLockRenewal({
      key: 'lock:test:local',
      ownerId: 'local-1',
      mode: localAcquire.mode,
      ttlMs: 60,
      getRedisClient: () => unavailableRedis,
    });
    expect(localRenewal.isLockLost()).toBe(false);
    await localRenewal.stop();
    expect(unavailableRedis.eval).not.toHaveBeenCalled();

    let releaseFirst;
    const runner = createSettlementRecoveryRunner({
      instanceId: 'local-overlap',
      intervalMs: 0,
      getRedisClient: () => unavailableRedis,
      logger: () => {},
      recoverFn: async () => {
        await new Promise((r) => {
          releaseFirst = r;
        });
        return [];
      },
    });

    const first = runner.runOnce('periodic');
    await new Promise((r) => setTimeout(r, 15));
    const second = await runner.runOnce('periodic');
    expect(second).toMatchObject({ ok: false, skipped: true, reason: 'already_running' });

    releaseFirst();
    await first;
    await runner.stop();
  });
});
