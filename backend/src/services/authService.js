import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { getJwtConfig } from '../config/env.js';
import { User, USER_ROLES } from '../models/User.js';
import { AppError } from '../utils/AppError.js';

const BCRYPT_SALT_ROUNDS = 12;
const DUMMY_PASSWORD_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKxGhu6P6N7E5i2nV7dQ4kY7h3q2x8f5yZ8mK';

export function formatUserResponse(user) {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
  };
}

export function signAuthToken(user) {
  const { jwtSecret, jwtExpiresIn } = getJwtConfig();

  return jwt.sign(
    {
      sub: user._id.toString(),
      email: user.email,
      name: user.name,
      role: user.role,
    },
    jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: jwtExpiresIn,
    },
  );
}

export function verifyAuthToken(token) {
  const { jwtSecret } = getJwtConfig();

  try {
    const decoded = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
    });

    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.sub !== 'string' ||
      !USER_ROLES.includes(decoded.role)
    ) {
      throw AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
    }

    return {
      id: decoded.sub,
      role: decoded.role,
      email: typeof decoded.email === 'string' ? decoded.email : undefined,
      name: typeof decoded.name === 'string' ? decoded.name : undefined,
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    if (err?.name === 'TokenExpiredError') {
      throw AppError.unauthorized('Authentication token has expired', 'TOKEN_EXPIRED');
    }
    throw AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
  }
}

export async function signupUser({ name, email, password }) {
  const normalizedEmail = email.trim().toLowerCase();

  const existing = await User.findOne({ email: normalizedEmail }).lean();
  if (existing) {
    throw AppError.conflict('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);

  let user;
  try {
    user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      passwordHash,
      role: 'fan',
    });
  } catch (err) {
    if (err?.code === 11000) {
      throw AppError.conflict('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }
    throw err;
  }

  const token = signAuthToken(user);

  return {
    token,
    user: formatUserResponse(user),
  };
}

export async function loginUser({ email, password }) {
  const normalizedEmail = email.trim().toLowerCase();
  const user = await User.findOne({ email: normalizedEmail }).select('+passwordHash');

  if (!user) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
  if (!isPasswordValid) {
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const token = signAuthToken(user);

  return {
    token,
    user: formatUserResponse(user),
  };
}
