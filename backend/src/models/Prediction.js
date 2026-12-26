import mongoose from 'mongoose';

export const PREDICTION_STATUSES = Object.freeze(['pending', 'settled', 'void']);
export const PREDICTION_BUCKETS = Object.freeze([0, 1, 2]);

function transformPredictionDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  ret.userId = ret.userId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const predictionSchema = new mongoose.Schema(
  {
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
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    over: {
      type: Number,
      required: true,
      min: 1,
    },
    bucket: {
      type: Number,
      enum: PREDICTION_BUCKETS,
      required: true,
    },
    pointsAwarded: {
      type: Number,
      min: 0,
      default: 0,
    },
    status: {
      type: String,
      enum: PREDICTION_STATUSES,
      required: true,
      default: 'pending',
    },
    actualRuns: {
      type: Number,
      min: 0,
      default: null,
    },
    actualBucket: {
      type: Number,
      enum: [...PREDICTION_BUCKETS, null],
      default: null,
    },
    settledAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: transformPredictionDoc },
    toObject: { transform: transformPredictionDoc },
  },
);

// Enforce exactly one prediction per fan per over within a match cycle.
predictionSchema.index(
  { matchId: 1, cycleNumber: 1, innings: 1, over: 1, userId: 1 },
  { unique: true },
);

// Efficient settlement lookup for pending predictions of a completed over.
predictionSchema.index({ matchId: 1, cycleNumber: 1, innings: 1, over: 1, status: 1 });

// Efficient leaderboard aggregation across settled predictions.
predictionSchema.index({ matchId: 1, status: 1, cycleNumber: 1, userId: 1 });

export const Prediction =
  mongoose.models.Prediction || mongoose.model('Prediction', predictionSchema);
