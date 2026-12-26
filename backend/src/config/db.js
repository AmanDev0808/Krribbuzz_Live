import mongoose from 'mongoose';
import { redactUri } from './env.js';

let listenersRegistered = false;

function registerConnectionListeners() {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('connected', () => {
    console.log('[MongoDB] Connection established');
  });

  mongoose.connection.on('error', (err) => {
    console.error(`[MongoDB] Connection error: ${err.message}`);
  });

  mongoose.connection.on('disconnected', () => {
    console.log('[MongoDB] Disconnected');
  });
}

export async function connectDB(mongoUri) {
  if (!mongoUri) {
    throw new Error('MongoDB connection failed: MONGO_URI is missing');
  }

  registerConnectionListeners();

  try {
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });
    console.log(`[MongoDB] Connected (${redactUri(mongoUri)})`);
    return mongoose.connection;
  } catch (err) {
    throw new Error(`MongoDB connection failed (${redactUri(mongoUri)}): ${err.message}`);
  }
}

export async function disconnectDB() {
  if (mongoose.connection.readyState === 0) {
    return;
  }

  await mongoose.disconnect();
}

export async function checkDBHealth() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return false;
  }

  try {
    await mongoose.connection.db.admin().ping();
    return true;
  } catch {
    return false;
  }
}
