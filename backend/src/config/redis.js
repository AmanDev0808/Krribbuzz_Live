import { createClient } from 'redis';
import { redactUri } from './env.js';

let redisPubClient = null;
let redisSubClient = null;
let isShuttingDown = false;

function createRedisClient(redisUrl, role) {
  let hasConnected = false;

  const client = createClient({
    url: redisUrl,
    socket: {
      connectTimeout: 3000,
      reconnectStrategy(retries) {
        if (isShuttingDown) {
          return false;
        }
        if (!hasConnected && retries >= 1) {
          return new Error(`Redis ${role} initial connection failed after retries`);
        }
        return Math.min(100 * 2 ** retries, 3000);
      },
    },
  });

  client.on('ready', () => {
    hasConnected = true;
    console.log(`[Redis:${role}] Ready (${redactUri(redisUrl)})`);
  });

  client.on('reconnecting', () => {
    if (!isShuttingDown) {
      console.warn(`[Redis:${role}] Reconnecting...`);
    }
  });

  client.on('error', (err) => {
    console.error(`[Redis:${role}] Error: ${err.message}`);
  });

  client.on('end', () => {
    console.log(`[Redis:${role}] Connection closed`);
  });

  return client;
}

async function safeCloseClient(client) {
  if (!client || !client.isOpen) return;

  if (client.isReady) {
    try {
      await Promise.race([
        client.quit(),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      return;
    } catch {
      // Fall through to force close
    }
  }

  if (typeof client.destroy === 'function') {
    client.destroy();
  } else if (typeof client.disconnect === 'function') {
    await client.disconnect().catch(() => {});
  }
}

export async function connectRedis(redisUrl) {
  if (!redisUrl) {
    throw new Error('Redis connection failed: REDIS_URL is missing');
  }

  isShuttingDown = false;
  const pub = createRedisClient(redisUrl, 'pub');
  const sub = createRedisClient(redisUrl, 'sub');

  try {
    await Promise.all([pub.connect(), sub.connect()]);
    redisPubClient = pub;
    redisSubClient = sub;
    return { pub: redisPubClient, sub: redisSubClient };
  } catch (err) {
    isShuttingDown = true;
    await Promise.allSettled([safeCloseClient(pub), safeCloseClient(sub)]);
    redisPubClient = null;
    redisSubClient = null;
    throw new Error(`Redis connection failed (${redactUri(redisUrl)}): ${err.message}`);
  }
}

export async function disconnectRedis() {
  isShuttingDown = true;
  const clients = [redisPubClient, redisSubClient].filter(Boolean);
  redisPubClient = null;
  redisSubClient = null;

  await Promise.allSettled(clients.map(safeCloseClient));
}

export function getRedisClients() {
  return {
    pub: redisPubClient,
    sub: redisSubClient,
  };
}

export async function checkRedisHealth() {
  if (!redisPubClient?.isReady || !redisSubClient?.isReady) {
    return false;
  }

  try {
    await redisPubClient.ping();
    return true;
  } catch {
    return false;
  }
}
