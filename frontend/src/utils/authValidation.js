const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateLoginForm({ email, password }) {
  const errors = {};
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';

  if (!trimmedEmail) {
    errors.email = 'Email is required';
  } else if (!EMAIL_REGEX.test(trimmedEmail)) {
    errors.email = 'Valid email is required';
  }

  if (!password || typeof password !== 'string' || password.length === 0) {
    errors.password = 'Password is required';
  }

  return errors;
}

export function validateSignupForm({ name, email, password, confirmPassword }) {
  const errors = {};
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';

  if (!trimmedName) {
    errors.name = 'Name is required';
  } else if (trimmedName.length < 2) {
    errors.name = 'Name must be at least 2 characters';
  } else if (trimmedName.length > 80) {
    errors.name = 'Name must be at most 80 characters';
  }

  if (!trimmedEmail) {
    errors.email = 'Email is required';
  } else if (!EMAIL_REGEX.test(trimmedEmail)) {
    errors.email = 'Valid email is required';
  }

  if (!password || typeof password !== 'string') {
    errors.password = 'Password is required';
  } else if (password.length < 8) {
    errors.password = 'Password must be at least 8 characters';
  } else if (password.length > 128) {
    errors.password = 'Password must be at most 128 characters';
  }

  if (!confirmPassword) {
    errors.confirmPassword = 'Please confirm your password';
  } else if (password !== confirmPassword) {
    errors.confirmPassword = 'Passwords do not match';
  }

  return errors;
}

export function mapBackendFieldErrors(apiError) {
  const fieldErrors = {};
  if (!apiError || !Array.isArray(apiError.details)) {
    return fieldErrors;
  }

  for (const item of apiError.details) {
    if (item && typeof item.field === 'string' && typeof item.message === 'string') {
      if (!fieldErrors[item.field]) {
        fieldErrors[item.field] = item.message;
      }
    }
  }
  return fieldErrors;
}

/**
 * Only allow relative internal paths for redirect-after-login; reject external URLs or protocol-relative paths.
 */
export function sanitizeRedirectPath(candidate, fallback = '/match/demo') {
  if (typeof candidate !== 'string') return fallback;
  const trimmed = candidate.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('://')) {
    return fallback;
  }
  if (trimmed === '/login' || trimmed === '/signup') {
    return fallback;
  }
  return trimmed;
}
