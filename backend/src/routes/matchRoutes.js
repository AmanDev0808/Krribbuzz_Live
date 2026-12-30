import { Router } from 'express';
import { z } from 'zod';
import {
  askMatchHandler,
  createMatchHandler,
  createSimulateMatchHandler,
  getChatHistoryHandler,
  getCommentaryHandler,
  getLeaderboardHandler,
  getMatchBallsHandler,
  getMatchHandler,
  getMyPredictionsHandler,
  getSummaryHandler,
  listMatchesHandler,
  recordDeliveryHandler,
  startSecondInningsHandler,
  submitChatMessageHandler,
  submitPredictionHandler,
} from '../controllers/matchController.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorizeRoles } from '../middleware/authorizeRoles.js';
import { validate } from '../middleware/validate.js';
import { DELIVERY_TYPES, WICKET_KINDS } from '../models/Ball.js';
import { CHAT_MAX_LENGTH } from '../models/ChatMessage.js';
import { MATCH_STATUSES } from '../models/Match.js';

const matchIdParamsSchema = z.object({
  id: z
    .string({ error: 'Match id is required' })
    .trim()
    .refine(
      (val) => val === 'demo' || /^[a-fA-F0-9]{24}$/.test(val),
      'Invalid match id format',
    ),
});

const createMatchSchema = z.object({
  teamA: z
    .string({ error: 'teamA is required' })
    .trim()
    .min(1, 'teamA is required')
    .max(80, 'teamA must be at most 80 characters'),
  teamB: z
    .string({ error: 'teamB is required' })
    .trim()
    .min(1, 'teamB is required')
    .max(80, 'teamB must be at most 80 characters'),
  battingTeam: z
    .string()
    .trim()
    .min(1, 'battingTeam cannot be empty')
    .max(80, 'battingTeam must be at most 80 characters')
    .optional(),
  oversLimit: z.number().int().min(1).max(50).default(20),
  currentInnings: z.union([z.literal(1), z.literal(2)]).default(1),
  target: z.number().int().min(1).nullable().optional(),
  striker: z
    .string({ error: 'striker is required' })
    .trim()
    .min(1, 'striker is required')
    .max(80, 'striker must be at most 80 characters'),
  nonStriker: z
    .string({ error: 'nonStriker is required' })
    .trim()
    .min(1, 'nonStriker is required')
    .max(80, 'nonStriker must be at most 80 characters'),
});

const listMatchesQuerySchema = z.object({
  status: z.enum(MATCH_STATUSES).optional(),
});

const sinceQueryValue = z.preprocess((val) => {
  if (val === undefined) return undefined;
  if (typeof val === 'string' && val.trim() === '') return Number.NaN;
  return Number(val);
}, z.number({ error: 'since must be a non-negative integer' }).int('since must be an integer').min(0, 'since must be >= 0').optional());

const ballsLimitQueryValue = z.preprocess((val) => {
  if (val === undefined) return undefined;
  if (typeof val === 'string' && val.trim() === '') return Number.NaN;
  return Number(val);
}, z.number({ error: 'limit must be a positive integer' }).int('limit must be an integer').min(1, 'limit must be >= 1').max(200, 'limit must be <= 200').optional());

const getBallsQuerySchema = z.object({
  since: sinceQueryValue,
  limit: ballsLimitQueryValue,
});

const recordDeliverySchema = z.object({
  bowler: z
    .string({ error: 'bowler is required' })
    .trim()
    .min(1, 'bowler is required')
    .max(80, 'bowler must be at most 80 characters'),
  deliveryType: z.enum(DELIVERY_TYPES).default('normal'),
  batterRuns: z.number().int().min(0).max(6).default(0),
  extraRuns: z.number().int().min(0).max(6).default(0),
  noBallExtraType: z.enum(['bye', 'leg_bye']).nullable().optional(),
  expectedSeq: z.number().int().min(0).optional(),
  wicket: z
    .object({
      kind: z.enum(WICKET_KINDS),
      dismissedBatter: z.string().trim().min(1).max(80).optional(),
      newBatter: z.string().trim().min(1).max(80).optional(),
    })
    .nullable()
    .optional(),
});

const startSecondInningsSchema = z.object({
  striker: z
    .string({ error: 'striker is required' })
    .trim()
    .min(1, 'striker is required')
    .max(80, 'striker must be at most 80 characters'),
  nonStriker: z
    .string({ error: 'nonStriker is required' })
    .trim()
    .min(1, 'nonStriker is required')
    .max(80, 'nonStriker must be at most 80 characters'),
});

const PREDICTION_BUCKET_MAP = Object.freeze({
  '0-5': 0,
  '6-10': 1,
  '11+': 2,
});

const submitPredictionSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)], {
    error: 'innings must be 1 or 2',
  }),
  over: z
    .number({ error: 'over is required' })
    .int('over must be an integer')
    .min(1, 'over must be at least 1'),
  bucket: z.preprocess((val) => {
    if (typeof val === 'string' && Object.hasOwn(PREDICTION_BUCKET_MAP, val.trim())) {
      return PREDICTION_BUCKET_MAP[val.trim()];
    }
    return val;
  }, z.union([z.literal(0), z.literal(1), z.literal(2)], {
    error: 'bucket must be 0, 1, 2 or "0-5", "6-10", "11+"',
  })),
});

const leaderboardQuerySchema = z.object({
  cycleNumber: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'cycleNumber must be a positive integer' }).int().min(1).optional()),
  limit: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'limit must be an integer between 1 and 200' }).int().min(1).max(200).optional()),
});

const myPredictionsQuerySchema = z.object({
  cycleNumber: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'cycleNumber must be a positive integer' }).int().min(1).optional()),
});

const submitChatSchema = z.object({
  text: z
    .string({ error: 'Message text is required' })
    .trim()
    .min(1, 'Message text cannot be empty')
    .max(CHAT_MAX_LENGTH, `Message text must be at most ${CHAT_MAX_LENGTH} characters`),
});

const chatHistoryQuerySchema = z.object({
  cursor: z.string().trim().min(1, 'Invalid cursor').optional(),
  limit: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'limit must be an integer between 1 and 100' }).int().min(1).max(100).optional()),
});

const askMatchSchema = z.object({
  question: z
    .string({ error: 'Question is required' })
    .trim()
    .min(3, 'Question must be at least 3 characters')
    .max(400, 'Question must be at most 400 characters'),
});

const commentaryQuerySchema = z.object({
  cycleNumber: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'cycleNumber must be a positive integer' }).int().min(1).optional()),
  innings: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'innings must be 1 or 2' }).int().min(1).max(2).optional()),
  page: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'page must be >= 1' }).int().min(1).optional()),
  limit: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'limit must be between 1 and 100' }).int().min(1).max(100).optional()),
});

const summaryQuerySchema = z.object({
  cycleNumber: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'cycleNumber must be a positive integer' }).int().min(1).optional()),
  innings: z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (typeof val === 'string' && val.trim() === '') return Number.NaN;
    return Number(val);
  }, z.number({ error: 'innings must be 1 or 2' }).int().min(1).max(2).optional()),
});

export function createMatchRouter(options = {}) {
  const router = Router();
  const simulateMatchHandler = createSimulateMatchHandler({
    simulatorService: options.simulatorService,
    getSimulatorService: options.getSimulatorService,
  });

  router.post(
    '/',
    authenticate,
    authorizeRoles('admin'),
    validate({ body: createMatchSchema }),
    createMatchHandler,
  );

  router.get('/', validate({ query: listMatchesQuerySchema }), listMatchesHandler);

  router.get('/:id', validate({ params: matchIdParamsSchema }), getMatchHandler);

  router.get(
    '/:id/balls',
    validate({ params: matchIdParamsSchema, query: getBallsQuerySchema }),
    getMatchBallsHandler,
  );

  router.post(
    '/:id/balls',
    authenticate,
    authorizeRoles('admin'),
    validate({ params: matchIdParamsSchema, body: recordDeliverySchema }),
    recordDeliveryHandler,
  );

  router.post(
    '/:id/simulate',
    authenticate,
    authorizeRoles('admin'),
    validate({ params: matchIdParamsSchema }),
    simulateMatchHandler,
  );

  router.post(
    '/:id/innings',
    authenticate,
    authorizeRoles('admin'),
    validate({ params: matchIdParamsSchema, body: startSecondInningsSchema }),
    startSecondInningsHandler,
  );

  router.post(
    '/:id/predictions',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, body: submitPredictionSchema }),
    submitPredictionHandler,
  );

  router.get(
    '/:id/predictions/me',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, query: myPredictionsQuerySchema }),
    getMyPredictionsHandler,
  );

  router.get(
    '/:id/leaderboard',
    validate({ params: matchIdParamsSchema, query: leaderboardQuerySchema }),
    getLeaderboardHandler,
  );

  router.post(
    '/:id/chat',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, body: submitChatSchema }),
    submitChatMessageHandler,
  );

  router.get(
    '/:id/chat',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, query: chatHistoryQuerySchema }),
    getChatHistoryHandler,
  );

  router.post(
    '/:id/ask',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, body: askMatchSchema }),
    askMatchHandler,
  );

  router.get(
    '/:id/commentary',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, query: commentaryQuerySchema }),
    getCommentaryHandler,
  );

  router.get(
    '/:id/summary',
    authenticate,
    authorizeRoles('fan'),
    validate({ params: matchIdParamsSchema, query: summaryQuerySchema }),
    getSummaryHandler,
  );

  return router;
}
