import { render, screen, waitFor, within } from '@testing-library/react';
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

function renderLanding(initialEntries = ['/']) {
  const memoryRouter = createMemoryRouter(routeConfig, { initialEntries });
  return render(
    <AuthProvider>
      <RouterProvider router={memoryRouter} />
    </AuthProvider>,
  );
}

const DEMO_MATCH = {
  id: 'match-demo-1',
  isDemo: true,
  teamA: 'India',
  teamB: 'Australia',
  battingTeam: 'India',
  bowlingTeam: 'Australia',
  currentInnings: 1,
  oversLimit: 20,
  cycleNumber: 2,
  status: 'live',
  totalRuns: 142,
  wickets: 3,
  legalBalls: 92,
  overs: '15.2',
  lastSeq: 95,
  striker: 'Virat Kohli',
  nonStriker: 'Hardik Pandya',
};

const DEMO_BALLS = [
  { seq: 93, batterRuns: 4, totalRuns: 4, deliveryType: 'normal' },
  { seq: 94, batterRuns: 6, totalRuns: 6, deliveryType: 'normal' },
  { seq: 95, batterRuns: 0, totalRuns: 0, deliveryType: 'normal', wicket: { isWicket: true } },
];

describe('Phase 10 — Landing Page', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('shows loading state then renders real demo match scoreboard and navigation links', async () => {
    let resolveDemo;
    const pendingDemo = new Promise((resolve) => {
      resolveDemo = resolve;
    });

    globalThis.fetch = vi.fn((url) => {
      if (String(url).endsWith('/api/matches/demo')) {
        return pendingDemo;
      }
      if (String(url).includes('/api/matches/match-demo-1/balls')) {
        return Promise.resolve(makeJsonResponse(200, { balls: DEMO_BALLS }));
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderLanding();

    expect(screen.getByText(/syncing match feed/i)).toBeInTheDocument();

    resolveDemo(makeJsonResponse(200, { match: DEMO_MATCH }));

    await waitFor(() => {
      const matchup = screen.getByLabelText('India vs Australia');
      expect(within(matchup).getByText('India')).toBeInTheDocument();
      expect(within(matchup).getByText('Australia')).toBeInTheDocument();
    });

    expect(screen.getByRole('heading', { name: /every ball\./i })).toBeInTheDocument();
    expect(screen.getByText('142')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('15.2 ov')).toBeInTheDocument();
    expect(screen.getByText('Virat Kohli')).toBeInTheDocument();
    expect(screen.getByText('Seq #95')).toBeInTheDocument();

    // Recent ball chips rendered from real balls
    const recentDeliveries = screen.getByLabelText('Recent deliveries');
    expect(within(recentDeliveries).getByText('4')).toBeInTheDocument();
    expect(within(recentDeliveries).getByText('6')).toBeInTheDocument();
    expect(within(recentDeliveries).getByText('W')).toBeInTheDocument();

    // Primary and unauthenticated navigation links
    expect(screen.getByRole('link', { name: /watch live match/i })).toHaveAttribute(
      'href',
      '/match/demo',
    );
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login');
    expect(screen.getByRole('link', { name: /create fan account/i })).toHaveAttribute(
      'href',
      '/signup',
    );
  });

  it('shows honest offline fallback without fake scores and recovers on retry', async () => {
    const user = userEvent.setup();
    let fail = true;

    globalThis.fetch = vi.fn((url) => {
      if (fail) {
        return Promise.resolve(makeJsonResponse(503, { message: 'Service unavailable' }));
      }
      if (String(url).endsWith('/api/matches/demo')) {
        return Promise.resolve(makeJsonResponse(200, { match: DEMO_MATCH }));
      }
      if (String(url).includes('/api/matches/match-demo-1/balls')) {
        return Promise.resolve(makeJsonResponse(200, { balls: DEMO_BALLS }));
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderLanding();

    await waitFor(() => {
      expect(screen.getByText(/live match unavailable/i)).toBeInTheDocument();
    });

    expect(screen.queryByLabelText('India vs Australia')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open match room/i })).toHaveAttribute(
      'href',
      '/match/demo',
    );

    fail = false;
    await user.click(screen.getByRole('button', { name: /retry connection/i }));

    await waitFor(() => {
      expect(screen.getByLabelText('India vs Australia')).toBeInTheDocument();
    });
  });

  it('renders My Profile CTA for authenticated fans and Admin Control CTA for admins', async () => {
    globalThis.fetch = vi.fn((url) => {
      if (String(url).endsWith('/api/matches/demo')) {
        return Promise.resolve(makeJsonResponse(200, { match: DEMO_MATCH }));
      }
      if (String(url).includes('/api/matches/match-demo-1/balls')) {
        return Promise.resolve(makeJsonResponse(200, { balls: [] }));
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    // Fan session
    saveStoredAuth({
      token: makeJwt({ sub: 'u-fan', role: 'fan' }),
      user: { id: 'u-fan', name: 'Fan User', email: 'fan@example.com', role: 'fan' },
    });

    const { unmount } = renderLanding();

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /my profile/i })).toHaveAttribute('href', '/profile');
    });
    expect(screen.queryByRole('link', { name: /create fan account/i })).not.toBeInTheDocument();

    unmount();

    // Admin session
    saveStoredAuth({
      token: makeJwt({ sub: 'u-admin', role: 'admin' }),
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@example.com', role: 'admin' },
    });

    renderLanding();

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /admin control/i })).toHaveAttribute(
        'href',
        '/admin',
      );
    });
  });

  it('toggles mobile navigation drawer accessibly and closes on Escape', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn((url) => {
      if (String(url).endsWith('/api/matches/demo')) {
        return Promise.resolve(makeJsonResponse(200, { match: DEMO_MATCH }));
      }
      return Promise.resolve(makeJsonResponse(200, { balls: [] }));
    });

    renderLanding();
    const toggle = screen.getByRole('button', { name: /open navigation menu/i });
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });

    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(nav).not.toHaveClass('kb-nav--open');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(nav).toHaveClass('kb-nav--open');

    await user.keyboard('{Escape}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(nav).not.toHaveClass('kb-nav--open');
  });
});
