import { checkDBHealth } from '../config/db.js';
import { checkRedisHealth } from '../config/redis.js';

export function createHealthController(dependencies = {}) {
  const isDbHealthy = dependencies.checkDBHealth ?? checkDBHealth;
  const isRedisHealthy = dependencies.checkRedisHealth ?? checkRedisHealth;

  return async function getHealth(_req, res, next) {
    try {
      const [dbUp, redisUp] = await Promise.all([isDbHealthy(), isRedisHealthy()]);

      if (dbUp && redisUp) {
        return res.status(200).json({ status: 'ok' });
      }

      return res.status(503).json({
        status: 'degraded',
        dependencies: {
          mongodb: dbUp ? 'up' : 'down',
          redis: redisUp ? 'up' : 'down',
        },
      });
    } catch (err) {
      return next(err);
    }
  };
}
