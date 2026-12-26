import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeConfig } from '../app/router';
import { AuthProvider } from '../context/AuthContext';
import { apiClient } from '../services/api/client';
import { sanitizeRedirectPath } from '../utils/authValidation';

function makeJwt(payload) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  return `${header}.${body}.signature`;
}

function renderWithRouter(initialEntries = ['/login']) {
  const memoryRouter = createMemoryRouter(routeConfig, { initialEntries });
  return render(
    <AuthProvider>
      <RouterProvider router={memoryRouter} />
    </AuthProvider>,
  );
}

function mockFetchJson(status, body) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
  });
}

describe('Phase 10.2 — Authentication UI & Integration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('validates login and signup forms client-side and supports accessible password toggles', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    renderWithRouter(['/signup']);

    // Show/hide password toggles have accessible labels and toggle input type
    const passwordInput = screen.getByLabelText(/^password$/i);
    const toggleBtn = screen.getByRole('button', { name: /show password/i });
    expect(passwordInput).toHaveAttribute('type', 'password');
    await user.click(toggleBtn);
    expect(passwordInput).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: /hide password/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Submit invalid signup form -> shows field errors and does NOT call API
    await user.type(screen.getByLabelText(/full name/i), 'A');
    await user.type(screen.getByLabelText(/^email$/i), 'bad-email');
    await user.type(passwordInput, 'short');
    await user.type(screen.getByLabelText(/^confirm password$/i), 'mismatch');
    await user.click(screen.getByRole('button', { name: /create account/i }));

    expect(screen.getByText(/name must be at least 2 characters/i)).toBeInTheDocument();
    expect(screen.getByText(/valid email is required/i)).toBeInTheDocument();
    expect(screen.getByText(/password must be at least 8 characters/i)).toBeInTheDocument();
    expect(screen.getByText(/passwords do not match/i)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Navigate to login and test empty submit validation
    await user.click(screen.getByRole('link', { name: /sign in/i }));
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    expect(screen.getByText(/email is required/i)).toBeInTheDocument();
    expect(screen.getByText(/password is required/i)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('registers a fan on /signup, updates auth state, and redirects to match room', async () => {
    const user = userEvent.setup();
    const token = makeJwt({ sub: 'u1', role: 'fan' });
    globalThis.fetch = mockFetchJson(201, {
      token,
      user: { id: 'u1', name: 'Aman Mishra', email: 'aman@example.com', role: 'fan' },
    });

    renderWithRouter(['/signup']);

    await user.type(screen.getByLabelText(/full name/i), 'Aman Mishra');
    await user.type(screen.getByLabelText(/^email$/i), 'aman@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'StrongPass123');
    await user.type(screen.getByLabelText(/^confirm password$/i), 'StrongPass123');
    await user.click(screen.getByRole('button', { name: /create account/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /logout/i })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /create account/i })).not.toBeInTheDocument();
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/auth\/signup$/),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'Aman Mishra',
          email: 'aman@example.com',
          password: 'StrongPass123',
        }),
      }),
    );

    // Navigation reflects authenticated fan (Logout + Profile name visible, Admin hidden)
    expect(screen.getByRole('button', { name: /logout/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /aman mishra/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^admin$/i })).not.toBeInTheDocument();
  });

  it('handles duplicate email (409) on signup and invalid credentials (401) + network failure on login', async () => {
    const user = userEvent.setup();

    // 1. Duplicate email on signup
    globalThis.fetch = mockFetchJson(409, {
      error: { code: 'EMAIL_ALREADY_EXISTS', message: 'An account with this email already exists' },
    });

    renderWithRouter(['/signup']);
    await user.type(screen.getByLabelText(/full name/i), 'Aman');
    await user.type(screen.getByLabelText(/^email$/i), 'aman@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'StrongPass123');
    await user.type(screen.getByLabelText(/^confirm password$/i), 'StrongPass123');
    await user.click(screen.getByRole('button', { name: /create account/i }));

    expect(
      await screen.findByText(/an account with this email already exists/i),
    ).toBeInTheDocument();

    // 2. Invalid credentials on login
    await user.click(screen.getByRole('link', { name: /sign in/i }));
    globalThis.fetch = mockFetchJson(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });

    await user.type(screen.getByLabelText(/^email$/i), 'aman@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'WrongPassword');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByText(/invalid email or password/i)).toBeInTheDocument();

    // 3. Network failure on login
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    expect(await screen.findByText(/unable to reach the krikbuzz live server/i)).toBeInTheDocument();
  });

  it('redirects unauthenticated users to /login, preserves intended destination after login, and clears state on logout', async () => {
    const user = userEvent.setup();
    const token = makeJwt({ sub: 'u2', role: 'fan' });
    globalThis.fetch = mockFetchJson(200, {
      token,
      user: { id: 'u2', name: 'Virat Fan', email: 'virat@example.com', role: 'fan' },
    });

    // Visit protected /profile while unauthenticated -> redirected to /login
    renderWithRouter(['/profile']);
    expect(await screen.findByRole('heading', { name: /^sign in$/i })).toBeInTheDocument();

    await user.type(screen.getByLabelText(/^email$/i), 'virat@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'StrongPass123');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    // Returned to /profile after login
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /logout/i })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /create account/i })).not.toBeInTheDocument();
    });

    // Logout clears stored auth, returns to /login, and clears apiClient token
    await user.click(screen.getByRole('button', { name: /logout/i }));
    expect(await screen.findByRole('heading', { name: /^sign in$/i })).toBeInTheDocument();
    expect(window.localStorage.length).toBe(0);

    globalThis.fetch = mockFetchJson(200, { status: 'ok' });
    await apiClient.get('/api/health');
    const [, reqInit] = globalThis.fetch.mock.calls[0];
    expect(reqInit.headers.Authorization).toBeUndefined();

    // External redirect URLs are sanitized safely
    expect(sanitizeRedirectPath('https://evil.com')).toBe('/match/demo');
    expect(sanitizeRedirectPath('//evil.com')).toBe('/match/demo');
    expect(sanitizeRedirectPath('/match/99')).toBe('/match/99');
  });

  it('denies fan access to /admin with 403 UI and allows admin access to /admin', async () => {
    const user = userEvent.setup();

    // 1. Authenticated fan visiting /admin -> forbidden state
    const fanToken = makeJwt({ sub: 'f1', role: 'fan' });
    window.localStorage.setItem(
      'krikbuzz_live_auth_v1',
      JSON.stringify({
        token: fanToken,
        user: { id: 'f1', name: 'Fan', email: 'f@example.com', role: 'fan' },
      }),
    );

    const { unmount } = renderWithRouter(['/admin']);
    expect(await screen.findByText(/403 — access restricted/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /admin access required/i })).toBeInTheDocument();
    unmount();

    // 2. Authenticated admin logging in -> accesses /admin & sees Admin nav link
    window.localStorage.clear();
    const adminToken = makeJwt({ sub: 'a1', role: 'admin' });
    globalThis.fetch = mockFetchJson(200, {
      token: adminToken,
      user: { id: 'a1', name: 'Match Admin', email: 'admin@example.com', role: 'admin' },
    });

    renderWithRouter(['/login']);
    await user.type(screen.getByLabelText(/^email$/i), 'admin@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'AdminPass123');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /match control & scoring/i })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /^admin$/i })).toBeInTheDocument();
  });
});
