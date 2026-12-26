import { getRedisClients } from '../config/redis.js';

export const RENEW_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`.trim();

export const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`.trim();

export function getLeaderLeaseKey(matchId) {
  return `simulator:match:${String(matchId)}:leader`;
}

export function getFencingTokenKey(matchId) {
  return `simulator:match:${String(matchId)}:fencing_token`;
}

export function createLeaderElection({
  matchId,
  instanceId,
  leaseDurationMs = 10_000,
  getRedisClient = () => getRedisClients().pub,
} = {}) {
  if (!matchId) {
    throw new Error('matchId is required for leader election');
  }
  if (!instanceId) {
    throw new Error('instanceId is required for leader election');
  }
  if (!Number.isInteger(leaseDurationMs) || leaseDurationMs < 50) {
    throw new Error('leaseDurationMs must be an integer >= 50');
  }

  const leaseKey = getLeaderLeaseKey(matchId);
  const tokenKey = getFencingTokenKey(matchId);

  function getReadyClient() {
    const client = getRedisClient();
    if (!client || client.isReady === false) {
      return null;
    }
    return client;
  }

  async function release() {
    const client = getReadyClient();
    if (!client) return false;

    const result = await client.eval(RELEASE_LEASE_LUA, {
      keys: [leaseKey],
      arguments: [instanceId],
    });
    return Number(result) === 1;
  }

  async function acquire(minTokenFloor = 0) {
    const client = getReadyClient();
    if (!client) {
      return { acquired: false, fencingToken: null, reason: 'redis_unavailable' };
    }

    const setResult = await client.set(leaseKey, instanceId, {
      NX: true,
      PX: leaseDurationMs,
    });

    if (setResult !== 'OK') {
      return { acquired: false, fencingToken: null, reason: 'lease_held_by_other' };
    }

    try {
      let token = Number(await client.incr(tokenKey));
      if (Number.isFinite(minTokenFloor) && token <= minTokenFloor) {
        const delta = Math.floor(minTokenFloor) - token + 1;
        if (typeof client.incrBy === 'function') {
          token = Number(await client.incrBy(tokenKey, delta));
        } else {
          for (let i = 0; i < delta; i += 1) {
            token = Number(await client.incr(tokenKey));
          }
        }
      }

      return {
        acquired: true,
        fencingToken: token,
        instanceId,
        leaseKey,
      };
    } catch (err) {
      await release().catch(() => {});
      throw err;
    }
  }

  async function renew() {
    const client = getReadyClient();
    if (!client) return false;

    const result = await client.eval(RENEW_LEASE_LUA, {
      keys: [leaseKey],
      arguments: [instanceId, String(leaseDurationMs)],
    });
    return Number(result) === 1;
  }

  async function isOwner() {
    const client = getReadyClient();
    if (!client) return false;

    const holder = await client.get(leaseKey);
    return holder === instanceId;
  }

  return {
    leaseKey,
    tokenKey,
    instanceId,
    leaseDurationMs,
    acquire,
    renew,
    release,
    isOwner,
  };
}
