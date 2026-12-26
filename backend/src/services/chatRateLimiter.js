import crypto from 'node:crypto';
import { getRedisClients } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';

export const DEFAULT_CHAT_RATE_LIMIT = 5;
export const DEFAULT_CHAT_RATE_WINDOW_MS = 10_000;

/**
 * Atomic rolling sliding-window rate limiter using a Redis Sorted Set.
 * KEYS[1]: rate limit key (chat:ratelimit:<userId>)
 * ARGV[1]: current timestamp in ms
 * ARGV[2]: window duration in ms (10000)
 * ARGV[3]: maximum allowed requests (5)
 * ARGV[4]: unique request member id
 *
 * Returns { allowed (1|0), currentCount, retryAfterMs }.
 */
export const SLIDING_WINDOW_RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)

if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryAfterMs = window
  if oldest[2] then
    retryAfterMs = math.max(1, math.floor(tonumber(oldest[2]) + window - now))
  end
  return {0, count, retryAfterMs}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, count + 1, 0}
`.trim();

export function getChatRateLimitKey(userId) {
  return `chat:ratelimit:${String(userId)}`;
}

export function createChatRateLimiter(options = {}) {
  const limit = options.limit ?? DEFAULT_CHAT_RATE_LIMIT;
  const windowMs = options.windowMs ?? DEFAULT_CHAT_RATE_WINDOW_MS;
  const getRedisClient = options.getRedisClient ?? (() => getRedisClients().pub);
  const nowFn = options.now ?? (() => Date.now());

  async function checkAndConsume(userId) {
    const client = getRedisClient();
    if (!client || client.isReady === false || typeof client.eval !== 'function') {
      // Fail closed when Redis is unavailable so unlimited spam cannot bypass rate limiting.
      throw new AppError(
        'Chat rate limiter is temporarily unavailable; please try again shortly',
        503,
        'RATE_LIMIT_UNAVAILABLE',
      );
    }

    const key = getChatRateLimitKey(userId);
    const now = nowFn();
    const member = `${now}-${crypto.randomUUID()}`;

    let rawResult;
    try {
      rawResult = await client.eval(SLIDING_WINDOW_RATE_LIMIT_LUA, {
        keys: [key],
        arguments: [String(now), String(windowMs), String(limit), member],
      });
    } catch {
      throw new AppError(
        'Chat rate limiter is temporarily unavailable; please try again shortly',
        503,
        'RATE_LIMIT_UNAVAILABLE',
      );
    }

    const allowed = Number(rawResult?.[0]) === 1;
    const count = Number(rawResult?.[1] ?? 0);
    const retryAfterMs = Number(rawResult?.[2] ?? 0);

    if (!allowed) {
      throw new AppError(
        `Rate limit exceeded. Maximum ${limit} messages per ${windowMs / 1000} seconds.`,
        429,
        'RATE_LIMIT_EXCEEDED',
        { retryAfterMs },
      );
    }

    return {
      allowed: true,
      count,
      limit,
      windowMs,
    };
  }

  return {
    limit,
    windowMs,
    checkAndConsume,
  };
}
