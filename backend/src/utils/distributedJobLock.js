import { getRedisClients } from '../config/redis.js';

const SAFE_RELEASE_LOCK_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`.trim();

const SAFE_RENEW_LOCK_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
else
  return 0
end
`.trim();

/**
 * Acquires a best-effort Redis distributed lock with TTL (SET NX PX).
 * If Redis is unavailable or not ready (e.g., isolated unit tests), falls back
 * gracefully to local-only execution guarded by the runner's in-flight flag.
 */
export async function acquireDistributedLock({
  key,
  ownerId,
  ttlMs = 30_000,
  getRedisClient = () => getRedisClients().pub,
}) {
  const client = typeof getRedisClient === 'function' ? getRedisClient() : null;
  if (!client || client.isReady !== true || typeof client.set !== 'function') {
    return { acquired: true, mode: 'local_only' };
  }

  try {
    const result = await client.set(key, ownerId, { NX: true, PX: ttlMs });
    if (result === 'OK') {
      return { acquired: true, mode: 'redis' };
    }
    return { acquired: false, mode: 'redis' };
  } catch {
    return { acquired: true, mode: 'local_only' };
  }
}

/**
 * Safely releases a Redis lock only if still owned by ownerId (atomic Lua compare-and-delete).
 */
export async function releaseDistributedLock({
  key,
  ownerId,
  mode,
  getRedisClient = () => getRedisClients().pub,
}) {
  if (mode !== 'redis') return false;

  const client = typeof getRedisClient === 'function' ? getRedisClient() : null;
  if (!client || client.isReady !== true || typeof client.eval !== 'function') {
    return false;
  }

  try {
    const res = await client.eval(SAFE_RELEASE_LOCK_LUA, {
      keys: [key],
      arguments: [ownerId],
    });
    return Number(res) === 1;
  } catch {
    return false;
  }
}

/**
 * Safely renews a Redis lock TTL only if still owned by ownerId (atomic Lua compare-and-pexpire).
 * Returns true if the lock was renewed (or in local_only mode); false if ownership was lost or Redis failed.
 */
export async function renewDistributedLock({
  key,
  ownerId,
  mode,
  ttlMs = 30_000,
  getRedisClient = () => getRedisClients().pub,
}) {
  if (mode !== 'redis') return true;

  const client = typeof getRedisClient === 'function' ? getRedisClient() : null;
  if (!client || client.isReady !== true || typeof client.eval !== 'function') {
    return false;
  }

  try {
    const res = await client.eval(SAFE_RENEW_LOCK_LUA, {
      keys: [key],
      arguments: [ownerId, String(ttlMs)],
    });
    return Number(res) === 1;
  } catch {
    return false;
  }
}

/**
 * Periodically renews an acquired Redis lock at 1/3 of its TTL using chained setTimeout.
 * Does nothing in local_only mode to avoid unnecessary Redis requests.
 */
export function startLockRenewal({
  key,
  ownerId,
  mode,
  ttlMs = 30_000,
  renewIntervalMs,
  getRedisClient = () => getRedisClients().pub,
  onLockLost,
}) {
  let stopped = false;
  let lockLost = false;
  let timer = null;
  let inFlightRenewal = null;

  if (mode !== 'redis' || ttlMs <= 0) {
    return {
      stop: async () => {},
      isLockLost: () => false,
    };
  }

  const interval =
    renewIntervalMs !== undefined
      ? Math.max(10, renewIntervalMs)
      : Math.max(10, Math.floor(ttlMs / 3));

  function scheduleNext() {
    if (stopped || lockLost) return;
    timer = setTimeout(() => {
      timer = null;
      inFlightRenewal = (async () => {
        const renewed = await renewDistributedLock({
          key,
          ownerId,
          mode,
          ttlMs,
          getRedisClient,
        });
        if (!renewed) {
          lockLost = true;
          stopped = true;
          onLockLost?.();
          return;
        }
        scheduleNext();
      })().finally(() => {
        inFlightRenewal = null;
      });
    }, interval);
    timer.unref?.();
  }

  scheduleNext();

  return {
    stop: async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlightRenewal) {
        await inFlightRenewal;
      }
    },
    isLockLost: () => lockLost,
  };
}
