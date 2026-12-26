import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { ChatMessage } from '../models/ChatMessage.js';
import { Match } from '../models/Match.js';
import { Outbox } from '../models/Outbox.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { createChatRateLimiter } from './chatRateLimiter.js';
import { buildChatMessageOutboxEvent } from './eventContracts.js';
import { createModerationService } from './moderationService.js';

const DEFAULT_PAGE_LIMIT = 30;
const MAX_PAGE_LIMIT = 100;

let defaultRateLimiter = null;
let defaultModerationService = null;

function getDefaultRateLimiter() {
  if (!defaultRateLimiter) {
    defaultRateLimiter = createChatRateLimiter();
  }
  return defaultRateLimiter;
}

function getDefaultModerationService() {
  if (!defaultModerationService) {
    defaultModerationService = createModerationService();
  }
  return defaultModerationService;
}

export function configureChatDefaults({ rateLimiter, moderationService } = {}) {
  if (rateLimiter) defaultRateLimiter = rateLimiter;
  if (moderationService) defaultModerationService = moderationService;
}

export function resetChatDefaults() {
  defaultRateLimiter = null;
  defaultModerationService = null;
}

function isTransactionsUnsupportedError(err) {
  if (!err) return false;
  const message = String(err.message || '');
  return (
    err.code === 20 ||
    err.codeName === 'IllegalOperation' ||
    /Transaction numbers are only allowed on a replica set/i.test(message) ||
    /does not support retryable writes/i.test(message) ||
    /Sessions are not supported/i.test(message) ||
    /transactions are not supported/i.test(message)
  );
}

function ensureValidObjectId(id, label = 'match id') {
  if (!mongoose.isValidObjectId(id)) {
    throw AppError.badRequest(`Invalid ${label}`);
  }
}

export function encodeChatCursor(doc) {
  const createdAt =
    doc.createdAt instanceof Date ? doc.createdAt.toISOString() : new Date(doc.createdAt).toISOString();
  const id = doc._id ? doc._id.toString() : String(doc.id);
  return Buffer.from(JSON.stringify({ createdAt, id }), 'utf8').toString('base64url');
}

export function decodeChatCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor.trim()) {
    throw AppError.badRequest('Invalid chat pagination cursor');
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor.trim(), 'base64url').toString('utf8'));
  } catch {
    throw AppError.badRequest('Invalid chat pagination cursor');
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.createdAt !== 'string' ||
    typeof parsed.id !== 'string' ||
    !mongoose.isValidObjectId(parsed.id)
  ) {
    throw AppError.badRequest('Invalid chat pagination cursor');
  }

  const date = new Date(parsed.createdAt);
  if (Number.isNaN(date.getTime())) {
    throw AppError.badRequest('Invalid chat pagination cursor');
  }

  return {
    createdAt: date,
    id: new mongoose.Types.ObjectId(parsed.id),
  };
}

function formatPublicChatMessage(chatDoc, userName) {
  return {
    id: chatDoc._id ? chatDoc._id.toString() : String(chatDoc.id),
    messageId: chatDoc.messageId,
    matchId: chatDoc.matchId?.toString ? chatDoc.matchId.toString() : String(chatDoc.matchId),
    text: chatDoc.text,
    status: chatDoc.status,
    createdAt:
      chatDoc.createdAt instanceof Date
        ? chatDoc.createdAt.toISOString()
        : new Date(chatDoc.createdAt).toISOString(),
    user: {
      id: chatDoc.userId?.toString ? chatDoc.userId.toString() : String(chatDoc.userId),
      name: userName || 'Fan',
    },
  };
}

async function persistMessageAndOutbox({
  matchId,
  user,
  text,
  session,
  ChatMessageModel,
  OutboxModel,
  onMessageSaved,
}) {
  const messageDoc = {
    messageId: crypto.randomUUID(),
    matchId,
    userId: user.id,
    text,
    status: 'accepted',
    createdAt: new Date(),
  };

  const savedMessage = session
    ? (await ChatMessageModel.create([messageDoc], { session }))[0]
    : await ChatMessageModel.create(messageDoc);

  onMessageSaved?.(savedMessage);

  const outboxDoc = buildChatMessageOutboxEvent({
    chatMessage: savedMessage,
    user: {
      id: user.id,
      name: user.name || 'Fan',
    },
  });

  const savedOutbox = session
    ? (await OutboxModel.create([outboxDoc], { session }))[0]
    : await OutboxModel.create(outboxDoc);

  return {
    chatMessage: savedMessage,
    outboxEvent: savedOutbox,
    publicMessage: formatPublicChatMessage(savedMessage, user.name),
    persistenceMode: session ? 'transaction' : 'standalone_compensated',
  };
}

export async function submitChatMessage(matchId, user, { text }, deps = {}) {
  ensureValidObjectId(matchId, 'match id');

  const MatchModel = deps.MatchModel ?? Match;
  const ChatMessageModel = deps.ChatMessageModel ?? ChatMessage;
  const OutboxModel = deps.OutboxModel ?? Outbox;
  const rateLimiter = deps.rateLimiter ?? getDefaultRateLimiter();
  const moderationService = deps.moderationService ?? getDefaultModerationService();

  const matchExists = await MatchModel.exists({ _id: matchId });
  if (!matchExists) {
    throw AppError.notFound('Match not found');
  }

  // 1. Distributed rolling-window rate limit (fail closed if Redis unavailable)
  await rateLimiter.checkAndConsume(user.id);

  // 2. Content moderation (fail closed if provider fails or times out; 422 if disallowed)
  const cleanText = text.trim();
  await moderationService.evaluateMessage(cleanText);

  // 3. Persist accepted message + Outbox event atomically (with standalone compensation fallback)
  let useStandalone = deps.forceStandalone === true;

  if (!useStandalone) {
    const session = await mongoose.startSession();
    try {
      let outcome = null;
      await session.withTransaction(async () => {
        outcome = await persistMessageAndOutbox({
          matchId,
          user,
          text: cleanText,
          session,
          ChatMessageModel,
          OutboxModel,
        });
      });
      return outcome;
    } catch (err) {
      if (!isTransactionsUnsupportedError(err)) {
        throw err;
      }
      useStandalone = true;
    } finally {
      await session.endSession();
    }
  }

  let savedMessageId = null;
  try {
    return await persistMessageAndOutbox({
      matchId,
      user,
      text: cleanText,
      session: null,
      ChatMessageModel,
      OutboxModel,
      onMessageSaved(saved) {
        savedMessageId = saved._id;
      },
    });
  } catch (err) {
    if (savedMessageId) {
      await ChatMessageModel.deleteOne({ _id: savedMessageId }).catch(() => {});
    }
    throw err;
  }
}

export async function getChatHistory(matchId, { cursor, limit = DEFAULT_PAGE_LIMIT } = {}) {
  ensureValidObjectId(matchId, 'match id');

  const matchExists = await Match.exists({ _id: matchId });
  if (!matchExists) {
    throw AppError.notFound('Match not found');
  }

  const pageSize = Math.min(Math.max(1, Number(limit) || DEFAULT_PAGE_LIMIT), MAX_PAGE_LIMIT);
  const query = { matchId: new mongoose.Types.ObjectId(String(matchId)), status: 'accepted' };

  if (cursor !== undefined) {
    const decoded = decodeChatCursor(cursor);
    query.$or = [
      { createdAt: { $gt: decoded.createdAt } },
      { createdAt: decoded.createdAt, _id: { $gt: decoded.id } },
    ];
  }

  const rows = await ChatMessage.find(query)
    .sort({ createdAt: 1, _id: 1 })
    .limit(pageSize + 1)
    .lean();

  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;

  const userIds = [...new Set(pageRows.map((r) => r.userId.toString()))];
  const users =
    userIds.length > 0
      ? await User.find({ _id: { $in: userIds } })
          .select('name')
          .lean()
      : [];
  const nameById = new Map(users.map((u) => [u._id.toString(), u.name]));

  const messages = pageRows.map((row) =>
    formatPublicChatMessage(row, nameById.get(row.userId.toString()) || 'Fan'),
  );

  const nextCursor =
    hasMore && pageRows.length > 0 ? encodeChatCursor(pageRows[pageRows.length - 1]) : null;

  return {
    messages,
    hasMore,
    nextCursor,
  };
}
