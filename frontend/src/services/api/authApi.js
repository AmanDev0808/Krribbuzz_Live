import { ApiError, apiClient } from './client';

function validateAuthResponse(payload) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.token !== 'string' ||
    !payload.token.trim() ||
    !payload.user ||
    typeof payload.user !== 'object' ||
    typeof payload.user.id !== 'string' ||
    typeof payload.user.email !== 'string' ||
    typeof payload.user.name !== 'string' ||
    (payload.user.role !== 'fan' && payload.user.role !== 'admin')
  ) {
    throw new ApiError(
      'Received an unexpected authentication response from the server.',
      502,
      'INVALID_AUTH_RESPONSE',
    );
  }

  return {
    token: payload.token,
    user: {
      id: payload.user.id,
      name: payload.user.name,
      email: payload.user.email,
      role: payload.user.role,
    },
  };
}

export async function loginUser({ email, password }) {
  const payload = await apiClient.post('/api/auth/login', {
    email: email.trim(),
    password,
  });
  return validateAuthResponse(payload);
}

export async function signupUser({ name, email, password }) {
  const payload = await apiClient.post('/api/auth/signup', {
    name: name.trim(),
    email: email.trim(),
    password,
  });
  return validateAuthResponse(payload);
}
