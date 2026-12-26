import { getApiBaseUrl } from '../api/client';
import { issueWsTicket } from './matchApi';

const DEFAULT_BASE_RECONNECT_MS = 500;
const DEFAULT_MAX_RECONNECT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;

export function getWsBaseUrl() {
  const configured = import.meta.env.VITE_WS_BASE_URL;
  if (typeof configured === 'string' && configured.trim()) {
    return configured.trim().replace(/\/+$/, '');
  }
  const apiUrl = getApiBaseUrl();
  if (apiUrl.startsWith('https://')) {
    return apiUrl.replace(/^https:\/\//, 'wss://');
  }
  return apiUrl.replace(/^http:\/\//, 'ws://');
}

function computeReconnectDelay(attempt) {
  const exp = Math.min(DEFAULT_BASE_RECONNECT_MS * 2 ** Math.min(attempt, 6), DEFAULT_MAX_RECONNECT_MS);
  const jitter = Math.floor(Math.random() * 250);
  return exp + jitter;
}

/**
 * Manages a single match WebSocket connection with single-use ticket authentication,
 * `since` replay handshake, `sync_complete` gating, heartbeat ping, and bounded backoff reconnects.
 */
export function createMatchSocketClient({
  matchId,
  getSince,
  getTicket = issueWsTicket,
  WebSocketImpl = window.WebSocket,
  onStatusChange,
  onSyncComplete,
  onBall,
  onMatchStatus,
  onCommentary,
  onPredictionLocked,
  onOverCompleted,
  onPredictionSettled,
  onLeaderboardUpdated,
  onChatMessage,
  onInningsSummary,
  onError,
}) {
  let ws = null;
  let closedByClient = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let isSynchronized = false;

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocketImpl.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // Ignore send errors; close handler will trigger reconnect.
        }
      }
    }, DEFAULT_HEARTBEAT_INTERVAL_MS);
  }

  function scheduleReconnect() {
    if (closedByClient || reconnectTimer) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      onStatusChange?.('offline');
      return;
    }

    onStatusChange?.('reconnecting');
    const delayMs = computeReconnectDelay(reconnectAttempt);
    reconnectAttempt += 1;

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
  }

  async function connect() {
    if (closedByClient) return;
    if (ws && (ws.readyState === WebSocketImpl.OPEN || ws.readyState === WebSocketImpl.CONNECTING)) {
      return;
    }

    isSynchronized = false;
    onStatusChange?.(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let ticket;
    try {
      ticket = await getTicket();
    } catch (err) {
      onError?.(err);
      if (err?.status === 401 || err?.status === 403) {
        onStatusChange?.('offline');
        return;
      }
      scheduleReconnect();
      return;
    }

    if (closedByClient) return;

    const since = Math.max(0, Number(getSince?.() ?? 0));
    const url = `${getWsBaseUrl()}/ws?matchId=${encodeURIComponent(matchId)}&since=${encodeURIComponent(since)}&ticket=${encodeURIComponent(ticket)}`;

    const socket = new WebSocketImpl(url);
    ws = socket;

    socket.addEventListener('open', () => {
      if (ws !== socket || closedByClient) return;
      startHeartbeat();
    });

    socket.addEventListener('message', (event) => {
      if (ws !== socket || closedByClient) return;

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'ball':
          onBall?.(msg);
          break;
        case 'sync_complete':
          isSynchronized = true;
          reconnectAttempt = 0;
          onStatusChange?.('live');
          onSyncComplete?.(msg);
          break;
        case 'match_status':
          onMatchStatus?.(msg);
          break;
        case 'ai_commentary':
          onCommentary?.(msg);
          break;
        case 'prediction_locked':
          onPredictionLocked?.(msg);
          break;
        case 'over_completed':
          onOverCompleted?.(msg);
          break;
        case 'prediction_settled':
          onPredictionSettled?.(msg);
          break;
        case 'leaderboard_updated':
          onLeaderboardUpdated?.(msg);
          break;
        case 'chat_message':
          onChatMessage?.(msg);
          break;
        case 'ai_innings_summary':
          onInningsSummary?.(msg);
          break;
        case 'error':
          onError?.(msg.data || { message: 'WebSocket error' });
          break;
        case 'pong':
        default:
          break;
      }
    });

    socket.addEventListener('close', () => {
      if (ws === socket) {
        ws = null;
      }
      isSynchronized = false;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (!closedByClient) {
        scheduleReconnect();
      }
    });

    socket.addEventListener('error', () => {
      // Close event handles cleanup & reconnect.
    });
  }

  function handleOnline() {
    if (closedByClient) return;
    if (!ws) {
      reconnectAttempt = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      void connect();
    }
  }

  function handleOffline() {
    isSynchronized = false;
    onStatusChange?.('offline');
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
  }

  void connect();

  return {
    close() {
      closedByClient = true;
      isSynchronized = false;
      clearTimers();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
      if (ws) {
        try {
          ws.close(1000, 'Client leaving match room');
        } catch {
          // Ignore close errors.
        }
        ws = null;
      }
    },
    isSynchronized: () => isSynchronized,
  };
}
