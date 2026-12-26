import mongoose from 'mongoose';

export const AI_JOB_TYPES = Object.freeze(['commentary', 'innings_summary']);
export const AI_JOB_STATUSES = Object.freeze(['pending', 'completed', 'failed']);

function transformAIJobDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const aiJobSchema = new mongoose.Schema(
  {
    jobType: {
      type: String,
      enum: AI_JOB_TYPES,
      required: true,
    },
    matchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: true,
    },
    cycleNumber: {
      type: Number,
      required: true,
      min: 1,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    seq: {
      type: Number,
      min: 1,
      default: null,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    status: {
      type: String,
      enum: AI_JOB_STATUSES,
      required: true,
      default: 'pending',
    },
    attempts: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      required: true,
      min: 1,
      default: 4,
    },
    nextAttemptAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    lockedBy: {
      type: String,
      default: null,
    },
    lockedUntil: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
    },
    createdAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    toJSON: { transform: transformAIJobDoc },
    toObject: { transform: transformAIJobDoc },
  },
);

// Prevent duplicate commentary jobs for the same delivery.
aiJobSchema.index(
  { jobType: 1, matchId: 1, seq: 1 },
  {
    unique: true,
    partialFilterExpression: { jobType: 'commentary', seq: { $type: 'number' } },
  },
);

// Prevent duplicate summary jobs for the same match, cycle, and innings.
aiJobSchema.index(
  { jobType: 1, matchId: 1, cycleNumber: 1, innings: 1 },
  {
    unique: true,
    partialFilterExpression: { jobType: 'innings_summary' },
  },
);

// Efficient FIFO claiming and expired lease recovery.
aiJobSchema.index({ status: 1, nextAttemptAt: 1, lockedUntil: 1, createdAt: 1 });

export const AIJob = mongoose.models.AIJob || mongoose.model('AIJob', aiJobSchema);
