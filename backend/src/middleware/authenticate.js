import { verifyAuthToken } from '../services/authService.js';
import { AppError } from '../utils/AppError.js';

export function authenticate(req, _res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || typeof authHeader !== 'string') {
    return next(AppError.unauthorized('Authorization header is required', 'UNAUTHORIZED'));
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1].trim()) {
    return next(
      AppError.unauthorized('Authorization header must use format: Bearer <token>', 'UNAUTHORIZED'),
    );
  }

  try {
    req.user = verifyAuthToken(parts[1].trim());
    return next();
  } catch (err) {
    return next(err);
  }
}
