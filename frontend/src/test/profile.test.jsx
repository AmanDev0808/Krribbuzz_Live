import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeConfig } from '../app/router';
import { AuthProvider } from '../context/AuthContext';
import { saveStoredAuth } from '../services/auth/authStorage';

function makeJwt(payload) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  return `${header}.${body}.signature`;
}

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
  };
}

function renderProfile() {
  const memoryRouter = createMemoryRouter(routeConfig, { initialEntries: ['/profile'] });
  return render(
    <AuthProvider>
      <RouterProvider router={memoryRouter} />
    </AuthProvider>,
  );
}

describe('Fan & Admin Profile (/profile)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('loads fan account details and settled prediction history with error retry', async () => {
    const user = userEvent.setup();
    saveStoredAuth({
      token: makeJwt({ sub: 'u-fan-1', role: 'fan' }),
      user: { id: 'u-fan-1', name: 'Anuj', email: 'anuj@example.com', role: 'fan' },
    });

    let failOnce = true;
    globalThis.fetch = vi.fn((url) => {
      const s = String(url);
      if (s.endsWith('/api/matches/demo')) {
        if (failOnce) {
          return Promise.resolve(makeJsonResponse(503, { error: { message: 'Service down' } }));
        }
        return Promise.resolve(
          makeJsonResponse(200, {
            match: { id: 'demo-id-1', teamA: 'India', teamB: 'Australia', cycleNumber: 3 },
          }),
        );
      }
      if (s.includes('/api/matches/demo-id-1/predictions/me')) {
        return Promise.resolve(
          makeJsonResponse(200, {
            predictions: [
              { id: 'p1', innings: 1, over: 4, bucket: 1, status: 'settled', pointsAwarded: 10 },
            ],
          }),
        );
      }
      return Promise.resolve(makeJsonResponse(404, { error: { message: 'Not found' } }));
    });

    renderProfile();

    expect(await screen.findByRole('heading', { name: 'Anuj' })).toBeInTheDocument();
    expect(screen.getAllByText('anuj@example.com').length).toBeGreaterThanOrEqual(1);
    expect(await screen.findByText(/service down/i)).toBeInTheDocument();

    failOnce = false;
    await user.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText(/6–10 runs/i)).toBeInTheDocument();
      expect(screen.getByText('+10 pts')).toBeInTheDocument();
      expect(screen.getByText('10 pts')).toBeInTheDocument();
    });
  });

  it('renders Admin Control shortcut for admin users', async () => {
    saveStoredAuth({
      token: makeJwt({ sub: 'u-admin-1', role: 'admin' }),
      user: { id: 'u-admin-1', name: 'Match Admin', email: 'admin@example.com', role: 'admin' },
    });

    renderProfile();

    expect(await screen.findByRole('heading', { name: 'Match Admin' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open admin dashboard/i })).toHaveAttribute(
      'href',
      '/admin',
    );
  });
});
