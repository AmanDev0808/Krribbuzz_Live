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
    totalRuns: 84,
    wickets: 2,
    legalBalls: 54,
    currentOver: 9,
    ballInOver: 0,
    overs: '9.0',
    lockedOver: 9,
    striker: 'Virat Kohli',
    nonStriker: 'KL Rahul',
    lastSeq: 54,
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

describe('Phase 10.6 & 10.7 — Fan Chat, Ask Match & AI Summary', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('loads chat history, sends message, deduplicates WS event before HTTP response, and recovers on reconnect', async () => {
    setAuthenticatedFan('fan-1', 'Aarav');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let resolveChatPost;
    const chatPostPromise = new Promise((resolve) => {
      resolveChatPost = resolve;
    });
    let chatHistoryCalls = 0;

    const fetchMock = vi.fn((url, init) => {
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
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/summary`)) {
        return jsonResponse({ status: 'pending', summary: null });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/chat`) && (!init?.method || init.method === 'GET')) {
        chatHistoryCalls += 1;
        if (chatHistoryCalls === 1) {
          return jsonResponse({
            messages: [
              {
                id: 'm-1',
                messageId: 'msg-1',
                matchId: MATCH_1_ID,
                text: 'Great powerplay!',
                status: 'accepted',
                createdAt: '2026-12-22T09:00:00.000Z',
                user: { id: 'fan-2', name: 'Riya' },
              },
            ],
            hasMore: false,
            nextCursor: null,
          });
        }
        return jsonResponse({
          messages: [
            {
              id: 'm-3',
              messageId: 'msg-3',
              matchId: MATCH_1_ID,
              text: 'Missed while reconnecting',
              status: 'accepted',
              createdAt: '2026-12-22T09:05:00.000Z',
              user: { id: 'fan-3', name: 'Kabir' },
            },
          ],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}/chat`) && init?.method === 'POST') {
        return chatPostPromise;
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-chat' });
      }
      return jsonResponse({ error: { message: 'Unexpected request' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Chat' }));
    expect(await screen.findByText('Great powerplay!')).toBeInTheDocument();
    expect(screen.getByText('Riya')).toBeInTheDocument();

    const input = screen.getByLabelText('Chat message');
    await user.type(input, 'What a six!');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // WS arrives before HTTP 201 resolves
    const sentMsg = {
      id: 'm-2',
      messageId: 'msg-2',
      matchId: MATCH_1_ID,
      text: 'What a six!',
      status: 'accepted',
      createdAt: '2026-12-22T09:01:00.000Z',
      user: { id: 'fan-1', name: 'Aarav' },
    };

    await act(async () => {
      instances[0].emitJson({
        type: 'chat_message',
        matchId: MATCH_1_ID,
        data: sentMsg,
      });
    });

    expect(await screen.findByText('What a six!')).toBeInTheDocument();
    expect(screen.getByText('Aarav (You)')).toBeInTheDocument();

    // Duplicate WS event + HTTP 201 resolution should not duplicate the message
    await act(async () => {
      instances[0].emitJson({
        type: 'chat_message',
        matchId: MATCH_1_ID,
        data: sentMsg,
      });
      resolveChatPost(jsonResponse({ message: sentMsg }, 201));
    });

    await waitFor(() => {
      expect(screen.getAllByText('What a six!')).toHaveLength(1);
    });
    expect(input).toHaveValue('');

    // Reconnection sync_complete recovers missed messages
    await act(async () => {
      instances[0].emitJson({
        type: 'sync_complete',
        matchId: MATCH_1_ID,
        data: { matchId: MATCH_1_ID, lastSeq: 54 },
      });
    });

    expect(await screen.findByText('Missed while reconnecting')).toBeInTheDocument();
  });

  it('handles moderation 422, rate-limit 429, network failure while preserving draft, and unauthenticated gating', async () => {
    const { FakeWebSocket } = createFakeWebSocketClass();
    const user = userEvent.setup();

    // First verify unauthenticated gating
    const unauthFetch = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/balls`)) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/leaderboard`)) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', unauthFetch);

    const firstRender = renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);
    await user.click(await screen.findByRole('button', { name: 'Chat' }));
    expect(screen.getByRole('link', { name: /Sign in to Chat/i })).toHaveAttribute('href', '/login');
    firstRender.unmount();

    // Now test authenticated moderation, rate limit, and network errors
    setAuthenticatedFan('fan-1', 'Aarav');
    let postCount = 0;
    const authFetch = vi.fn((url, init) => {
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
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/summary`)) {
        return jsonResponse({ status: 'pending', summary: null });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/chat`) && (!init?.method || init.method === 'GET')) {
        return jsonResponse({ messages: [], hasMore: false, nextCursor: null });
      }
      if (url.endsWith(`/api/matches/${MATCH_1_ID}/chat`) && init?.method === 'POST') {
        postCount += 1;
        if (postCount === 1) {
          return jsonResponse(
            { error: { code: 'CONTENT_MODERATION_REJECTED', message: 'Message violates community guidelines' } },
            422,
          );
        }
        if (postCount === 2) {
          return jsonResponse(
            { error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded: max 5 messages per 10s' } },
            429,
          );
        }
        if (postCount === 3) {
          return jsonResponse(
            { error: { code: 'MODERATION_UNAVAILABLE', message: 'Message moderation is temporarily unavailable' } },
            503,
          );
        }
        return Promise.reject(new TypeError('Network failure'));
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-err' });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', authFetch);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);
    await user.click(await screen.findByRole('button', { name: 'Chat' }));

    const input = await screen.findByLabelText('Chat message');
    await user.type(input, 'Keep my draft');

    // 422 moderation rejection preserves draft
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/community guidelines/i);
    expect(input).toHaveValue('Keep my draft');

    // 429 rate limit preserves draft
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Rate limit exceeded/i);
    expect(input).toHaveValue('Keep my draft');

    // 503 moderation unavailable preserves draft and shows retry hint
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const unavailableAlert = await screen.findByRole('alert');
    expect(unavailableAlert).toHaveTextContent(/temporarily unavailable/i);
    expect(unavailableAlert).toHaveTextContent(/draft has been kept/i);
    expect(unavailableAlert).toHaveAttribute('data-error-type', 'unavailable');
    expect(input).toHaveValue('Keep my draft');

    // Network failure preserves draft
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to reach the Krikbuzz Live server/i);
    expect(input).toHaveValue('Keep my draft');
  });

  it('handles Ask Match questions, errors with retry, unsupported questions, and AI Innings Summary states', async () => {
    setAuthenticatedFan('fan-1', 'Aarav');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let askAttempt = 0;
    let summaryAttempt = 0;

    const fetchMock = vi.fn((url, init) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.endsWith(`/api/matches/${MATCH_2_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_2_ID) });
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
      if (url.endsWith(`/api/matches/${MATCH_1_ID}/ask`) && init?.method === 'POST') {
        askAttempt += 1;
        if (askAttempt === 1) {
          return Promise.reject(new TypeError('Network failure'));
        }
        if (askAttempt === 2) {
          return jsonResponse({ answer: 'India is 84/2 after 9.0 overs.', source: 'ai_provider' });
        }
        return jsonResponse({
          answer: 'That information is not available in the verified match facts.',
          source: 'deterministic_fallback',
        });
      }
      if (url.includes(`/api/matches/${MATCH_1_ID}/summary`)) {
        summaryAttempt += 1;
        if (summaryAttempt === 1) {
          return jsonResponse({ error: { message: 'Summary service unavailable' } }, 503);
        }
        if (summaryAttempt === 2) {
          return jsonResponse({ status: 'pending', summary: null });
        }
        return jsonResponse({
          status: 'ready',
          summary: {
            id: 'sum-1',
            matchId: MATCH_1_ID,
            cycleNumber: 1,
            innings: 1,
            overview: 'India posted a strong total led by Virat Kohli.',
            highlights: [
              'Powerplay yielded 52/1 in 6 overs.',
              'Kohli anchored the middle overs with crisp boundaries.',
              'Australia struck twice late in the innings.',
            ],
          },
        });
      }
      if (url.includes(`/api/matches/${MATCH_2_ID}/summary`)) {
        return jsonResponse({ status: 'pending', summary: null });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-ask' });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { router } = renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    await user.click(await screen.findByRole('button', { name: 'Ask Match' }));

    // Summary starts with 503 error -> Retry -> pending -> Refresh -> 3 highlights
    expect(await screen.findByText('Summary service unavailable')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    expect(await screen.findByText(/Innings 1 summary is pending/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('India posted a strong total led by Virat Kohli.')).toBeInTheDocument();
    expect(screen.getByText('Powerplay yielded 52/1 in 6 overs.')).toBeInTheDocument();
    expect(screen.getByText('Kohli anchored the middle overs with crisp boundaries.')).toBeInTheDocument();
    expect(screen.getByText('Australia struck twice late in the innings.')).toBeInTheDocument();

    // Ask Match suggested chip -> network failure -> Retry -> grounded answer
    await user.click(screen.getByRole('button', { name: 'How many runs have been scored?' }));
    expect(await screen.findByText(/Unable to reach the Krikbuzz Live server/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('India is 84/2 after 9.0 overs.')).toBeInTheDocument();
    expect(screen.getByText('AI Answer')).toBeInTheDocument();

    // Unsupported question keeps previous Q&A visible and distinguishes fallback source
    const askInput = screen.getByLabelText('Ask a question about the match');
    await user.type(askInput, 'Who will win next year?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(
      await screen.findByText('That information is not available in the verified match facts.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Match Data Fallback')).toBeInTheDocument();
    expect(screen.getByText('India is 84/2 after 9.0 overs.')).toBeInTheDocument();

    // Switching matches resets Q&A and summary state
    await act(async () => {
      await router.navigate(`/match/${MATCH_2_ID}`);
    });
    await waitFor(() => {
      expect(instances[0].readyState).toBe(FakeWebSocket.CLOSED);
    });
    await user.click(await screen.findByRole('button', { name: 'Ask Match' }));
    expect(screen.queryByText('India is 84/2 after 9.0 overs.')).not.toBeInTheDocument();
    expect(await screen.findByText(/Innings 1 summary is pending/i)).toBeInTheDocument();
  });

  it('preserves pre-visit WebSocket chat messages and protects WebSocket innings summary from stale HTTP responses', async () => {
    setAuthenticatedFan('fan-1', 'Aarav');
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    const user = userEvent.setup();

    let resolveChatHistory;
    const chatHistoryPromise = new Promise((resolve) => {
      resolveChatHistory = resolve;
    });

    let resolveSummaryHttp;
    const summaryHttpPromise = new Promise((resolve) => {
      resolveSummaryHttp = resolve;
    });

    const fetchMock = vi.fn((url) => {
      if (url.endsWith(`/api/matches/${MATCH_1_ID}`)) {
        return jsonResponse({ match: makeSampleMatch(MATCH_1_ID) });
      }
      if (url.includes('/balls')) {
        return jsonResponse({ balls: [] });
      }
      if (url.includes('/leaderboard')) {
        return jsonResponse({ matchId: MATCH_1_ID, cycleNumber: 1, leaderboard: [] });
      }
      if (url.includes('/chat')) {
        return chatHistoryPromise;
      }
      if (url.includes('/summary')) {
        return summaryHttpPromise;
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: 'ws-ticket-compat' });
      }
      return jsonResponse({ error: { message: 'Unexpected URL' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderMatchRoute(`/match/${MATCH_1_ID}`, FakeWebSocket);

    expect(await screen.findByText('84')).toBeInTheDocument();
    await waitFor(() => expect(instances).toHaveLength(1));

    // Deliver WS chat message and WS innings summary BEFORE opening Chat or Ask Match tabs
    await act(async () => {
      instances[0].emitJson({
        type: 'chat_message',
        matchId: MATCH_1_ID,
        data: {
          id: 'ws-msg-1',
          messageId: 'ws-msg-1',
          matchId: MATCH_1_ID,
          text: 'Arrived before Chat tab opened!',
          status: 'accepted',
          createdAt: '2026-12-30T10:00:00.000Z',
          user: { id: 'fan-2', name: 'Riya' },
        },
      });
      instances[0].emitJson({
        type: 'ai_innings_summary',
        matchId: MATCH_1_ID,
        data: {
          matchId: MATCH_1_ID,
          cycleNumber: 1,
          innings: 1,
          summary: {
            id: 'ws-sum-1',
            matchId: MATCH_1_ID,
            cycleNumber: 1,
            innings: 1,
            overview: 'WS Summary arrived before tab open.',
            highlights: ['WS H1', 'WS H2', 'WS H3'],
          },
        },
      });
    });

    // Opening Chat must NOT clear the WS message even while history HTTP is still pending
    await user.click(screen.getByRole('button', { name: 'Chat' }));
    expect(await screen.findByText('Arrived before Chat tab opened!')).toBeInTheDocument();

    // Resolving empty chat history merges and preserves the WS message
    await act(async () => {
      resolveChatHistory(jsonResponse({ messages: [], hasMore: false, nextCursor: null }));
    });
    expect(screen.getByText('Arrived before Chat tab opened!')).toBeInTheDocument();

    // Opening Ask Match shows the WS summary immediately
    await user.click(screen.getByRole('button', { name: 'Ask Match' }));
    expect(await screen.findByText('WS Summary arrived before tab open.')).toBeInTheDocument();

    // Delayed older HTTP pending response must NOT overwrite the WS summary
    await act(async () => {
      resolveSummaryHttp(jsonResponse({ status: 'pending', summary: null }));
    });
    expect(screen.getByText('WS Summary arrived before tab open.')).toBeInTheDocument();
    expect(screen.queryByText(/Innings 1 summary is pending/i)).not.toBeInTheDocument();

    // Switching away and back preserves the WS summary
    await user.click(screen.getByRole('button', { name: 'Overview' }));
    await user.click(screen.getByRole('button', { name: 'Ask Match' }));
    expect(await screen.findByText('WS Summary arrived before tab open.')).toBeInTheDocument();
  });
});
