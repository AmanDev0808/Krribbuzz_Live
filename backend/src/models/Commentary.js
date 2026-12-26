import mongoose from 'mongoose';

export const COMMENTARY_STATUSES = Object.freeze(['ready']);

function transformCommentaryDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const commentarySchema = new mongoose.Schema(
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
    seq: {
      type: Number,
      required: true,
      min: 1,
    },
    text: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 600,
    },
    status: {
      type: String,
      enum: COMMENTARY_STATUSES,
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
    toJSON: { transform: transformCommentaryDoc },
    toObject: { transform: transformCommentaryDoc },
  },
);

// Guarantee at most one commentary record per persisted delivery.
commentarySchema.index({ matchId: 1, seq: 1 }, { unique: true });
commentarySchema.index({ matchId: 1, cycleNumber: 1, innings: 1, seq: 1 });

export const Commentary =
  mongoose.models.Commentary || mongoose.model('Commentary', commentarySchema);
