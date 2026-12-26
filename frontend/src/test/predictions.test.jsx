import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../context/AuthContext';
import { MatchPage } from '../pages/Match/MatchPage';

const MATCH_1_ID = '507f1f77bcf86cd799439011';
const MATCH_2_ID = '507f1f77bcf86cd799439022';

function makeJwt(payload) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  return `${header}.${body}.signature`;
}

function setAuthenticatedFan(userId = 'fan-1', name = 'Test Fan') {
  const token = makeJwt({ sub: userId, role: 'fan' });
  window.localStorage.setItem(
    'krikbuzz_live_auth_v1',
    JSON.stringify({
      token,
      user: { id: userId, name, email: `${userId}@example.com`, role: 'fan' },
    }),
  );
}

function makeSampleMatch(id = MATCH_1_ID, overrides = {}) {
  return {
    id,
    teamA: id === MATCH_1_ID ? 'India' : 'England',
    teamB: id === MATCH_1_ID ? 'Australia' : 'New Zealand',
    oversLimit: 20,
    status: 'live',
    currentInnings: 1,
    battingTeam: id === MATCH_1_ID ? 'India' : 'England',
    bowlingTeam: id === MATCH_1_ID ? 'Australia' : 'New Zealand',
    totalRuns: 10,
    wickets: 0,
    legalBalls: 2,
    currentOver: 0,
    ballInOver: 2,
    overs: '0.2',
    lockedOver: 1,
    striker: 'Rohit Sharma',
    nonStriker: 'Virat Kohli',
    lastSeq: 2,
    cycleNumber: 1,
    ...overrides,
  };
}

function createFakeWebSocketClass() {
  const instances = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      this.sent = [];
      instances.push(this);
      queueMicrotask(() => {
        this.emit('open', {});
      });
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    send(data) {
      this.sent.push(JSON.parse(data));
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', {});
    }

    emit(type, payload) {
      const fns = this.listeners.get(type);
      if (!fns) return;
      for (const fn of fns) {
        fn(payload);
      }
    }

    emitJson(msg) {
      this.emit('message', { data: JSON.stringify(msg) });
    }
  }

  return { FakeWebSocket, instances };
}

function renderMatchRoute(initialPath, WebSocketImpl) {
  const router = createMemoryRouter(
    [
      { path: '/match/:matchId', element: <MatchPage WebSocketImpl={WebSocketImpl} /> },
      { path: '/login', element: <div>Login Route</div> },
      { path: '/signup', element: <div>Signup Route</div> },
    ],
    { initialEntries: [initialPath] },
  );

  return {
    router,
    ...render(
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>,
    ),
  };
}

function jsonResponse(body, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

describe('Phase 10.5 — Predictions & Live Leaderboard', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('renders all 3 buckets, submits a prediction, prevents duplicate clicks, and updates on settlement', async () => {
    setAuthenticatedFan('fan-1', 'Test Fan');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let resolvePredictionPost;
    const predictionPostPromise = new Promise((resolve) => {
      resolvePredictionPost = resolve;
    });
    let myPredCalls = 0;
    let settledOnBackend = false;

    const fetchMock = vi.fn((url, init) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID, { lockedOver: 1 }) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/commentary`)) {
        return jsonResponse({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/predictions/me`)) {
        myPredCalls += 1;
        if (settledOnBackend) {
          return jsonResponse({
            matchId: MATCH_1_ID,
            cycleNumber: 1,
            predictions: [
              {
                id: 'pred-1',
                matchId: MATCH_1_ID,
                cycleNumber: 1,
                innings: 1,
                over: 2,
                bucket: 1,
                status: 'settled',
                actualRuns: 8,
                actualBucket: 1,
                pointsAwarded: 10,
              },
            ],
          });
        }
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, predictions: [] });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-1' });
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}/predictions`) && init?.method === 'POST') {
        return predictionPostPromise;
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    const predictionsTab = await screen.findByRole('button', { name: 'Predictions' });
    await user.click(predictionsTab);

    expect(screen.getByText('Innings 1 · Over 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /0–5 runs/i })).toBeInTheDocument();
    const bucket1 = screen.getByRole('button', { name: /6–10 runs/i });
    expect(bucket1).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /11\+ runs/i })).toBeInTheDocument();

    await user.click(bucket1);
    expect(bucket1).toHaveAttribute('aria-pressed', 'true');

    const submitBtn = screen.getByRole('button', { name: /Lock Prediction for Over 2/i });
    await user.click(submitBtn);

    // Prevent duplicate submissions while in flight
    await waitFor(() => {
      const postCalls = fetchMock.mock.calls.filter(
        ([u, i]) => u.endsWith(`/api/matches/${MATCH_1_ID}/predictions`) && i?.method === 'POST',
      );
      expect(postCalls).toHaveLength(1);
    });
    expect(submitBtn).toBeDisabled();

    // Resolve backend 201 Created
    await act(async () => {
      resolvePredictionPost(
        jsonResponse(
          {
            prediction: {
              id: 'pred-1',
              matchId: MATCH_1_ID,
              cycleNumber: 1,
              innings: 1,
              over: 2,
              bucket: 1,
              status: 'pending',
              pointsAwarded: null,
              actualRuns: null,
            },
          },
          201,
        ),
      );
    });

    expect(await screen.findByText(/Prediction locked in for Over 2/i)).toBeInTheDocument();
    expect(screen.getByText('Pending Over Start')).toBeInTheDocument();

    // WebSocket prediction_locked marks over 2 as locked
    await act(async () => {
      instances[0].emitJson({
        type: 'prediction_locked',
        matchId: MATCH_1_ID,
        seq: 3,
        data: { matchId: MATCH_1_ID, cycleNumber: 1, innings: 1, over: 2 },
      });
    });

    expect(await screen.findByText('In Progress · Locked')).toBeInTheDocument();

    // WebSocket prediction_settled refreshes authoritative settled points from backend
    settledOnBackend = true;
    await act(async () => {
      instances[0].emitJson({
        type: 'prediction_settled',
        matchId: MATCH_1_ID,
        seq: 9,
        data: {
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          over: 2,
          actualRuns: 8,
          actualBucket: 1,
          settledCount: 1,
        },
      });
    });

    expect(await screen.findByText('+10 pts')).toBeInTheDocument();
    expect(screen.getByText(/Actual: 8 runs \(6–10 runs\)/i)).toBeInTheDocument();
    expect(myPredCalls).toBeGreaterThanOrEqual(2);
  });

  it('requires authentication for predictions and preserves match route in login link', async () => {
    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const user = userEvent.setup();
    renderMatchRoute(`/match/${MATCH_1_ID}`);

    const predictionsTab = await screen.findByRole('button', { name: 'Predictions' });
    await user.click(predictionsTab);

    const signInLink = screen.getByRole('link', { name: /Sign in to Predict/i });
    expect(signInLink).toHaveAttribute('href', '/login');
    expect(screen.getByRole('button', { name: /0–5 runs/i })).toBeDisabled();
  });

  it('handles locked-over 409 errors, network failures, and innings/completed transitions', async () => {
    setAuthenticatedFan('fan-1', 'Test Fan');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let postAttempt = 0;
    const fetchMock = vi.fn((url, init) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID, { lockedOver: 1 }) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/commentary`)) {
        return jsonResponse({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/predictions/me`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, predictions: [] });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-2' });
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}/predictions`) && init?.method === 'POST') {
        postAttempt += 1;
        if (postAttempt === 1) {
          return Promise.reject(new TypeError('Network failure'));
        }
        return jsonResponse(
          { error: { code: 'OVER_LOCKED', message: 'Over 2 has already started and is locked' } },
          409,
        );
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Predictions' }));
    await user.click(screen.getByRole('button', { name: /0–5 runs/i }));
    await user.click(screen.getByRole('button', { name: /Lock Prediction for Over 2/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to reach the Krikbuzz Live server/i);

    // Second attempt receives 409 OVER_LOCKED and locks UI
    await user.click(screen.getByRole('button', { name: /Lock Prediction for Over 2/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/locked/i);
    expect(screen.getByText('Over Locked')).toBeInTheDocument();

    // Innings transition via match_status moves to Innings 2 Over 1
    await act(async () => {
      instances[0].emitJson({
        type: 'match_status',
        matchId: MATCH_1_ID,
        seq: 50,
        data: {
          scoreboard: {
            matchId: MATCH_1_ID,
            status: 'live',
            currentInnings: 2,
            lockedOver: 0,
            currentOver: 0,
            cycleNumber: 1,
          },
        },
      });
    });

    expect(await screen.findByText('Innings 2 · Over 1')).toBeInTheDocument();
    expect(screen.getByText('Window Open')).toBeInTheDocument();

    // Completed match disables prediction window
    await act(async () => {
      instances[0].emitJson({
        type: 'match_status',
        matchId: MATCH_1_ID,
        seq: 51,
        data: {
          scoreboard: {
            matchId: MATCH_1_ID,
            status: 'completed',
            currentInnings: 2,
            lockedOver: 1,
            cycleNumber: 1,
          },
        },
      });
    });

    expect(await screen.findByText('Match Completed')).toBeInTheDocument();
  });

  it('renders leaderboard ordering, current-user highlight, empty/error/retry states, and live WS updates with deduplication', async () => {
    setAuthenticatedFan('fan-2', 'Riya');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let leaderboardCalls = 0;
    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/commentary`)) {
        return jsonResponse({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        leaderboardCalls += 1;
        if (leaderboardCalls === 1) {
          return jsonResponse({ error: { message: 'Leaderboard temporarily unavailable' } }, 503);
        }
        return jsonResponse({
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          leaderboard: [
            { rank: 1, userId: 'fan-1', name: 'Aarav', totalPoints: 20, settledPredictions: 2, exactHits: 2, adjacentHits: 0 },
            { rank: 2, userId: 'fan-2', name: 'Riya', totalPoints: 13, settledPredictions: 2, exactHits: 1, adjacentHits: 1 },
          ],
        });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-3' });
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Leaderboard' }));

    // Error state & retry
    expect(await screen.findByRole('alert')).toHaveTextContent('Leaderboard temporarily unavailable');
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Aarav')).toBeInTheDocument();
    expect(screen.getByText('Riya')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument();

    // Live leaderboard_updated WS event flips rank 1 & 2
    await act(async () => {
      instances[0].emitJson({
        type: 'leaderboard_updated',
        matchId: MATCH_1_ID,
        seq: 12,
        data: {
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          over: 2,
          topEntries: [
            { rank: 1, userId: 'fan-2', name: 'Riya', totalPoints: 23, settledPredictions: 3, exactHits: 2, adjacentHits: 1 },
            { rank: 2, userId: 'fan-1', name: 'Aarav', totalPoints: 20, settledPredictions: 3, exactHits: 2, adjacentHits: 0 },
          ],
        },
      });
    });

    expect(await screen.findByText('23')).toBeInTheDocument();

    // Duplicate leaderboard_updated event with same key is safely ignored
    await act(async () => {
      instances[0].emitJson({
        type: 'leaderboard_updated',
        matchId: MATCH_1_ID,
        seq: 12,
        data: {
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          over: 2,
          topEntries: [],
        },
      });
    });

    expect(screen.getByText('Riya')).toBeInTheDocument();
  });

  it('cleans up WebSocket and resets prediction/leaderboard state when switching matches', async () => {
    setAuthenticatedFan('fan-1', 'Test Fan');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.endsWith(`/api/matches/${MATCH_2_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_2_ID, { lockedOver: 3 }) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`) || url.includes(`/api/matches/${MATCH_2_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes('/commentary')) {
        return jsonResponse({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          leaderboard: [{ rank: 1, userId: 'fan-9', name: 'Match1Leader', totalPoints: 10, settledPredictions: 1, exactHits: 1, adjacentHits: 0 }],
        });
      }
      if (url.includes(`/api/matches/${MATCH_2_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_2_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-switch' });
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Leaderboard' }));
    expect(await screen.findByText('Match1Leader')).toBeInTheDocument();

    await act(async () => {
      await router.navigate(`/match/${MATCH_2_ID}`);
    });

    await waitFor(() => {
      expect(instances[0].readyState).toBe(FakeWebSocket.CLOSED);
    });

    await user.click(await screen.findByRole('button', { name: 'Predictions' }));
    expect(screen.getByText('Innings 1 · Over 4')).toBeInTheDocument();
  });

  it('loads personal prediction history from API without sessionStorage and updates on match switch', async () => {
    setAuthenticatedFan('fan-1', 'Test Fan');
    window.sessionStorage.clear();
    const { FakeWebSocket } = createFakeWebSocketClass();
    const user = userEvent.setup();

    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID, { lockedOver: 2 }) });
      }
      if (url.endsWith(`/api/matches/${MATCH_2_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_2_ID, { lockedOver: 1 }) });
      }
      if (url.includes('/balls')) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes('/commentary')) {
        return jsonResponse({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } });
      }
      if (url.includes('/leaderboard')) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/predictions/me`)) {
        return jsonResponse({
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          predictions: [
            {
              id: 'p-1',
              matchId: MATCH_1_ID,
              cycleNumber: 1,
              innings: 1,
              over: 1,
              bucket: 0,
              status: 'settled',
              actualRuns: 3,
              actualBucket: 0,
              pointsAwarded: 10,
            },
          ],
        });
      }
      if (url.includes(`/api/matches/${MATCH_2_ID}/predictions/me`)) {
        return jsonResponse({
          matchId: MATCH_2_ID,
          cycleNumber: 1,
          predictions: [
            {
              id: 'p-2',
              matchId: MATCH_2_ID,
              cycleNumber: 1,
              innings: 1,
              over: 2,
              bucket: 2,
              status: 'pending',
              actualRuns: null,
              actualBucket: null,
              pointsAwarded: 0,
            },
          ],
        });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-hist' });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Predictions' }));
    expect(await screen.findByText('+10 pts')).toBeInTheDocument();
    expect(screen.getByText(/Actual: 3 runs \(0–5 runs\)/i)).toBeInTheDocument();

    // Switch to Match 2 -> Match 1 predictions replaced by Match 2 predictions
    await act(async () => {
      await router.navigate(`/match/${MATCH_2_ID}`);
    });

    await user.click(await screen.findByRole('button', { name: 'Predictions' }));
    expect(await screen.findByText('Submitted: 11+ runs')).toBeInTheDocument();
    expect(screen.queryByText('+10 pts')).not.toBeInTheDocument();
  });
});
