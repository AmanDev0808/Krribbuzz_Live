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

function renderAdmin(initialEntries = ['/admin']) {
  const memoryRouter = createMemoryRouter(routeConfig, { initialEntries });
  return render(
    <AuthProvider>
      <RouterProvider router={memoryRouter} />
    </AuthProvider>,
  );
}

function seedAdminAuth() {
  saveStoredAuth({
    token: makeJwt({ sub: 'admin-1', role: 'admin' }),
    user: { id: 'admin-1', name: 'Match Admin', email: 'admin@example.com', role: 'admin' },
  });
}

const MATCH_ONE = {
  id: '507f1f77bcf86cd799439011',
  isDemo: true,
  teamA: 'India',
  teamB: 'Australia',
  battingTeam: 'India',
  bowlingTeam: 'Australia',
  currentInnings: 1,
  oversLimit: 20,
  status: 'live',
  totalRuns: 84,
  wickets: 2,
  legalBalls: 60,
  overs: '10.0',
  lastSeq: 62,
  striker: 'Virat Kohli',
  nonStriker: 'KL Rahul',
};

const MATCH_TWO = {
  id: '507f1f77bcf86cd799439022',
  isDemo: false,
  teamA: 'England',
  teamB: 'New Zealand',
  battingTeam: 'England',
  bowlingTeam: 'New Zealand',
  currentInnings: 1,
  oversLimit: 20,
  status: 'innings_break',
  totalRuns: 175,
  wickets: 6,
  legalBalls: 120,
  overs: '20.0',
  lastSeq: 124,
  striker: 'Jos Buttler',
  nonStriker: 'Moeen Ali',
};

describe('Admin Dashboard (/admin)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('loads available matches, allows selecting a match, and displays its snapshot', async () => {
    const user = userEvent.setup();
    seedAdminAuth();

    globalThis.fetch = vi.fn((url) => {
      const s = String(url);
      if (s.endsWith('/api/matches')) {
        return Promise.resolve(makeJsonResponse(200, { matches: [MATCH_ONE, MATCH_TWO] }));
      }
      if (s.endsWith(`/api/matches/${MATCH_ONE.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_ONE }));
      }
      if (s.endsWith(`/api/matches/${MATCH_TWO.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_TWO }));
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderAdmin();

    expect(await screen.findByRole('heading', { name: /match control & scoring/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('84/2')).toBeInTheDocument();
    });

    // Select second match
    const list = screen.getByRole('list', { name: /matches list/i });
    await user.click(within(list).getByRole('button', { name: /england vs new zealand/i }));

    await waitFor(() => {
      expect(screen.getByText('175/6')).toBeInTheDocument();
      expect(screen.getByText('20.0 ov')).toBeInTheDocument();
      expect(screen.getByText('Jos Buttler')).toBeInTheDocument();
    });
  });

  it('creates a new match via POST /api/matches and surfaces API errors', async () => {
    const user = userEvent.setup();
    seedAdminAuth();

    const createdMatch = {
      id: '507f1f77bcf86cd799439033',
      isDemo: false,
      teamA: 'South Africa',
      teamB: 'Pakistan',
      battingTeam: 'South Africa',
      bowlingTeam: 'Pakistan',
      currentInnings: 1,
      oversLimit: 10,
      status: 'live',
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      lastSeq: 0,
      striker: 'Aiden Markram',
      nonStriker: 'Quinton de Kock',
    };

    let shouldFailCreate = true;
    globalThis.fetch = vi.fn((url, init) => {
      const s = String(url);
      if (s.endsWith('/api/matches') && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(makeJsonResponse(200, { matches: [MATCH_ONE] }));
      }
      if (s.endsWith(`/api/matches/${MATCH_ONE.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_ONE }));
      }
      if (s.endsWith('/api/matches') && init?.method === 'POST') {
        if (shouldFailCreate) {
          return Promise.resolve(
            makeJsonResponse(400, {
              error: { message: 'Invalid teams provided', code: 'VALIDATION_ERROR' },
            }),
          );
        }
        return Promise.resolve(makeJsonResponse(201, { match: createdMatch }));
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderAdmin();
    await screen.findByText('84/2');

    await user.type(screen.getByLabelText(/^team a$/i), 'South Africa');
    await user.type(screen.getByLabelText(/^team b$/i), 'Pakistan');
    const oversInput = screen.getByLabelText(/^overs limit$/i);
    await user.clear(oversInput);
    await user.type(oversInput, '10');
    await user.type(screen.getByLabelText(/^opening striker$/i), 'Aiden Markram');
    await user.type(screen.getByLabelText(/^opening non-striker$/i), 'Quinton de Kock');

    // First submit fails with backend error
    await user.click(screen.getByRole('button', { name: /create match/i }));
    expect(await screen.findByText(/invalid teams provided/i)).toBeInTheDocument();

    // Retry succeeds
    shouldFailCreate = false;
    await user.click(screen.getByRole('button', { name: /create match/i }));

    await waitFor(() => {
      expect(screen.getByText(/created match south africa vs pakistan/i)).toBeInTheDocument();
      expect(screen.getByText('Aiden Markram')).toBeInTheDocument();
    });
  });

  it('records manual deliveries with runs, extras, wicket, and prevents duplicate submits', async () => {
    const user = userEvent.setup();
    seedAdminAuth();

    let resolveBall;
    const updatedMatch = {
      ...MATCH_ONE,
      totalRuns: 88,
      wickets: 3,
      legalBalls: 61,
      overs: '10.1',
      lastSeq: 63,
      striker: 'Hardik Pandya',
    };

    let postCount = 0;
    globalThis.fetch = vi.fn((url, init) => {
      const s = String(url);
      if (s.endsWith('/api/matches')) {
        return Promise.resolve(makeJsonResponse(200, { matches: [MATCH_ONE] }));
      }
      if (s.endsWith(`/api/matches/${MATCH_ONE.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_ONE }));
      }
      if (s.endsWith(`/api/matches/${MATCH_ONE.id}/balls`) && init?.method === 'POST') {
        postCount += 1;
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({
          bowler: 'Pat Cummins',
          deliveryType: 'normal',
          batterRuns: 4,
          expectedSeq: 62,
          wicket: {
            kind: 'caught',
            newBatter: 'Hardik Pandya',
          },
        });
        return new Promise((resolve) => {
          resolveBall = resolve;
        });
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderAdmin();
    await screen.findByText('84/2');

    await user.type(screen.getByLabelText(/^bowler$/i), 'Pat Cummins');
    const quickRuns = screen.getByRole('group', { name: /quick batter runs/i });
    await user.click(within(quickRuns).getByRole('button', { name: '4' }));
    await user.click(screen.getByLabelText(/wicket fell on this delivery/i));
    await user.type(screen.getByLabelText(/new batter/i), 'Hardik Pandya');

    const submitBtn = screen.getByRole('button', { name: /record delivery/i });
    await user.click(submitBtn);
    await user.click(submitBtn); // second click while pending should be ignored

    expect(postCount).toBe(1);
    expect(submitBtn).toBeDisabled();

    resolveBall(
      makeJsonResponse(201, {
        ball: { seq: 63, batterRuns: 4, totalRuns: 4 },
        match: updatedMatch,
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(/recorded seq #63/i)).toBeInTheDocument();
      expect(screen.getByText('88/3')).toBeInTheDocument();
    });
  });

  it('requires confirmation for 2nd innings and simulator step and handles errors', async () => {
    const user = userEvent.setup();
    seedAdminAuth();

    const secondInningsMatch = {
      ...MATCH_TWO,
      currentInnings: 2,
      status: 'live',
      battingTeam: 'New Zealand',
      bowlingTeam: 'England',
      totalRuns: 0,
      wickets: 0,
      overs: '0.0',
      target: 176,
      lastSeq: 124,
      striker: 'Devon Conway',
      nonStriker: 'Finn Allen',
    };

    const simulatedMatch = {
      ...secondInningsMatch,
      totalRuns: 6,
      overs: '0.1',
      lastSeq: 125,
    };

    let failSim = true;

    globalThis.fetch = vi.fn((url, init) => {
      const s = String(url);
      if (s.endsWith('/api/matches')) {
        return Promise.resolve(makeJsonResponse(200, { matches: [MATCH_TWO] }));
      }
      if (s.endsWith(`/api/matches/${MATCH_TWO.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_TWO }));
      }
      if (s.endsWith(`/api/matches/${MATCH_TWO.id}/innings`) && init?.method === 'POST') {
        return Promise.resolve(makeJsonResponse(200, { match: secondInningsMatch }));
      }
      if (s.endsWith(`/api/matches/${MATCH_TWO.id}/simulate`) && init?.method === 'POST') {
        if (failSim) {
          return Promise.resolve(
            makeJsonResponse(409, {
              error: { message: 'Simulator busy', code: 'SIMULATOR_BUSY' },
            }),
          );
        }
        return Promise.resolve(
          makeJsonResponse(201, { ball: { seq: 125, totalRuns: 6 }, match: simulatedMatch }),
        );
      }
      return Promise.resolve(makeJsonResponse(404, { message: 'Not found' }));
    });

    renderAdmin();
    await screen.findByText('175/6');

    // Start 2nd innings with confirmation
    await user.type(screen.getByLabelText(/2nd innings striker/i), 'Devon Conway');
    await user.type(screen.getByLabelText(/2nd innings non-striker/i), 'Finn Allen');
    await user.click(screen.getByRole('button', { name: /start 2nd innings/i }));
    await user.click(screen.getByRole('button', { name: /confirm start 2nd innings/i }));

    await waitFor(() => {
      expect(screen.getByText(/started 2nd innings for new zealand/i)).toBeInTheDocument();
      expect(screen.getByText(/target: 176/i)).toBeInTheDocument();
    });

    // Simulator step failure then success
    await user.click(screen.getByRole('button', { name: /simulate next delivery/i }));
    await user.click(screen.getByRole('button', { name: /confirm simulate step/i }));
    expect(await screen.findByText(/simulator busy/i)).toBeInTheDocument();

    failSim = false;
    await user.click(screen.getByRole('button', { name: /simulate next delivery/i }));
    await user.click(screen.getByRole('button', { name: /confirm simulate step/i }));

    await waitFor(() => {
      expect(screen.getByText(/simulated delivery seq #125/i)).toBeInTheDocument();
      expect(screen.getByText('6/0')).toBeInTheDocument();
    });
  });

  it('disables invalid lifecycle controls and displays preserved 1st innings summary', async () => {
    const user = userEvent.setup();
    seedAdminAuth();

    const completedMatch = {
      ...MATCH_TWO,
      isDemo: false,
      currentInnings: 2,
      status: 'completed',
      battingTeam: 'New Zealand',
      bowlingTeam: 'England',
      totalRuns: 176,
      wickets: 4,
      legalBalls: 112,
      overs: '18.4',
      target: 176,
      firstInnings: {
        battingTeam: 'England',
        bowlingTeam: 'New Zealand',
        totalRuns: 175,
        wickets: 6,
        legalBalls: 120,
      },
      winner: 'New Zealand',
      result: 'New Zealand won by 6 wickets',
    };

    globalThis.fetch = vi.fn((url) => {
      const s = String(url);
      if (s.endsWith('/api/matches')) {
        return Promise.resolve(makeJsonResponse(200, { matches: [MATCH_ONE, completedMatch] }));
      }
      if (s.endsWith(`/api/matches/${MATCH_ONE.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: MATCH_ONE }));
      }
      if (s.endsWith(`/api/matches/${completedMatch.id}`)) {
        return Promise.resolve(makeJsonResponse(200, { match: completedMatch }));
      }
      return Promise.resolve(makeJsonResponse(404, { error: { message: 'Not found' } }));
    });

    renderAdmin();
    await screen.findByText('84/2');

    // While 1st innings is live, Start 2nd Innings must be disabled
    expect(screen.getByRole('button', { name: /start 2nd innings/i })).toBeDisabled();
    expect(screen.getByText(/only be started during innings break/i)).toBeInTheDocument();

    // Switch to completed non-demo match -> scoring, innings, and simulate all disabled
    const list = screen.getByRole('list', { name: /matches list/i });
    await user.click(within(list).getByRole('button', { name: /england vs new zealand/i }));

    await waitFor(() => {
      expect(screen.getByText('New Zealand won by 6 wickets')).toBeInTheDocument();
      expect(screen.getByText(/1st innings \(england\):/i)).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: /record delivery/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /start 2nd innings/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /simulate next delivery/i })).toBeDisabled();
  });
});
