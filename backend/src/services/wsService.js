import crypto from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { Ball } from '../models/Ball.js';
import { Match } from '../models/Match.js';
import { Outbox } from '../models/Outbox.js';
import { verifyAuthToken } from './authService.js';
import { verifyAndConsumeWebSocketTicket } from './wsTicketService.js';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_MAX_BUFFERED_AMOUNT_BYTES = 1_048_576;
const DEFAULT_MAX_SEEN_CHAT_IDS = 1_000;
const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;
const NON_NEGATIVE_INT_REGEX = /^\d+$/;

function formatBallDoc(ball) {
  return {
    id: ball._id ? ball._id.toString() : String(ball.id),
    matchId: ball.matchId?._id ? ball.matchId._id.toString() : String(ball.matchId),
    innings: ball.innings,
    seq: ball.seq,
    over: ball.over,
    ballNumber: ball.ballNumber,
    batter: ball.batter,
    nonStriker: ball.nonStriker,
    bowler: ball.bowler,
    batterRuns: ball.batterRuns,
    extras: ball.extras,
    totalRuns: ball.totalRuns,
    isLegal: ball.isLegal,
    deliveryType: ball.deliveryType,
    wicket: ball.wicket,
    timestamp:
      ball.timestamp instanceof Date ? ball.timestamp.toISOString() : ball.timestamp,
  };
}

function formatScoreboard(match) {
  return {
    matchId: match._id ? match._id.toString() : String(match.id),
    cycleNumber: match.cycleNumber ?? 1,
    teamA: match.teamA,
    teamB: match.teamB,
    oversLimit: match.oversLimit,
    status: match.status,
    currentInnings: match.currentInnings,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    totalRuns: match.totalRuns,
    wickets: match.wickets,
    legalBalls: match.legalBalls,
    currentOver: match.currentOver,
    ballInOver: match.ballInOver,
    overs: `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`,
    striker: match.striker,
    nonStriker: match.nonStriker,
    lastSeq: match.lastSeq,
    target: match.target ?? null,
    winner: match.winner ?? null,
    result: match.result ?? null,
  };
}

function rejectUpgrade(socket, statusCode, code, message) {
  const reasonMap = {
    400: 'Bad Request',
    401: 'Unauthorized',
    404: 'Not Found',
    503: 'Service Unavailable',
  };
  const reason = reasonMap[statusCode] || 'Error';
  const body = JSON.stringify({ error: { code, message } });

  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\n` +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n\r\n' +
        body,
    );
  } catch {
    // Ignore socket write errors on closed sockets
  } finally {
    socket.destroy();
  }
}

export function createWebSocketService(options = {}) {
  const {
    httpServer,
    subscriptionManager,
    MatchModel = Match,
    BallModel = Ball,
    OutboxModel = Outbox,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    maxBufferedAmountBytes = DEFAULT_MAX_BUFFERED_AMOUNT_BYTES,
    getBufferedAmount = (ws) => ws.bufferedAmount,
    beforeReplayQuery = null,
    onError = (msg, err) => {
      console.error(`[WebSocketService] ${msg}: ${err?.message || err}`);
    },
  } = options;

  if (!httpServer) {
    throw new Error('httpServer is required to create WebSocket service');
  }
  if (!subscriptionManager) {
    throw new Error('subscriptionManager is required to create WebSocket service');
  }

  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map();
  let shuttingDown = false;
  let heartbeatTimer = null;

  function sendMessage(conn, payloadObj) {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const currentBuffered = getBufferedAmount(conn.ws, conn);
    if (currentBuffered > maxBufferedAmountBytes) {
      try {
        conn.ws.close(1008, 'Slow client send buffer limit exceeded');
      } catch {
        // Ignore close error
      }
      conn.ws.terminate();
      void cleanupConnection(conn);
      return false;
    }

    try {
      conn.ws.send(JSON.stringify(payloadObj), (err) => {
        if (err) {
          void cleanupConnection(conn);
        }
      });
      return true;
    } catch {
      void cleanupConnection(conn);
      return false;
    }
  }

  function sendBallEvent(conn, { seq, data, emitStatusOnTransition = false }) {
    if (seq <= conn.lastSentSeq) {
      return false;
    }

    const sent = sendMessage(conn, {
      type: 'ball',
      matchId: conn.matchId,
      seq,
      data,
    });

    if (!sent) {
      return false;
    }

    conn.lastSentSeq = seq;
    conn.latestScoreboard = data?.scoreboard ?? conn.latestScoreboard;

    if (
      emitStatusOnTransition &&
      (data?.scoreboard?.status === 'innings_break' || data?.scoreboard?.status === 'completed')
    ) {
      sendMessage(conn, {
        type: 'match_status',
        matchId: conn.matchId,
        seq,
        data: {
          status: data.scoreboard.status,
          scoreboard: data.scoreboard,
        },
      });
    }

    return true;
  }

  async function fetchPersistedDeliveries(matchId, minSeqExclusive, maxSeqExclusive = null) {
    const ballFilter = { matchId, seq: { $gt: minSeqExclusive } };
    const outboxFilter = {
      matchId,
      eventType: 'DELIVERY_RECORDED',
      seq: { $gt: minSeqExclusive },
    };

    if (maxSeqExclusive !== null) {
      ballFilter.seq.$lt = maxSeqExclusive;
      outboxFilter.seq.$lt = maxSeqExclusive;
    }

    const [matchDoc, balls, outboxRecords] = await Promise.all([
      MatchModel.findById(matchId).lean(),
      BallModel.find(ballFilter).sort({ seq: 1 }).lean(),
      OutboxModel.find(outboxFilter).select('seq payload').lean(),
    ]);

    const outboxBySeq = new Map(outboxRecords.map((rec) => [rec.seq, rec.payload]));
    const fallbackScoreboard = matchDoc ? formatScoreboard(matchDoc) : null;

    const deliveries = balls.map((ball) => ({
      seq: ball.seq,
      data: outboxBySeq.get(ball.seq) ?? {
        ball: formatBallDoc(ball),
        scoreboard: fallbackScoreboard,
      },
    }));

    return {
      matchDoc,
      deliveries,
    };
  }

  async function recoverSequenceGap(conn) {
    if (conn.gapRecoveryPromise) {
      return conn.gapRecoveryPromise;
    }

    conn.gapRecoveryPromise = (async () => {
      try {
        while (conn.pendingOutOfOrder.size > 0 && !conn.closed) {
          for (const queuedSeq of conn.pendingOutOfOrder.keys()) {
            if (queuedSeq <= conn.lastSentSeq) {
              conn.pendingOutOfOrder.delete(queuedSeq);
            }
          }

          if (conn.pendingOutOfOrder.size === 0) {
            break;
          }

          const minPendingSeq = Math.min(...conn.pendingOutOfOrder.keys());

          if (conn.lastSentSeq + 1 < minPendingSeq) {
            const { deliveries } = await fetchPersistedDeliveries(
              conn.matchId,
              conn.lastSentSeq,
              minPendingSeq,
            );

            for (const item of deliveries) {
              if (conn.closed) break;
              sendBallEvent(conn, {
                seq: item.seq,
                data: item.data,
                emitStatusOnTransition: false,
              });
            }
          }

          let flushedAny = false;
          while (conn.pendingOutOfOrder.has(conn.lastSentSeq + 1) && !conn.closed) {
            const nextSeq = conn.lastSentSeq + 1;
            const nextEvent = conn.pendingOutOfOrder.get(nextSeq);
            conn.pendingOutOfOrder.delete(nextSeq);
            sendBallEvent(conn, {
              seq: nextEvent.seq,
              data: nextEvent.payload,
              emitStatusOnTransition: true,
            });
            flushedAny = true;
          }

          // If missing seq is neither in MongoDB nor yet received via Redis, pause until it arrives.
          if (!flushedAny && conn.pendingOutOfOrder.size > 0) {
            const stillMin = Math.min(...conn.pendingOutOfOrder.keys());
            if (conn.lastSentSeq + 1 < stillMin) {
              break;
            }
          }
        }
      } catch (err) {
        onError(`Sequence gap recovery failed for connection ${conn.id}`, err);
      } finally {
        conn.gapRecoveryPromise = null;
      }
    })();

    return conn.gapRecoveryPromise;
  }

  function handleLiveEventForConnection(conn, event) {
    if (conn.closed) return;

    if (conn.state === 'syncing') {
      conn.buffer.push(event);
      return;
    }

    if (event.seq <= conn.lastSentSeq) {
      return;
    }

    if (event.seq === conn.lastSentSeq + 1 && !conn.gapRecoveryPromise) {
      sendBallEvent(conn, {
        seq: event.seq,
        data: event.payload,
        emitStatusOnTransition: true,
      });

      while (conn.pendingOutOfOrder.has(conn.lastSentSeq + 1) && !conn.closed) {
        const nextSeq = conn.lastSentSeq + 1;
        const nextEvent = conn.pendingOutOfOrder.get(nextSeq);
        conn.pendingOutOfOrder.delete(nextSeq);
        sendBallEvent(conn, {
          seq: nextEvent.seq,
          data: nextEvent.payload,
          emitStatusOnTransition: true,
        });
      }
      return;
    }

    conn.pendingOutOfOrder.set(event.seq, event);
    void recoverSequenceGap(conn);
  }

  const PUBLIC_EVENT_TYPE_MAP = Object.freeze({
    PREDICTION_LOCKED: 'prediction_locked',
    OVER_COMPLETED: 'over_completed',
    PREDICTION_SETTLED: 'prediction_settled',
    LEADERBOARD_UPDATED: 'leaderboard_updated',
    AI_COMMENTARY_GENERATED: 'ai_commentary',
    AI_INNINGS_SUMMARY_GENERATED: 'ai_innings_summary',
  });

  function broadcastToRoom(room, event) {
    if (event.eventType === 'CHAT_MESSAGE_CREATED') {
      const msgId = event.payload?.messageId;
      for (const conn of [...room.clients]) {
        if (conn.closed) continue;
        if (msgId && conn.seenChatMessageIds.has(msgId)) continue;
        if (msgId) {
          conn.seenChatMessageIds.add(msgId);
          while (conn.seenChatMessageIds.size > DEFAULT_MAX_SEEN_CHAT_IDS) {
            const oldest = conn.seenChatMessageIds.values().next().value;
            conn.seenChatMessageIds.delete(oldest);
          }
        }
        sendMessage(conn, {
          type: 'chat_message',
          matchId: event.matchId,
          data: event.payload,
        });
      }
      return;
    }

    const publicWsType = PUBLIC_EVENT_TYPE_MAP[event.eventType];
    if (publicWsType) {
      const isAIEvent =
        event.eventType === 'AI_COMMENTARY_GENERATED' ||
        event.eventType === 'AI_INNINGS_SUMMARY_GENERATED';
      const aiDedupKey =
        event.eventType === 'AI_COMMENTARY_GENERATED'
          ? `commentary:${event.seq}`
          : event.eventType === 'AI_INNINGS_SUMMARY_GENERATED'
            ? `summary:${event.payload?.cycleNumber}:${event.payload?.innings}`
            : null;

      for (const conn of [...room.clients]) {
        if (conn.closed) continue;
        if (isAIEvent && aiDedupKey) {
          if (conn.seenAIEventIds.has(aiDedupKey)) continue;
          conn.seenAIEventIds.add(aiDedupKey);
          while (conn.seenAIEventIds.size > DEFAULT_MAX_SEEN_CHAT_IDS) {
            const oldest = conn.seenAIEventIds.values().next().value;
            conn.seenAIEventIds.delete(oldest);
          }
        }
        sendMessage(conn, {
          type: publicWsType,
          matchId: event.matchId,
          ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
          data: event.payload,
        });
      }
      return;
    }

    for (const conn of [...room.clients]) {
      handleLiveEventForConnection(conn, event);
    }
  }

  async function cleanupConnection(conn) {
    if (conn.closed) return;
    conn.closed = true;
    conn.buffer.length = 0;
    conn.pendingOutOfOrder.clear();
    conn.seenChatMessageIds.clear();
    conn.seenAIEventIds.clear();

    const room = rooms.get(conn.matchId);
    if (!room) return;

    room.clients.delete(conn);
    if (room.clients.size === 0) {
      rooms.delete(conn.matchId);
      await subscriptionManager.unsubscribe(conn.matchId, room.redisHandler).catch(() => {});
    }
  }

  function handleClientMessage(conn, rawData) {
    let parsed;
    try {
      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
      parsed = JSON.parse(text);
    } catch {
      sendMessage(conn, {
        type: 'error',
        matchId: conn.matchId,
        data: {
          code: 'INVALID_CLIENT_MESSAGE',
          message: 'Client WebSocket messages must be valid JSON',
        },
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      sendMessage(conn, {
        type: 'error',
        matchId: conn.matchId,
        data: {
          code: 'INVALID_CLIENT_MESSAGE',
          message: 'Message must include a valid string type',
        },
      });
      return;
    }

    if (parsed.type === 'ping') {
      conn.isAlive = true;
      sendMessage(conn, {
        type: 'pong',
        matchId: conn.matchId,
        data: {
          timestamp: new Date().toISOString(),
        },
      });
      return;
    }

    sendMessage(conn, {
      type: 'error',
      matchId: conn.matchId,
      data: {
        code: 'UNSUPPORTED_MESSAGE_TYPE',
        message: `Unsupported client message type '${parsed.type}'`,
      },
    });
  }

  async function handleAuthenticatedConnection(ws, { user, match, matchId, since }) {
    const conn = {
      id: crypto.randomUUID(),
      ws,
      user,
      matchId,
      since,
      state: 'syncing',
      buffer: [],
      pendingOutOfOrder: new Map(),
      seenChatMessageIds: new Set(),
      seenAIEventIds: new Set(),
      lastSentSeq: since,
      latestScoreboard: formatScoreboard(match),
      isAlive: true,
      closed: false,
      gapRecoveryPromise: null,
    };

    ws.on('pong', () => {
      conn.isAlive = true;
    });

    ws.on('message', (rawData) => {
      handleClientMessage(conn, rawData);
    });

    ws.on('close', () => {
      void cleanupConnection(conn);
    });

    ws.on('error', () => {
      void cleanupConnection(conn);
    });

    // Step 1 & 2: Join room and establish live Redis subscription BEFORE querying MongoDB history.
    let room = rooms.get(matchId);
    if (!room) {
      room = {
        matchId,
        clients: new Set(),
        redisHandler: (event) => broadcastToRoom(room, event),
        subscribingPromise: null,
      };
      rooms.set(matchId, room);
      room.subscribingPromise = subscriptionManager.subscribe(matchId, room.redisHandler);
    }

    room.clients.add(conn);

    try {
      await room.subscribingPromise;

      if (conn.closed || ws.readyState !== WebSocket.OPEN) {
        await cleanupConnection(conn);
        return;
      }

      if (typeof beforeReplayQuery === 'function') {
        await beforeReplayQuery({ matchId, since, conn });
      }

      // Step 3 & 4: Query MongoDB for missed persisted deliveries in ascending seq order.
      const { matchDoc, deliveries } = await fetchPersistedDeliveries(matchId, since);
      if (matchDoc) {
        conn.latestScoreboard = formatScoreboard(matchDoc);
      }

      let replayedCount = 0;
      for (const item of deliveries) {
        if (conn.closed || ws.readyState !== WebSocket.OPEN) {
          await cleanupConnection(conn);
          return;
        }
        if (
          sendBallEvent(conn, {
            seq: item.seq,
            data: item.data,
            emitStatusOnTransition: false,
          })
        ) {
          replayedCount += 1;
        }
      }

      // Step 5, 6, 7: Drain buffered live events in seq order without duplicates or gaps.
      while (conn.buffer.length > 0 && !conn.closed) {
        const batch = conn.buffer.splice(0, conn.buffer.length);
        batch.sort((a, b) => a.seq - b.seq);

        for (const bufferedEvent of batch) {
          if (conn.closed) break;
          if (bufferedEvent.seq <= conn.lastSentSeq) {
            continue;
          }

          if (bufferedEvent.seq > conn.lastSentSeq + 1) {
            const { deliveries: gapItems } = await fetchPersistedDeliveries(
              matchId,
              conn.lastSentSeq,
              bufferedEvent.seq,
            );
            for (const gapItem of gapItems) {
              if (conn.closed) break;
              if (
                sendBallEvent(conn, {
                  seq: gapItem.seq,
                  data: gapItem.data,
                  emitStatusOnTransition: false,
                })
              ) {
                replayedCount += 1;
              }
            }
          }

          if (
            sendBallEvent(conn, {
              seq: bufferedEvent.seq,
              data: bufferedEvent.payload,
              emitStatusOnTransition: false,
            })
          ) {
            replayedCount += 1;
          }
        }
      }

      if (conn.closed || ws.readyState !== WebSocket.OPEN) {
        await cleanupConnection(conn);
        return;
      }

      // Step 8: Transition atomically to live mode and notify client sync is complete.
      conn.state = 'live';

      sendMessage(conn, {
        type: 'sync_complete',
        matchId,
        seq: conn.lastSentSeq,
        data: {
          since,
          lastSyncedSeq: conn.lastSentSeq,
          replayedCount,
        },
      });

      sendMessage(conn, {
        type: 'match_status',
        matchId,
        seq: conn.lastSentSeq,
        data: {
          status: conn.latestScoreboard.status,
          scoreboard: conn.latestScoreboard,
        },
      });
    } catch (err) {
      onError(`Failed to initialize WebSocket replay for match ${matchId}`, err);
      sendMessage(conn, {
        type: 'error',
        matchId,
        data: {
          code: 'SYNC_FAILED',
          message: 'Failed to synchronize match state',
        },
      });
      try {
        ws.close(1011, 'Sync failed');
      } catch {
        // Ignore close error
      }
      await cleanupConnection(conn);
    }
  }

  async function onUpgrade(req, socket, head) {
    if (shuttingDown) {
      rejectUpgrade(socket, 503, 'SERVER_SHUTTING_DOWN', 'Server is shutting down');
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'BAD_REQUEST', 'Malformed request URL');
      return;
    }

    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'ROUTE_NOT_FOUND', `Route ${url.pathname} not found`);
      return;
    }

    const rawMatchId = (url.searchParams.get('matchId') || '').trim();
    if (rawMatchId !== 'demo' && !OBJECT_ID_REGEX.test(rawMatchId)) {
      rejectUpgrade(socket, 400, 'VALIDATION_ERROR', 'Valid matchId query parameter is required');
      return;
    }

    const sinceRaw = url.searchParams.get('since');
    let since = 0;
    if (sinceRaw !== null) {
      const trimmedSince = sinceRaw.trim();
      if (!NON_NEGATIVE_INT_REGEX.test(trimmedSince)) {
        rejectUpgrade(
          socket,
          400,
          'VALIDATION_ERROR',
          'since query parameter must be a non-negative integer',
        );
        return;
      }
      since = Number(trimmedSince);
      if (!Number.isSafeInteger(since) || since < 0) {
        rejectUpgrade(
          socket,
          400,
          'VALIDATION_ERROR',
          'since query parameter must be a safe non-negative integer',
        );
        return;
      }
    }

    if (url.searchParams.has('token') || url.searchParams.has('jwt')) {
      rejectUpgrade(
        socket,
        401,
        'UNAUTHORIZED',
        'Long-lived JWT tokens are not allowed in query parameters; use a WebSocket ticket',
      );
      return;
    }

    let user;
    try {
      const ticket = url.searchParams.get('ticket');
      if (ticket !== null) {
        user = await verifyAndConsumeWebSocketTicket(ticket);
      } else {
        const authHeader = req.headers.authorization;
        if (!authHeader || typeof authHeader !== 'string') {
          rejectUpgrade(socket, 401, 'UNAUTHORIZED', 'Authentication credentials are required');
          return;
        }
        const parts = authHeader.split(' ');
        if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1].trim()) {
          rejectUpgrade(
            socket,
            401,
            'UNAUTHORIZED',
            'Authorization header must use format: Bearer <token>',
          );
          return;
        }
        user = verifyAuthToken(parts[1].trim());
      }
    } catch (err) {
      rejectUpgrade(
        socket,
        err.statusCode || 401,
        err.code || 'UNAUTHORIZED',
        err.message || 'Authentication failed',
      );
      return;
    }

    let match;
    try {
      if (rawMatchId === 'demo') {
        const configuredId = process.env.SIMULATOR_MATCH_ID?.trim();
        if (configuredId && OBJECT_ID_REGEX.test(configuredId)) {
          match = await MatchModel.findById(configuredId).lean();
        }
        if (!match) {
          match =
            (await MatchModel.findOne({ isDemo: true }).sort({ createdAt: -1 }).lean()) ||
            (await MatchModel.findOne({ status: 'live' }).sort({ createdAt: -1 }).lean()) ||
            (await MatchModel.findOne({}).sort({ createdAt: -1 }).lean());
        }
      } else {
        match = await MatchModel.findById(rawMatchId).lean();
      }
    } catch (err) {
      onError('Database lookup failed during WebSocket upgrade', err);
      rejectUpgrade(socket, 503, 'SERVICE_UNAVAILABLE', 'Unable to verify match');
      return;
    }

    if (!match) {
      rejectUpgrade(socket, 404, 'NOT_FOUND', 'Match not found');
      return;
    }

    const matchId = match._id ? match._id.toString() : String(match.id);

    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleAuthenticatedConnection(ws, { user, match, matchId, since });
    });
  }

  function runHeartbeatCheck() {
    for (const room of [...rooms.values()]) {
      for (const conn of [...room.clients]) {
        if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
          void cleanupConnection(conn);
          continue;
        }

        if (!conn.isAlive) {
          conn.ws.terminate();
          void cleanupConnection(conn);
          continue;
        }

        conn.isAlive = false;
        try {
          conn.ws.ping();
        } catch {
          conn.ws.terminate();
          void cleanupConnection(conn);
        }
      }
    }
  }

  httpServer.on('upgrade', onUpgrade);

  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(runHeartbeatCheck, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  async function close() {
    shuttingDown = true;

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    httpServer.off('upgrade', onUpgrade);

    const activeConnections = [];
    for (const room of rooms.values()) {
      for (const conn of room.clients) {
        activeConnections.push(conn);
      }
    }

    const closePromises = activeConnections.map(
      (conn) =>
        new Promise((resolveClose) => {
          if (conn.ws.readyState === WebSocket.CLOSED) {
            resolveClose();
            return;
          }
          const timer = setTimeout(() => {
            conn.ws.terminate();
            resolveClose();
          }, 500);
          timer.unref?.();
          conn.ws.once('close', () => {
            clearTimeout(timer);
            resolveClose();
          });
          try {
            conn.ws.close(1001, 'Server shutting down');
          } catch {
            clearTimeout(timer);
            conn.ws.terminate();
            resolveClose();
          }
        }),
    );

    await Promise.allSettled(closePromises);

    const roomEntries = [...rooms.entries()];
    rooms.clear();
    await Promise.allSettled(
      roomEntries.map(([matchId, room]) =>
        subscriptionManager.unsubscribe(matchId, room.redisHandler),
      ),
    );

    await new Promise((resolveWss) => wss.close(() => resolveWss()));
  }

  return {
    wss,
    close,
    runHeartbeatCheck,
    getStats() {
      let totalConnections = 0;
      const roomCounts = {};
      for (const [matchId, room] of rooms.entries()) {
        roomCounts[matchId] = room.clients.size;
        totalConnections += room.clients.size;
      }
      return {
        roomCount: rooms.size,
        totalConnections,
        roomCounts,
      };
    },
  };
}
