import mongoose from 'mongoose';

export const SUMMARY_STATUSES = Object.freeze(['ready']);

function transformInningsSummaryDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const inningsSummarySchema = new mongoose.Schema(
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
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    overview: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 1200,
    },
    finalScore: {
      type: Number,
      required: true,
      min: 0,
    },
    wickets: {
      type: Number,
      required: true,
      min: 0,
      max: 10,
    },
    overs: {
      type: String,
      required: true,
      trim: true,
    },
    battingContributions: {
      type: [String],
      default: [],
    },
    bowlingContributions: {
      type: [String],
      default: [],
    },
    highlights: {
      type: [String],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length === 3,
        message: 'Innings summary must contain exactly 3 highlights',
      },
    },
    status: {
      type: String,
      enum: SUMMARY_STATUSES,
      required: true,
      default: 'ready',
    },
    createdAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    toJSON: { transform: transformInningsSummaryDoc },
    toObject: { transform: transformInningsSummaryDoc },
  },
);

inningsSummarySchema.index({ matchId: 1, cycleNumber: 1, innings: 1 }, { unique: true });

export const InningsSummary =
  mongoose.models.InningsSummary || mongoose.model('InningsSummary', inningsSummarySchema);
