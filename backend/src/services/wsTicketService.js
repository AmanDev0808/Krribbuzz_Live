import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getJwtConfig } from '../config/env.js';
import { getRedisClients } from '../config/redis.js';
import { USER_ROLES } from '../models/User.js';
import { AppError } from '../utils/AppError.js';

const DEFAULT_TICKET_TTL_SECONDS = 30;
const usedTicketExpirations = new Map();

function pruneExpiredUsedTickets(nowMs = Date.now()) {
  for (const [jti, expiresAt] of usedTicketExpirations.entries()) {
    if (expiresAt <= nowMs) {
      usedTicketExpirations.delete(jti);
    }
  }
}

export function clearUsedWebSocketTickets() {
  usedTicketExpirations.clear();
}

export function issueWebSocketTicket(user, options = {}) {
  if (!user || typeof user.id !== 'string' || !USER_ROLES.includes(user.role)) {
    throw AppError.unauthorized('Authenticated user is required to issue WebSocket ticket');
  }

  const { jwtSecret } = getJwtConfig();
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
  const jti = crypto.randomUUID();

  const ticket = jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
      purpose: 'ws_ticket',
      jti,
    },
    jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: ttlSeconds,
    },
  );

  return {
    ticket,
    expiresInSeconds: ttlSeconds,
  };
}

export async function verifyAndConsumeWebSocketTicket(ticket, options = {}) {
  if (!ticket || typeof ticket !== 'string' || !ticket.trim()) {
    throw AppError.unauthorized('WebSocket ticket is required', 'UNAUTHORIZED');
  }

  const { jwtSecret } = getJwtConfig();

  let decoded;
  try {
    decoded = jwt.verify(ticket.trim(), jwtSecret, {
      algorithms: ['HS256'],
    });
  } catch (err) {
    if (err?.name === 'TokenExpiredError') {
      throw AppError.unauthorized('WebSocket ticket has expired', 'TICKET_EXPIRED');
    }
    throw AppError.unauthorized('Invalid WebSocket ticket', 'INVALID_WS_TICKET');
  }

  if (
    !decoded ||
    typeof decoded !== 'object' ||
    decoded.purpose !== 'ws_ticket' ||
    typeof decoded.jti !== 'string' ||
    typeof decoded.sub !== 'string' ||
    !USER_ROLES.includes(decoded.role)
  ) {
    throw AppError.unauthorized(
      'Invalid WebSocket ticket (long-lived access tokens are not permitted in query parameters)',
      'INVALID_WS_TICKET',
    );
  }

  const nowMs = Date.now();
  const expiresAtMs = typeof decoded.exp === 'number' ? decoded.exp * 1000 : nowMs + 30_000;
  const remainingSeconds = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));

  pruneExpiredUsedTickets(nowMs);

  if (usedTicketExpirations.has(decoded.jti)) {
    throw AppError.unauthorized('WebSocket ticket has already been used', 'TICKET_ALREADY_USED');
  }

  const redisClient = options.redisClient ?? getRedisClients().pub;
  if (redisClient && redisClient.isReady && typeof redisClient.set === 'function') {
    const key = `ws:ticket:used:${decoded.jti}`;
    const result = await redisClient.set(key, '1', { NX: true, EX: remainingSeconds });
    if (result === null) {
      throw AppError.unauthorized('WebSocket ticket has already been used', 'TICKET_ALREADY_USED');
    }
  }

  usedTicketExpirations.set(decoded.jti, expiresAtMs);

  return {
    id: decoded.sub,
    role: decoded.role,
    email: typeof decoded.email === 'string' ? decoded.email : undefined,
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
}
