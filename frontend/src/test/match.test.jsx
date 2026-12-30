import { act, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../context/AuthContext';
import { MatchPage } from '../pages/Match/MatchPage';

const MATCH_ID = '507f1f77bcf86cd799439011';

function makeJwt(payload) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...payload }));
  return `${header}.${body}.signature`;
}

function makeSampleMatch(overrides = {}) {
  return {
    id: MATCH_ID,
    teamA: 'India',
    teamB: 'Australia',
    oversLimit: 20,
    status: 'live',
    currentInnings: 1,
    battingTeam: 'India',
    bowlingTeam: 'Australia',
    totalRuns: 42,
    wickets: 1,
    legalBalls: 24,
    currentOver: 4,
    ballInOver: 0,
    overs: '4.0',
    striker: 'Rohit Sharma',
    nonStriker: 'Virat Kohli',
    lastSeq: 2,
    target: null,
    firstInnings: null,
    winner: null,
    result: null,
    cycleNumber: 1,
    isDemo: true,
    ...overrides,
  };
}

function makeBall(seq, overrides = {}) {
  return {
    id: `ball-${seq}`,
    matchId: MATCH_ID,
    innings: 1,
    seq,
    over: Math.floor((seq - 1) / 6),
    ballNumber: ((seq - 1) % 6) + 1,
    batter: 'Rohit Sharma',
    nonStriker: 'Virat Kohli',
    bowler: 'Mitchell Starc',
    batterRuns: 4,
    extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
    totalRuns: 4,
    isLegal: true,
    deliveryType: 'normal',
    wicket: { isWicket: false, kind: null, dismissedBatter: null, newBatter: null },
    ...overrides,
  };
}

function createFakeWebSocketClass() {
  const instances = [];

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.listeners = new Map();
      this.sent = [];
      this.closed = false;
      instances.push(this);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    emit(type, eventObj = {}) {
      for (const fn of this.listeners.get(type) || []) {
        fn(eventObj);
      }
    }

    send(data) {
      this.sent.push(data);
    }

    close() {
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', { code: 1000 });
    }

    openAndSync(since = 0) {
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open');
      this.emitMessage({
        type: 'sync_complete',
        matchId: MATCH_ID,
        seq: since,
        data: { since, lastSyncedSeq: since, replayedCount: 0 },
      });
    }

    emitMessage(payload) {
      this.emit('message', { data: JSON.stringify(payload) });
    }
  }

  FakeWebSocket.instances = instances;
  return FakeWebSocket;
}

function renderMatchRoute(initialEntry = `/match/demo`, WebSocketImpl) {
  const router = createMemoryRouter(
    [
      {
        path: '/match/:matchId',
        element: <MatchPage WebSocketImpl={WebSocketImpl} />,
      },
      {
        path: '/login',
        element: <h1>Sign In</h1>,
      },
    ],
    { initialEntries: [initialEntry] },
  );

  return render(
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>,
  );
}

function setAuthenticatedFan() {
  const token = makeJwt({ sub: 'fan-1', role: 'fan' });
  window.localStorage.setItem(
    'krikbuzz_live_auth_v1',
    JSON.stringify({
      token,
      user: { id: 'fan-1', name: 'Test Fan', email: 'fan@example.com', role: 'fan' },
    }),
  );
}

describe('Phase 10.3 — Live Match Centre & Real-Time Scoreboard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('shows initial loading state, loads demo match data via /api/matches/demo, and renders scoreboard and recent deliveries', async () => {
    let resolveDemo;
    globalThis.fetch = vi.fn(
      (url) =>
        new Promise((resolve) => {
          if (url.endsWith('/api/matches/demo')) {
            resolveDemo = () =>
              resolve({
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                json: async () => ({ match: makeSampleMatch() }),
              });
          } else if (url.includes(`/api/matches/${MATCH_ID}/balls`)) {
            resolve({
              ok: true,
              status: 200,
              headers: { get: () => 'application/json' },
              json: async () => ({
                balls: [
                  makeBall(1, { batterRuns: 4, totalRuns: 4 }),
                  makeBall(2, {
                    batterRuns: 0,
                    totalRuns: 0,
                    wicket: { isWicket: true, kind: 'bowled', dismissedBatter: 'Shubman Gill' },
                  }),
                ],
              }),
            });
          } else {
            throw new Error(`Unexpected fetch URL: ${url}`);
          }
        }),
    );

    renderMatchRoute('/match/demo');

    expect(screen.getByText(/loading match centre/i)).toBeInTheDocument();
    await waitFor(() => expect(resolveDemo).toBeTypeOf('function'));
    act(() => resolveDemo());

    expect(await screen.findByRole('heading', { name: 'India' })).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getAllByText(/4\.0/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Rohit Sharma')).toBeInTheDocument();
    expect(screen.getByText('#2')).toBeInTheDocument();
    expect(screen.getByText('W')).toBeInTheDocument();
    expect(screen.getByText(/sign in for live updates/i)).toBeInTheDocument();

    // Navigation tabs: all Match Centre tabs enabled
    expect(screen.getByRole('button', { name: /overview/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /predictions/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /leaderboard/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /chat/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /ask match/i })).toBeEnabled();
  });

  it('renders 404 match-not-found state and service-unavailable error state', async () => {
    // 1. Not found
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: { code: 'NOT_FOUND', message: 'Match not found' } }),
    });

    const { unmount } = renderMatchRoute(`/match/${MATCH_ID}`);
    expect(await screen.findByRole('heading', { name: /match unavailable/i })).toBeInTheDocument();
    unmount();

    // 2. Network / backend unavailable
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    renderMatchRoute(`/match/${MATCH_ID}`);
    expect(await screen.findByRole('heading', { name: /unable to load match/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('connects WebSocket with ticket, applies new deliveries, filters duplicates, and recovers sequence gaps', async () => {
    setAuthenticatedFan();
    const FakeWs = createFakeWebSocketClass();

    const ballsDb = [makeBall(1, { batterRuns: 2, totalRuns: 2 }), makeBall(2, { batterRuns: 4, totalRuns: 4 })];
    let matchDb = makeSampleMatch({ totalRuns: 6, legalBalls: 2, currentOver: 0, ballInOver: 2, overs: '0.2', lastSeq: 2 });

    globalThis.fetch = vi.fn(async (url) => {
      if (url.endsWith('/api/auth/ws-ticket')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ticket: 'ws-ticket-123', expiresInSeconds: 30 }),
        };
      }
      if (url.endsWith(`/api/matches/${MATCH_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: matchDb }),
        };
      }
      if (url.includes('/balls')) {
        const sinceMatch = /since=(\d+)/.exec(url);
        const since = sinceMatch ? Number(sinceMatch[1]) : 0;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ balls: ballsDb.filter((b) => b.seq > since) }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { unmount } = renderMatchRoute(`/match/${MATCH_ID}`, FakeWs);

    await waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    const ws = FakeWs.instances[0];
    expect(ws.url).toContain(`matchId=${MATCH_ID}`);
    expect(ws.url).toContain('since=2');
    expect(ws.url).toContain('ticket=ws-ticket-123');

    // Before sync_complete -> status is Connecting
    expect(screen.getByText(/connecting/i)).toBeInTheDocument();

    act(() => ws.openAndSync(2));
    expect((await screen.findAllByText(/^live$/i)).length).toBeGreaterThanOrEqual(2);

    // 1. Deliver seq 3 -> updates scoreboard to 12
    act(() => {
      ws.emitMessage({
        type: 'ball',
        matchId: MATCH_ID,
        seq: 3,
        data: {
          ball: makeBall(3, { batterRuns: 6, totalRuns: 6 }),
          scoreboard: makeSampleMatch({ totalRuns: 12, legalBalls: 3, currentOver: 0, ballInOver: 3, overs: '0.3', lastSeq: 3 }),
        },
      });
    });
    expect(await screen.findByText('12')).toBeInTheDocument();
    expect(screen.getByText('#3')).toBeInTheDocument();

    // 2. Duplicate seq 3 is ignored (does not revert or duplicate)
    act(() => {
      ws.emitMessage({
        type: 'ball',
        matchId: MATCH_ID,
        seq: 3,
        data: {
          ball: makeBall(3, { batterRuns: 6, totalRuns: 6 }),
          scoreboard: makeSampleMatch({ totalRuns: 99, lastSeq: 3 }),
        },
      });
    });
    expect(screen.queryByText('99')).not.toBeInTheDocument();

    // 3. Out-of-order / gap: seq 5 arrives while lastSeq is 3 (seq 4 missed) -> recovers seq 4 via history API
    ballsDb.push(makeBall(3, { batterRuns: 6, totalRuns: 6 }));
    ballsDb.push(makeBall(4, { batterRuns: 1, totalRuns: 1 }));
    ballsDb.push(makeBall(5, { batterRuns: 4, totalRuns: 4 }));
    matchDb = makeSampleMatch({ totalRuns: 17, legalBalls: 5, currentOver: 0, ballInOver: 5, overs: '0.5', lastSeq: 5 });

    act(() => {
      ws.emitMessage({
        type: 'ball',
        matchId: MATCH_ID,
        seq: 5,
        data: {
          ball: makeBall(5, { batterRuns: 4, totalRuns: 4 }),
          scoreboard: matchDb,
        },
      });
    });

    expect(await screen.findByText('17')).toBeInTheDocument();
    expect(screen.getByText('#4')).toBeInTheDocument();
    expect(screen.getByText('#5')).toBeInTheDocument();

    // 4. Leaving match route closes WebSocket cleanly
    unmount();
    expect(ws.closed).toBe(true);
  });

  it('reconnects with last processed seq after socket closure and renders completed match state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setAuthenticatedFan();
    const FakeWs = createFakeWebSocketClass();

    const completedMatch = makeSampleMatch({
      status: 'completed',
      currentInnings: 2,
      target: 150,
      totalRuns: 151,
      wickets: 4,
      legalBalls: 112,
      currentOver: 18,
      ballInOver: 4,
      overs: '18.4',
      lastSeq: 10,
      result: 'India won by 6 wickets',
      firstInnings: {
        battingTeam: 'Australia',
        bowlingTeam: 'India',
        totalRuns: 149,
        wickets: 8,
        legalBalls: 120,
      },
    });

    globalThis.fetch = vi.fn(async (url) => {
      if (url.endsWith('/api/auth/ws-ticket')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ticket: `ticket-${FakeWs.instances.length + 1}` }),
        };
      }
      if (url.endsWith(`/api/matches/${MATCH_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: completedMatch }),
        };
      }
      if (url.includes('/balls')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ balls: [makeBall(10, { batterRuns: 4, totalRuns: 4 })] }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderMatchRoute(`/match/${MATCH_ID}`, FakeWs);

    await waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    expect(screen.getByText('India won by 6 wickets')).toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.getByText('149/8')).toBeInTheDocument();

    const ws1 = FakeWs.instances[0];
    act(() => ws1.openAndSync(10));

    // Simulate unexpected WebSocket drop -> status becomes Reconnecting -> reconnects with since=10
    act(() => {
      ws1.readyState = FakeWs.CLOSED;
      ws1.emit('close', { code: 1006 });
    });

    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    await waitFor(() => expect(FakeWs.instances).toHaveLength(2));
    expect(FakeWs.instances[1].url).toContain('since=10');

    vi.useRealTimers();
  });

  it('renders scoreboard immediately while /balls?limit=60 is pending and keeps match usable if ball history fails', async () => {
    let rejectBalls;
    const requestedUrls = [];

    globalThis.fetch = vi.fn((url) => {
      requestedUrls.push(url);
      if (url.endsWith('/api/matches/demo')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: makeSampleMatch({ totalRuns: 88, wickets: 2, lastSeq: 12 }) }),
        });
      }
      if (url.includes(`/api/matches/${MATCH_ID}/balls`)) {
        return new Promise((_resolve, reject) => {
          rejectBalls = () => reject(new TypeError('Balls endpoint failed'));
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    renderMatchRoute('/match/demo');

    // Scoreboard renders immediately without waiting for ball history
    expect(await screen.findByRole('heading', { name: 'India' })).toBeInTheDocument();
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(requestedUrls.some((u) => u.includes('/balls?limit=60'))).toBe(true);

    // Ball-history failure leaves the scoreboard intact and usable
    await waitFor(() => expect(rejectBalls).toBeTypeOf('function'));
    act(() => rejectBalls());

    expect(screen.getByRole('heading', { name: 'India' })).toBeInTheDocument();
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /unable to load match/i })).not.toBeInTheDocument();
  });
});
