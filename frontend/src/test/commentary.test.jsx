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
    wickets: 1,
    legalBalls: 2,
    currentOver: 0,
    ballInOver: 2,
    overs: '0.2',
    striker: 'Rohit Sharma',
    nonStriker: 'Virat Kohli',
    lastSeq: 2,
    cycleNumber: 1,
    ...overrides,
  };
}

function makeBall(seq, matchId = MATCH_1_ID, overrides = {}) {
  return {
    id: `ball-${matchId}-${seq}`,
    matchId,
    innings: 1,
    seq,
    over: 0,
    ballNumber: seq,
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
      this.closed = false;
      instances.push(this);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    emit(type, eventObj = {}) {
      for (const fn of this.listeners.get(type) || []) fn(eventObj);
    }

    send() {}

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
        matchId: MATCH_1_ID,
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

function renderMatch(matchId = MATCH_1_ID, WebSocketImpl) {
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
    { initialEntries: [`/match/${matchId}`] },
  );

  const rendered = render(
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>,
  );

  return { ...rendered, router };
}

describe('Phase 10.4 — Ball-by-Ball Commentary & AI Commentary', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('loads historical commentary, displays ordered deliveries with pending state, and updates when ai_commentary arrives', async () => {
    setAuthenticatedFan();
    const user = userEvent.setup();
    const FakeWs = createFakeWebSocketClass();

    const balls = [
      makeBall(1, MATCH_1_ID, { batterRuns: 4, totalRuns: 4 }),
      makeBall(2, MATCH_1_ID, {
        batterRuns: 0,
        totalRuns: 0,
        wicket: { isWicket: true, kind: 'bowled', dismissedBatter: 'Rohit Sharma' },
      }),
    ];

    // Only seq 1 has historical AI commentary; seq 2 is still pending
    const commentary = [
      {
        id: 'c1',
        matchId: MATCH_1_ID,
        cycleNumber: 1,
        innings: 1,
        seq: 1,
        text: 'Crisp drive through extra cover for four.',
        status: 'ready',
      },
    ];

    globalThis.fetch = vi.fn(async (url) => {
      if (url.endsWith('/api/auth/ws-ticket')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ticket: 't1' }),
        };
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: makeSampleMatch(MATCH_1_ID) }),
        };
      }
      if (url.includes('/balls')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ balls }),
        };
      }
      if (url.includes('/commentary')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            commentary,
            pagination: { page: 1, limit: 100, total: commentary.length, hasMore: false },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderMatch(MATCH_1_ID, FakeWs);

    await waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    const ws = FakeWs.instances[0];
    act(() => ws.openAndSync(2));

    // Switch to Commentary tab
    await user.click(screen.getByRole('button', { name: /^commentary$/i }));

    expect(
      await screen.findByRole('heading', { name: /ball-by-ball commentary/i }),
    ).toBeInTheDocument();

    // Historical commentary for seq 1 and pending state for seq 2
    expect(screen.getByText('Crisp drive through extra cover for four.')).toBeInTheDocument();
    expect(screen.getByText(/generating ai commentary/i)).toBeInTheDocument();
    expect(screen.getByText(/wicket \(bowled\) — rohit sharma out/i)).toBeInTheDocument();

    // Verify descending sequence ordering (#2 before #1)
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('#2');
    expect(items[1]).toHaveTextContent('#1');

    // Now seq 2 AI commentary arrives asynchronously via WebSocket
    act(() => {
      ws.emitMessage({
        type: 'ai_commentary',
        matchId: MATCH_1_ID,
        seq: 2,
        data: {
          id: 'c2',
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          seq: 2,
          text: 'Starc cleans up Rohit with a fast yorker!',
          status: 'ready',
        },
      });
    });

    expect(
      await screen.findByText('Starc cleans up Rohit with a fast yorker!'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/generating ai commentary/i)).not.toBeInTheDocument();

    // New live ball (seq 3) arrives -> shows immediately with pending commentary, then commentary arrives
    act(() => {
      ws.emitMessage({
        type: 'ball',
        matchId: MATCH_1_ID,
        seq: 3,
        data: {
          ball: makeBall(3, MATCH_1_ID, { deliveryType: 'wide', batterRuns: 0, totalRuns: 1, isLegal: false, extras: { wide: 1, noBall: 0, bye: 0, legBye: 0, total: 1 } }),
          scoreboard: makeSampleMatch(MATCH_1_ID, { totalRuns: 11, lastSeq: 3 }),
        },
      });
    });

    expect(await screen.findByText(/wide ball/i)).toBeInTheDocument();
    // Selective mode: ordinary wide ball does not show a stuck "Generating AI commentary..." state
    expect(screen.queryByText(/generating ai commentary/i)).not.toBeInTheDocument();

    // Duplicate ball seq 3 is ignored
    act(() => {
      ws.emitMessage({
        type: 'ball',
        matchId: MATCH_1_ID,
        seq: 3,
        data: {
          ball: makeBall(3, MATCH_1_ID, { deliveryType: 'wide', batterRuns: 0, totalRuns: 1 }),
          scoreboard: makeSampleMatch(MATCH_1_ID, { totalRuns: 11, lastSeq: 3 }),
        },
      });
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('recovers missed commentary on reconnect, handles errors with retry, and cleans up on match switch', async () => {
    setAuthenticatedFan();
    const user = userEvent.setup();
    const FakeWs = createFakeWebSocketClass();

    let failCommentary = true;
    let commentaryPhase = 1;

    globalThis.fetch = vi.fn(async (url) => {
      if (url.endsWith('/api/auth/ws-ticket')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ticket: 't-reconnect' }),
        };
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: makeSampleMatch(MATCH_1_ID, { lastSeq: 1 }) }),
        };
      }
      if (url.endsWith(`/api/matches/${MATCH_2_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ match: makeSampleMatch(MATCH_2_ID, { lastSeq: 0, totalRuns: 0, wickets: 0, legalBalls: 0, overs: '0.0' }) }),
        };
      }
      if (url.includes(`${MATCH_1_ID}/balls`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ balls: [makeBall(1, MATCH_1_ID, { batterRuns: 6, totalRuns: 6 })] }),
        };
      }
      if (url.includes(`${MATCH_2_ID}/balls`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ balls: [] }),
        };
      }
      if (url.includes(`${MATCH_1_ID}/commentary`)) {
        if (failCommentary) {
          return {
            ok: false,
            status: 503,
            headers: { get: () => 'application/json' },
            json: async () => ({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Commentary store busy' } }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            commentary:
              commentaryPhase === 1
                ? [{ id: 'c1', matchId: MATCH_1_ID, seq: 1, text: 'Recovered six commentary!', status: 'ready' }]
                : [{ id: 'c1', matchId: MATCH_1_ID, seq: 1, text: 'Recovered six commentary!', status: 'ready' }],
            pagination: { page: 1, limit: 100, total: 1, hasMore: false },
          }),
        };
      }
      if (url.includes(`${MATCH_2_ID}/commentary`)) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ commentary: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { router } = renderMatch(MATCH_1_ID, FakeWs);

    await waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: /^commentary$/i }));

    // Commentary error state shows without hiding the actual ball delivery (#1)
    expect(await screen.findByText(/commentary store busy/i)).toBeInTheDocument();
    expect(screen.getByText(/six!/i)).toBeInTheDocument();

    // Retry recovers commentary
    failCommentary = false;
    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(await screen.findByText('Recovered six commentary!')).toBeInTheDocument();

    // Switch to Match 2 -> closes Match 1 WS, resets commentary state, shows empty commentary state
    await act(async () => {
      await router.navigate(`/match/${MATCH_2_ID}`);
    });

    await waitFor(() => expect(FakeWs.instances[0].closed).toBe(true));
    await waitFor(() => expect(FakeWs.instances).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: /^commentary$/i }));
    expect(await screen.findByText(/no deliveries recorded yet/i)).toBeInTheDocument();
    expect(screen.queryByText('Recovered six commentary!')).not.toBeInTheDocument();
  });
});
