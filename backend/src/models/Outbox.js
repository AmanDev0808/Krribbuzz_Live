import mongoose from 'mongoose';

export const OUTBOX_STATUSES = Object.freeze(['pending', 'published', 'failed']);
export const OUTBOX_EVENT_TYPES = Object.freeze([
  'DELIVERY_RECORDED',
  'PREDICTION_LOCKED',
  'OVER_COMPLETED',
  'PREDICTION_SETTLED',
  'LEADERBOARD_UPDATED',
  'CHAT_MESSAGE_CREATED',
  'AI_COMMENTARY_GENERATED',
  'AI_INNINGS_SUMMARY_GENERATED',
]);

function transformOutboxDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const outboxSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      trim: true,
    },
    eventType: {
      type: String,
      enum: OUTBOX_EVENT_TYPES,
      required: true,
      default: 'DELIVERY_RECORDED',
    },
    matchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: true,
    },
    seq: {
      type: Number,
      required: false,
      min: 1,
      default: null,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    status: {
      type: String,
      enum: OUTBOX_STATUSES,
      required: true,
      default: 'pending',
    },
    createdAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
    retryCount: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    lastError: {
      type: String,
      default: null,
    },
    lockedBy: {
      type: String,
      default: null,
    },
    lockedUntil: {
      type: Date,
      default: null,
    },
    nextAttemptAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    toJSON: { transform: transformOutboxDoc },
    toObject: { transform: transformOutboxDoc },
  },
);

// Prevent duplicate eventIds and duplicate events for the same delivery sequence.
outboxSchema.index({ eventId: 1 }, { unique: true });
outboxSchema.index(
  { matchId: 1, seq: 1, eventType: 1 },
  { unique: true, partialFilterExpression: { seq: { $type: 'number' } } },
);
// Efficient pending-event retrieval and expired lease recovery in FIFO order.
outboxSchema.index({ status: 1, nextAttemptAt: 1, lockedUntil: 1, createdAt: 1 });

export const Outbox = mongoose.models.Outbox || mongoose.model('Outbox', outboxSchema);
