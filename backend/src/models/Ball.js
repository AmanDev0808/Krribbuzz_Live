import mongoose from 'mongoose';

export const DELIVERY_TYPES = Object.freeze(['normal', 'wide', 'no_ball', 'bye', 'leg_bye']);
export const WICKET_KINDS = Object.freeze([
  'bowled',
  'caught',
  'lbw',
  'run_out',
  'stumped',
  'hit_wicket',
]);

const extrasSchema = new mongoose.Schema(
  {
    wide: { type: Number, required: true, min: 0, default: 0 },
    noBall: { type: Number, required: true, min: 0, default: 0 },
    bye: { type: Number, required: true, min: 0, default: 0 },
    legBye: { type: Number, required: true, min: 0, default: 0 },
    total: { type: Number, required: true, min: 0, default: 0 },
  },
  { _id: false },
);

const wicketSchema = new mongoose.Schema(
  {
    isWicket: { type: Boolean, required: true, default: false },
    kind: {
      type: String,
      enum: [...WICKET_KINDS, null],
      default: null,
    },
    dismissedBatter: { type: String, trim: true, default: null },
    newBatter: { type: String, trim: true, default: null },
  },
  { _id: false },
);

function transformBallDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const ballSchema = new mongoose.Schema(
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
      default: 1,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    seq: {
      type: Number,
      required: true,
      min: 1,
    },
    over: {
      type: Number,
      required: true,
      min: 0,
    },
    ballNumber: {
      type: Number,
      required: true,
      min: 1,
      max: 6,
    },
    batter: {
      type: String,
      required: true,
      trim: true,
    },
    nonStriker: {
      type: String,
      required: true,
      trim: true,
    },
    bowler: {
      type: String,
      required: true,
      trim: true,
    },
    batterRuns: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    extras: {
      type: extrasSchema,
      required: true,
      default: () => ({ wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 }),
    },
    totalRuns: {
      type: Number,
      required: true,
      min: 0,
    },
    isLegal: {
      type: Boolean,
      required: true,
    },
    deliveryType: {
      type: String,
      enum: DELIVERY_TYPES,
      required: true,
    },
    wicket: {
      type: wicketSchema,
      required: true,
      default: () => ({
        isWicket: false,
        kind: null,
        dismissedBatter: null,
        newBatter: null,
      }),
    },
    timestamp: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    toJSON: { transform: transformBallDoc },
    toObject: { transform: transformBallDoc },
  },
);

ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
ballSchema.index({ matchId: 1, cycleNumber: 1, innings: 1, over: 1, ballNumber: 1 });

export const Ball = mongoose.models.Ball || mongoose.model('Ball', ballSchema);
