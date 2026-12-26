import mongoose from 'mongoose';

export const MATCH_STATUSES = Object.freeze(['upcoming', 'live', 'innings_break', 'completed']);

const firstInningsSummarySchema = new mongoose.Schema(
  {
    battingTeam: { type: String, required: true, trim: true },
    bowlingTeam: { type: String, required: true, trim: true },
    totalRuns: { type: Number, required: true, min: 0 },
    wickets: { type: Number, required: true, min: 0, max: 10 },
    legalBalls: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

function transformMatchDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.overs = `${ret.currentOver ?? 0}.${ret.ballInOver ?? 0}`;
  delete ret._id;
  delete ret.__v;
  return ret;
}

const matchSchema = new mongoose.Schema(
  {
    teamA: {
      type: String,
      required: [true, 'teamA is required'],
      trim: true,
      minlength: [1, 'teamA cannot be empty'],
      maxlength: [80, 'teamA must be at most 80 characters'],
    },
    teamB: {
      type: String,
      required: [true, 'teamB is required'],
      trim: true,
      minlength: [1, 'teamB cannot be empty'],
      maxlength: [80, 'teamB must be at most 80 characters'],
    },
    oversLimit: {
      type: Number,
      required: true,
      min: [1, 'oversLimit must be at least 1'],
      max: [50, 'oversLimit must be at most 50'],
      default: 20,
    },
    status: {
      type: String,
      enum: MATCH_STATUSES,
      default: 'live',
      required: true,
    },
    currentInnings: {
      type: Number,
      enum: [1, 2],
      default: 1,
      required: true,
    },
    battingTeam: {
      type: String,
      required: [true, 'battingTeam is required'],
      trim: true,
    },
    bowlingTeam: {
      type: String,
      required: [true, 'bowlingTeam is required'],
      trim: true,
    },
    totalRuns: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    wickets: {
      type: Number,
      required: true,
      min: 0,
      max: 10,
      default: 0,
    },
    legalBalls: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    currentOver: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    ballInOver: {
      type: Number,
      required: true,
      min: 0,
      max: 5,
      default: 0,
    },
    striker: {
      type: String,
      trim: true,
      default: null,
    },
    nonStriker: {
      type: String,
      trim: true,
      default: null,
    },
    lastSeq: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    target: {
      type: Number,
      min: 1,
      default: null,
    },
    firstInnings: {
      type: firstInningsSummarySchema,
      default: null,
    },
    winner: {
      type: String,
      trim: true,
      default: null,
    },
    result: {
      type: String,
      trim: true,
      default: null,
    },
    cycleNumber: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    fencingToken: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    leaderId: {
      type: String,
      trim: true,
      default: null,
    },
    isDemo: {
      type: Boolean,
      required: true,
      default: false,
    },
    // Highest 1-indexed over locked (started) in the current cycle & innings.
    // 0 means no over has started yet in the current innings.
    lockedOver: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: transformMatchDoc },
    toObject: { transform: transformMatchDoc },
  },
);

matchSchema.index({ status: 1, createdAt: -1 });
matchSchema.index({ createdAt: -1 });

export const Match = mongoose.models.Match || mongoose.model('Match', matchSchema);
