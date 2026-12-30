import { ApiError, apiClient } from '../api/client';

const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;

export async function listMatches(options = {}) {
  const payload = await apiClient.get('/api/matches', options);
  return Array.isArray(payload?.matches) ? payload.matches : [];
}

export async function getMatchById(matchId, options = {}) {
  const payload = await apiClient.get(`/api/matches/${encodeURIComponent(matchId)}`, options);
  if (!payload?.match) {
    throw new ApiError('Match not found', 404, 'NOT_FOUND');
  }
  return payload.match;
}

export async function getMatchBalls(matchId, since = 0, options = {}) {
  const { limit, ...requestOptions } = options || {};
  const params = new URLSearchParams();
  if (since > 0) {
    params.set('since', String(since));
  } else if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/balls${query ? `?${query}` : ''}`,
    requestOptions,
  );
  return Array.isArray(payload?.balls) ? payload.balls : [];
}

export async function getMatchCommentary(
  matchId,
  { cycleNumber, innings, page = 1, limit = 100 } = {},
  options = {},
) {
  const params = new URLSearchParams();
  if (cycleNumber !== undefined) params.set('cycleNumber', String(cycleNumber));
  if (innings !== undefined) params.set('innings', String(innings));
  if (page !== undefined) params.set('page', String(page));
  if (limit !== undefined) params.set('limit', String(limit));

  const qs = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/commentary${qs ? `?${qs}` : ''}`,
    options,
  );

  return {
    commentary: Array.isArray(payload?.commentary) ? payload.commentary : [],
    pagination: payload?.pagination ?? {
      page,
      limit,
      total: 0,
      hasMore: false,
    },
  };
}

export async function issueWsTicket(options = {}) {
  const payload = await apiClient.post('/api/auth/ws-ticket', undefined, options);
  if (!payload?.ticket || typeof payload.ticket !== 'string') {
    throw new ApiError('Failed to obtain WebSocket ticket', 502, 'INVALID_WS_TICKET_RESPONSE');
  }
  return payload.ticket;
}

export async function submitPrediction(matchId, { innings, over, bucket }, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/predictions`,
    { innings, over, bucket },
    options,
  );
  if (!payload?.prediction) {
    throw new ApiError('Unexpected prediction response', 502, 'INVALID_PREDICTION_RESPONSE');
  }
  return payload.prediction;
}

export async function getMyPredictions(matchId, { cycleNumber } = {}, options = {}) {
  const params = new URLSearchParams();
  if (cycleNumber !== undefined) params.set('cycleNumber', String(cycleNumber));

  const qs = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/predictions/me${qs ? `?${qs}` : ''}`,
    options,
  );

  return {
    matchId: payload?.matchId || matchId,
    cycleNumber: payload?.cycleNumber,
    predictions: Array.isArray(payload?.predictions) ? payload.predictions : [],
  };
}

export async function getMatchLeaderboard(matchId, { cycleNumber, limit } = {}, options = {}) {
  const params = new URLSearchParams();
  if (cycleNumber !== undefined) params.set('cycleNumber', String(cycleNumber));
  if (limit !== undefined) params.set('limit', String(limit));

  const qs = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/leaderboard${qs ? `?${qs}` : ''}`,
    options,
  );

  return {
    matchId: payload?.matchId || matchId,
    cycleNumber: payload?.cycleNumber,
    leaderboard: Array.isArray(payload?.leaderboard) ? payload.leaderboard : [],
  };
}

export async function getChatHistory(matchId, { cursor, limit = 30 } = {}, options = {}) {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  if (limit !== undefined) params.set('limit', String(limit));

  const qs = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/chat${qs ? `?${qs}` : ''}`,
    options,
  );

  return {
    messages: Array.isArray(payload?.messages) ? payload.messages : [],
    hasMore: Boolean(payload?.hasMore),
    nextCursor: payload?.nextCursor ?? null,
  };
}

export async function sendChatMessage(matchId, text, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/chat`,
    { text },
    options,
  );
  if (!payload?.message) {
    throw new ApiError('Unexpected chat response', 502, 'INVALID_CHAT_RESPONSE');
  }
  return payload.message;
}

export async function askMatchWithMeta(matchId, question, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/ask`,
    { question },
    options,
  );
  if (typeof payload?.answer !== 'string') {
    throw new ApiError('Unexpected Ask Match response', 502, 'INVALID_ASK_RESPONSE');
  }
  return {
    answer: payload.answer,
    source: typeof payload.source === 'string' ? payload.source : null,
  };
}

export async function askMatch(matchId, question, options = {}) {
  const result = await askMatchWithMeta(matchId, question, options);
  return result.answer;
}

export async function getMatchSummary(
  matchId,
  { cycleNumber, innings } = {},
  options = {},
) {
  const params = new URLSearchParams();
  if (cycleNumber !== undefined) params.set('cycleNumber', String(cycleNumber));
  if (innings !== undefined) params.set('innings', String(innings));

  const qs = params.toString();
  const payload = await apiClient.get(
    `/api/matches/${encodeURIComponent(matchId)}/summary${qs ? `?${qs}` : ''}`,
    options,
  );

  return {
    status: payload?.status === 'ready' ? 'ready' : 'pending',
    summary: payload?.summary ?? null,
  };
}

/**
 * Resolves a route parameter (`/match/demo` or `/match/<objectId>`) to an authoritative Match document.
 */
export async function resolveMatch(matchIdParam, options = {}) {
  const trimmed = typeof matchIdParam === 'string' ? matchIdParam.trim() : '';
  if (!trimmed) {
    throw new ApiError('Match ID is required', 400, 'BAD_REQUEST');
  }

  if (trimmed === 'demo') {
    return getMatchById('demo', options);
  }

  if (!OBJECT_ID_REGEX.test(trimmed)) {
    throw new ApiError('Invalid match ID format', 400, 'INVALID_MATCH_ID');
  }

  return getMatchById(trimmed, options);
}

export async function createMatch(matchInput, options = {}) {
  const payload = await apiClient.post('/api/matches', matchInput, options);
  if (!payload?.match) {
    throw new ApiError('Unexpected create match response', 502, 'INVALID_MATCH_RESPONSE');
  }
  return payload.match;
}

export async function recordDelivery(matchId, deliveryInput, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/balls`,
    deliveryInput,
    options,
  );
  if (!payload?.match || !payload?.ball) {
    throw new ApiError('Unexpected delivery response', 502, 'INVALID_DELIVERY_RESPONSE');
  }
  return {
    ball: payload.ball,
    match: payload.match,
  };
}

export async function startSecondInnings(matchId, inningsInput, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/innings`,
    inningsInput,
    options,
  );
  if (!payload?.match) {
    throw new ApiError('Unexpected innings response', 502, 'INVALID_INNINGS_RESPONSE');
  }
  return payload.match;
}

export async function simulateMatchStep(matchId, options = {}) {
  const payload = await apiClient.post(
    `/api/matches/${encodeURIComponent(matchId)}/simulate`,
    undefined,
    options,
  );
  if (!payload?.match) {
    throw new ApiError('Unexpected simulate response', 502, 'INVALID_SIMULATE_RESPONSE');
  }
  return {
    ball: payload.ball ?? null,
    match: payload.match,
  };
}
