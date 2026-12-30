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

function setAuthenticatedFan(userId = 'fan-1', name = 'Aarav') {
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
    totalRuns: 45,
    wickets: 1,
    legalBalls: 24,
    currentOver: 4,
    ballInOver: 0,
    overs: '4.0',
    lockedOver: 4,
    striker: 'Virat Kohli',
    nonStriker: 'Rohit Sharma',
    lastSeq: 24,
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

describe('Phase 10.8 — Cross-Feature Match Centre Integration', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('maintains a single WebSocket across all 6 tabs, processes simultaneous events, and keeps Scoreboard live', async () => {
    setAuthenticatedFan('fan-1', 'Aarav');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let resolveInn1Summary;
    const inn1SummaryPromise = new Promise((resolve) => {
      resolveInn1Summary = resolve;
    });

    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.endsWith(`/api/matches/${MATCH_2_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_2_ID, { totalRuns: 12, lastSeq: 6 }) });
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
      if (url.includes('/chat')) {
        return jsonResponse({ messages: [], hasMore: false, nextCursor: null });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/summary`) && url.includes('innings=1')) {
        return inn1SummaryPromise;
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/summary`) && url.includes('innings=2')) {
        return jsonResponse({
          status: 'ready',
          summary: {
            id: 'sum-inn-2',
            matchId: MATCH_1_ID,
            cycleNumber: 1,
            innings: 2,
            overview: 'Innings 2 chase underway.',
            highlights: ['Highlight A', 'Highlight B', 'Highlight C'],
          },
        });
      }
      if (url.includes(`/api/matches/${MATCH_2_ID}/summary`)) {
        return jsonResponse({ status: 'pending', summary: null });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-int' });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    expect(await screen.findByText('45')).toBeInTheDocument();
    await waitFor(() => expect(instances).toHaveLength(1));

    // Switch to Chat tab while simultaneous ball + commentary + chat + leaderboard events arrive
    await user.click(screen.getByRole('button', { name: 'Chat' }));

    await act(async () => {
      instances[0].emitJson({
        type: 'ball',
        matchId: MATCH_1_ID,
        seq: 25,
        data: {
          ball: {
            id: 'b-25',
            matchId: MATCH_1_ID,
            innings: 1,
            seq: 25,
            over: 4,
            ballNumber: 1,
            batter: 'Virat Kohli',
            nonStriker: 'Rohit Sharma',
            bowler: 'Mitchell Starc',
            batterRuns: 6,
            extras: { wide: 0, noBall: 0, bye: 0, legBye: 0, total: 0 },
            totalRuns: 6,
            isLegal: true,
            deliveryType: 'normal',
            wicket: { isWicket: false },
          },
          scoreboard: {
            matchId: MATCH_1_ID,
            totalRuns: 51,
            wickets: 1,
            legalBalls: 25,
            currentOver: 4,
            ballInOver: 1,
            overs: '4.1',
            lockedOver: 5,
            lastSeq: 25,
          },
        },
      });
      instances[0].emitJson({
        type: 'ai_commentary',
        matchId: MATCH_1_ID,
        seq: 25,
        data: { seq: 25, text: 'Kohli launches Starc over long-on!' },
      });
      instances[0].emitJson({
        type: 'chat_message',
        matchId: MATCH_1_ID,
        data: {
          id: 'c-1',
          messageId: 'chat-1',
          matchId: MATCH_1_ID,
          text: 'Massive six from Kohli!',
          status: 'accepted',
          createdAt: '2026-12-22T09:10:00.000Z',
          user: { id: 'fan-2', name: 'Riya' },
        },
      });
      instances[0].emitJson({
        type: 'leaderboard_updated',
        matchId: MATCH_1_ID,
        seq: 25,
        data: {
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          over: 4,
          topEntries: [
            { rank: 1, userId: 'fan-1', name: 'Aarav', totalPoints: 10, settledPredictions: 1, exactHits: 1, adjacentHits: 0 },
          ],
        },
      });
    });

    // Scoreboard aside updated live while on Chat tab
    expect(await screen.findByText('51')).toBeInTheDocument();
    expect(screen.getByText('Massive six from Kohli!')).toBeInTheDocument();

    // Commentary tab shows ball 25 + AI commentary
    await user.click(screen.getByRole('button', { name: 'Commentary' }));
    expect(await screen.findByText('Kohli launches Starc over long-on!')).toBeInTheDocument();

    // Leaderboard tab shows live WS update
    await user.click(screen.getByRole('button', { name: 'Leaderboard' }));
    expect(await screen.findByText('Aarav')).toBeInTheDocument();

    // Predictions tab reflects lockedOver: 5 -> Over 6 open
    await user.click(screen.getByRole('button', { name: 'Predictions' }));
    expect(await screen.findByText('Innings 1 · Over 6')).toBeInTheDocument();

    // Ask Match tab: switch to Innings 2 while Innings 1 summary is still pending; delayed Inn 1 response must NOT overwrite Inn 2
    await user.click(screen.getByRole('button', { name: 'Ask Match' }));
    await user.click(screen.getByRole('button', { name: 'Inn 2' }));
    expect(await screen.findByText('Innings 2 chase underway.')).toBeInTheDocument();

    await act(async () => {
      resolveInn1Summary(
        jsonResponse({
          status: 'ready',
          summary: {
            id: 'sum-inn-1',
            matchId: MATCH_1_ID,
            cycleNumber: 1,
            innings: 1,
            overview: 'Stale Innings 1 overview',
            highlights: ['Stale 1', 'Stale 2', 'Stale 3'],
          },
        }),
      );
    });

    expect(screen.getByText('Innings 2 chase underway.')).toBeInTheDocument();
    expect(screen.queryByText('Stale Innings 1 overview')).not.toBeInTheDocument();

    // Still only 1 WebSocket connection created for Match 1
    expect(instances).toHaveLength(1);

    // Switch to Match 2 -> closes old socket, opens new one, resets state
    await act(async () => {
      await router.navigate(`/match/${MATCH_2_ID}`);
    });

    await waitFor(() => {
      expect(instances[0].readyState).toBe(FakeWebSocket.CLOSED);
      expect(instances).toHaveLength(2);
    });
    expect(await screen.findByText('12')).toBeInTheDocument();
  });

  it('lazy-loads Match Centre tabs on first visit, avoids refetching on tab switch, and isolates tab errors', async () => {
    setAuthenticatedFan('fan-1', 'Aarav');
    const user = userEvent.setup();
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const requestedUrls = [];

    const match1 = {
      id: MATCH_1_ID,
      teamA: 'India',
      teamB: 'Australia',
      oversLimit: 20,
      status: 'live',
      currentInnings: 1,
      battingTeam: 'India',
      bowlingTeam: 'Australia',
      totalRuns: 45,
      wickets: 1,
      legalBalls: 24,
      currentOver: 4,
      ballInOver: 0,
      overs: '4.0',
      lockedOver: 4,
      cycleNumber: 3,
      striker: 'Virat Kohli',
      nonStriker: 'Rohit Sharma',
      lastSeq: 24,
    };

    const fetchMock = vi.fn(async (url) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);

      if (urlStr.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: match1 });
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (urlStr.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ticket-lazy' });
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/commentary`)) {
        return jsonResponse({ error: { message: 'Commentary down' } }, 503);
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 3, leaderboard: [] });
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/chat`)) {
        return jsonResponse({ messages: [], hasMore: false, nextCursor: null });
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/predictions/me`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 3, predictions: [] });
      }
      if (urlStr.includes(`/api/matches/${MATCH_1_ID}/summary`)) {
        return jsonResponse({ status: 'pending', summary: null });
      }
      return jsonResponse({ error: { message: 'Unexpected URL' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    // Overview renders scoreboard immediately WITHOUT calling any inactive tab endpoints.
    expect(await screen.findByText('45')).toBeInTheDocument();
    await waitFor(() => expect(instances).toHaveLength(1));
    expect(requestedUrls.some((u) => u.includes('/commentary'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/leaderboard'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/chat'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/predictions/me'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/summary'))).toBe(false);

    // Open Commentary -> fetches with cycleNumber=3 and shows isolated error without breaking Scoreboard
    await user.click(screen.getByRole('button', { name: 'Commentary' }));
    expect(await screen.findByText(/Commentary down/i)).toBeInTheDocument();
    expect(screen.getByText('45')).toBeInTheDocument();

    const commentaryCallsAfterFirstOpen = requestedUrls.filter((u) => u.includes('/commentary'));
    expect(commentaryCallsAfterFirstOpen).toHaveLength(1);
    expect(commentaryCallsAfterFirstOpen[0]).toContain('cycleNumber=3');

    // Open Leaderboard -> fetches once; switching back to Commentary does NOT refetch commentary
    await user.click(screen.getByRole('button', { name: 'Leaderboard' }));
    await waitFor(() => {
      expect(requestedUrls.filter((u) => u.includes('/leaderboard'))).toHaveLength(1);
    });
    await user.click(screen.getByRole('button', { name: 'Commentary' }));
    expect(requestedUrls.filter((u) => u.includes('/commentary'))).toHaveLength(1);

    // Chat, Predictions, Ask Match each load once on first open
    await user.click(screen.getByRole('button', { name: 'Chat' }));
    await waitFor(() => {
      expect(requestedUrls.filter((u) => u.includes('/chat'))).toHaveLength(1);
    });
    await user.click(screen.getByRole('button', { name: 'Predictions' }));
    await waitFor(() => {
      expect(requestedUrls.filter((u) => u.includes('/predictions/me'))).toHaveLength(1);
    });
    await user.click(screen.getByRole('button', { name: 'Ask Match' }));
    await waitFor(() => {
      expect(requestedUrls.filter((u) => u.includes('/summary'))).toHaveLength(1);
    });

    // Switching back to Leaderboard does NOT refetch leaderboard
    await user.click(screen.getByRole('button', { name: 'Leaderboard' }));
    expect(requestedUrls.filter((u) => u.includes('/leaderboard'))).toHaveLength(1);
  });
});
