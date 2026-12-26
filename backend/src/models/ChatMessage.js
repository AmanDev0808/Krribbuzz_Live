import crypto from 'node:crypto';
import mongoose from 'mongoose';

export const CHAT_MESSAGE_STATUSES = Object.freeze(['accepted']);
export const CHAT_MAX_LENGTH = 500;

function transformChatMessageDoc(_doc, ret) {
  ret.id = ret._id?.toString();
  ret.matchId = ret.matchId?.toString();
  ret.userId = ret.userId?.toString();
  delete ret._id;
  delete ret.__v;
  return ret;
}

const chatMessageSchema = new mongoose.Schema(
  {
    messageId: {
      type: String,
      required: true,
      trim: true,
      default: () => crypto.randomUUID(),
    },
    matchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Match',
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    text: {
      type: String,
      required: [true, 'Message text is required'],
      trim: true,
      minlength: [1, 'Message text cannot be empty'],
      maxlength: [CHAT_MAX_LENGTH, `Message text must be at most ${CHAT_MAX_LENGTH} characters`],
    },
    status: {
      type: String,
      enum: CHAT_MESSAGE_STATUSES,
      required: true,
      default: 'accepted',
    },
    createdAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    toJSON: { transform: transformChatMessageDoc },
    toObject: { transform: transformChatMessageDoc },
  },
);

chatMessageSchema.index({ messageId: 1 }, { unique: true });
// Stable chronological cursor-based pagination per match.
chatMessageSchema.index({ matchId: 1, createdAt: 1, _id: 1 });

export const ChatMessage =
  mongoose.models.ChatMessage || mongoose.model('ChatMessage', chatMessageSchema);
