import crypto from 'node:crypto';
import { z } from 'zod';
import { OUTBOX_EVENT_TYPES } from '../models/Outbox.js';

export function getMatchChannel(matchId) {
  return `match:${String(matchId)}:events`;
}

export function parseMatchChannel(channel) {
  if (typeof channel !== 'string') return null;
  const match = /^match:([a-fA-F0-9]{24}):events$/.exec(channel);
  return match ? match[1] : null;
}

export function buildDeliveryOutboxEvent({ ball, match, matchUpdate }) {
  const ballId = ball._id ? ball._id.toString() : String(ball.id);
  const matchId = ball.matchId?._id ? ball.matchId._id.toString() : String(ball.matchId);
  const timestamp =
    ball.timestamp instanceof Date ? ball.timestamp.toISOString() : new Date(ball.timestamp).toISOString();

  return {
    eventId: crypto.randomUUID(),
    eventType: 'DELIVERY_RECORDED',
    matchId: ball.matchId,
    seq: ball.seq,
    status: 'pending',
    createdAt: new Date(),
    publishedAt: null,
    retryCount: 0,
    lastError: null,
    lockedBy: null,
    lockedUntil: null,
    nextAttemptAt: new Date(),
    payload: {
      ball: {
        id: ballId,
        matchId,
        innings: ball.innings,
        seq: ball.seq,
        over: ball.over,
        ballNumber: ball.ballNumber,
        batter: ball.batter,
        nonStriker: ball.nonStriker,
        bowler: ball.bowler,
        batterRuns: ball.batterRuns,
        extras: {
          wide: ball.extras.wide,
          noBall: ball.extras.noBall,
          bye: ball.extras.bye,
          legBye: ball.extras.legBye,
          total: ball.extras.total,
        },
        totalRuns: ball.totalRuns,
        isLegal: ball.isLegal,
        deliveryType: ball.deliveryType,
        wicket: {
          isWicket: Boolean(ball.wicket?.isWicket),
          kind: ball.wicket?.kind ?? null,
          dismissedBatter: ball.wicket?.dismissedBatter ?? null,
          newBatter: ball.wicket?.newBatter ?? null,
        },
        timestamp,
      },
      scoreboard: {
        matchId,
        cycleNumber: match.cycleNumber ?? 1,
        teamA: match.teamA,
        teamB: match.teamB,
        oversLimit: match.oversLimit,
        status: matchUpdate.status,
        currentInnings: match.currentInnings,
        battingTeam: match.battingTeam,
        bowlingTeam: match.bowlingTeam,
        totalRuns: matchUpdate.totalRuns,
        wickets: matchUpdate.wickets,
        legalBalls: matchUpdate.legalBalls,
        currentOver: matchUpdate.currentOver,
        ballInOver: matchUpdate.ballInOver,
        overs: `${matchUpdate.currentOver}.${matchUpdate.ballInOver}`,
        striker: matchUpdate.striker,
        nonStriker: matchUpdate.nonStriker,
        lastSeq: matchUpdate.lastSeq,
        target: matchUpdate.target ?? null,
        winner: matchUpdate.winner ?? null,
        result: matchUpdate.result ?? null,
      },
    },
  };
}

export function buildOutboxEvent({ eventType, matchId, seq, payload }) {
  return {
    eventId: crypto.randomUUID(),
    eventType,
    matchId,
    seq,
    status: 'pending',
    createdAt: new Date(),
    publishedAt: null,
    retryCount: 0,
    lastError: null,
    lockedBy: null,
    lockedUntil: null,
    nextAttemptAt: new Date(),
    payload,
  };
}

export function buildPredictionLockedOutboxEvent({ matchId, cycleNumber, innings, over, seq }) {
  return buildOutboxEvent({
    eventType: 'PREDICTION_LOCKED',
    matchId,
    seq,
    payload: {
      matchId: String(matchId),
      cycleNumber,
      innings,
      over,
    },
  });
}

export function buildOverCompletedOutboxEvent({
  matchId,
  cycleNumber,
  innings,
  over,
  seq,
  actualRuns,
  actualBucket,
}) {
  return buildOutboxEvent({
    eventType: 'OVER_COMPLETED',
    matchId,
    seq,
    payload: {
      matchId: String(matchId),
      cycleNumber,
      innings,
      over,
      actualRuns,
      actualBucket,
    },
  });
}

export function buildPredictionSettledOutboxEvent({
  matchId,
  cycleNumber,
  innings,
  over,
  seq,
  actualRuns,
  actualBucket,
  settledCount,
}) {
  return buildOutboxEvent({
    eventType: 'PREDICTION_SETTLED',
    matchId,
    seq,
    payload: {
      matchId: String(matchId),
      cycleNumber,
      innings,
      over,
      actualRuns,
      actualBucket,
      settledCount,
    },
  });
}

export function buildLeaderboardUpdatedOutboxEvent({
  matchId,
  cycleNumber,
  innings,
  over,
  seq,
  topEntries = [],
}) {
  return buildOutboxEvent({
    eventType: 'LEADERBOARD_UPDATED',
    matchId,
    seq,
    payload: {
      matchId: String(matchId),
      cycleNumber,
      innings,
      over,
      topEntries,
    },
  });
}

export function buildChatMessageOutboxEvent({ chatMessage, user }) {
  const matchId = chatMessage.matchId?._id
    ? chatMessage.matchId._id.toString()
    : String(chatMessage.matchId);
  const createdAtIso =
    chatMessage.createdAt instanceof Date
      ? chatMessage.createdAt.toISOString()
      : new Date(chatMessage.createdAt).toISOString();

  return {
    eventId: crypto.randomUUID(),
    eventType: 'CHAT_MESSAGE_CREATED',
    matchId: chatMessage.matchId,
    seq: null,
    status: 'pending',
    createdAt: new Date(),
    publishedAt: null,
    retryCount: 0,
    lastError: null,
    lockedBy: null,
    lockedUntil: null,
    nextAttemptAt: new Date(),
    payload: {
      id: chatMessage._id ? chatMessage._id.toString() : String(chatMessage.id),
      messageId: chatMessage.messageId,
      matchId,
      text: chatMessage.text,
      status: chatMessage.status,
      createdAt: createdAtIso,
      user: {
        id: String(user.id),
        name: user.name || 'Fan',
      },
    },
  };
}

export function buildAICommentaryOutboxEvent({ commentary }) {
  const matchId = commentary.matchId?._id
    ? commentary.matchId._id.toString()
    : String(commentary.matchId);
  const createdAtIso =
    commentary.createdAt instanceof Date
      ? commentary.createdAt.toISOString()
      : new Date(commentary.createdAt).toISOString();

  return {
    eventId: crypto.randomUUID(),
    eventType: 'AI_COMMENTARY_GENERATED',
    matchId: commentary.matchId,
    seq: commentary.seq,
    status: 'pending',
    createdAt: new Date(),
    publishedAt: null,
    retryCount: 0,
    lastError: null,
    lockedBy: null,
    lockedUntil: null,
    nextAttemptAt: new Date(),
    payload: {
      id: commentary._id ? commentary._id.toString() : String(commentary.id),
      matchId,
      cycleNumber: commentary.cycleNumber,
      innings: commentary.innings,
      seq: commentary.seq,
      text: commentary.text,
      status: commentary.status,
      createdAt: createdAtIso,
    },
  };
}

export function buildAIInningsSummaryOutboxEvent({ summary }) {
  const matchId = summary.matchId?._id
    ? summary.matchId._id.toString()
    : String(summary.matchId);
  const createdAtIso =
    summary.createdAt instanceof Date
      ? summary.createdAt.toISOString()
      : new Date(summary.createdAt).toISOString();

  return {
    eventId: crypto.randomUUID(),
    eventType: 'AI_INNINGS_SUMMARY_GENERATED',
    matchId: summary.matchId,
    seq: null,
    status: 'pending',
    createdAt: new Date(),
    publishedAt: null,
    retryCount: 0,
    lastError: null,
    lockedBy: null,
    lockedUntil: null,
    nextAttemptAt: new Date(),
    payload: {
      id: summary._id ? summary._id.toString() : String(summary.id),
      matchId,
      cycleNumber: summary.cycleNumber,
      innings: summary.innings,
      overview: summary.overview,
      finalScore: summary.finalScore,
      wickets: summary.wickets,
      overs: summary.overs,
      battingContributions: summary.battingContributions ?? [],
      bowlingContributions: summary.bowlingContributions ?? [],
      highlights: summary.highlights,
      status: summary.status,
      createdAt: createdAtIso,
    },
  };
}

export function buildEventEnvelope(outboxEvent) {
  const createdAt =
    outboxEvent.createdAt instanceof Date
      ? outboxEvent.createdAt.toISOString()
      : new Date(outboxEvent.createdAt || Date.now()).toISOString();

  const envelope = {
    eventId: outboxEvent.eventId,
    eventType: outboxEvent.eventType,
    matchId: outboxEvent.matchId?.toString
      ? outboxEvent.matchId.toString()
      : String(outboxEvent.matchId),
    timestamp: createdAt,
    payload: outboxEvent.payload,
  };

  if (typeof outboxEvent.seq === 'number') {
    envelope.seq = outboxEvent.seq;
  }

  return envelope;
}

const deliveryPayloadSchema = z.object({
  ball: z
    .object({
      id: z.string().min(1),
      matchId: z.string().min(1),
      seq: z.number().int().min(1),
      totalRuns: z.number().int().min(0),
      isLegal: z.boolean(),
      deliveryType: z.string().min(1),
    })
    .passthrough(),
  scoreboard: z
    .object({
      matchId: z.string().min(1),
      totalRuns: z.number().int().min(0),
      wickets: z.number().int().min(0).max(10),
      legalBalls: z.number().int().min(0),
      lastSeq: z.number().int().min(1),
      status: z.string().min(1),
    })
    .passthrough(),
});

const baseEventFields = {
  eventId: z.string().trim().min(1, 'eventId is required'),
  matchId: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, 'matchId must be a valid ObjectId'),
  seq: z.number().int().min(1, 'seq must be a positive integer'),
  timestamp: z.string().trim().min(1, 'timestamp is required'),
};

export const publishedEventSchema = z.discriminatedUnion('eventType', [
  z.object({
    ...baseEventFields,
    eventType: z.literal('DELIVERY_RECORDED'),
    payload: deliveryPayloadSchema,
  }),
  z.object({
    ...baseEventFields,
    eventType: z.literal('PREDICTION_LOCKED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        over: z.number().int().min(1),
      })
      .passthrough(),
  }),
  z.object({
    ...baseEventFields,
    eventType: z.literal('OVER_COMPLETED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        over: z.number().int().min(1),
        actualRuns: z.number().int().min(0),
        actualBucket: z.number().int().min(0).max(2),
      })
      .passthrough(),
  }),
  z.object({
    ...baseEventFields,
    eventType: z.literal('PREDICTION_SETTLED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        over: z.number().int().min(1),
        actualRuns: z.number().int().min(0),
        actualBucket: z.number().int().min(0).max(2),
        settledCount: z.number().int().min(0),
      })
      .passthrough(),
  }),
  z.object({
    ...baseEventFields,
    eventType: z.literal('LEADERBOARD_UPDATED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        over: z.number().int().min(1),
        topEntries: z.array(z.record(z.string(), z.unknown())).optional(),
      })
      .passthrough(),
  }),
  z.object({
    eventId: z.string().trim().min(1, 'eventId is required'),
    matchId: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{24}$/, 'matchId must be a valid ObjectId'),
    timestamp: z.string().trim().min(1, 'timestamp is required'),
    eventType: z.literal('CHAT_MESSAGE_CREATED'),
    payload: z
      .object({
        messageId: z.string().trim().min(1),
        matchId: z.string().trim().min(1),
        text: z.string().min(1),
        status: z.literal('accepted'),
        createdAt: z.string().min(1),
        user: z.object({
          id: z.string().min(1),
          name: z.string().min(1),
        }),
      })
      .passthrough(),
  }),
  z.object({
    ...baseEventFields,
    eventType: z.literal('AI_COMMENTARY_GENERATED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        seq: z.number().int().min(1),
        text: z.string().min(1),
        status: z.literal('ready'),
      })
      .passthrough(),
  }),
  z.object({
    eventId: z.string().trim().min(1, 'eventId is required'),
    matchId: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{24}$/, 'matchId must be a valid ObjectId'),
    timestamp: z.string().trim().min(1, 'timestamp is required'),
    eventType: z.literal('AI_INNINGS_SUMMARY_GENERATED'),
    payload: z
      .object({
        matchId: z.string().min(1),
        cycleNumber: z.number().int().min(1),
        innings: z.number().int().min(1).max(2),
        overview: z.string().min(1),
        finalScore: z.number().int().min(0),
        wickets: z.number().int().min(0).max(10),
        highlights: z.array(z.string().min(1)).length(3),
        status: z.literal('ready'),
      })
      .passthrough(),
  }),
]);

export function parseAndValidateEventMessage(rawMessage) {
  let parsedJson;
  if (typeof rawMessage === 'string') {
    try {
      parsedJson = JSON.parse(rawMessage);
    } catch (err) {
      return { valid: false, error: new Error(`Invalid event JSON: ${err.message}`) };
    }
  } else if (rawMessage && typeof rawMessage === 'object') {
    parsedJson = rawMessage;
  } else {
    return { valid: false, error: new Error('Event payload must be a JSON string or object') };
  }

  const result = publishedEventSchema.safeParse(parsedJson);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'event'}: ${issue.message}`)
      .join('; ');
    return { valid: false, error: new Error(`Invalid event schema: ${details}`) };
  }

  return { valid: true, event: result.data };
}
