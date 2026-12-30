import { useCallback, useEffect, useRef, useState } from 'react';
import { getChatHistory, sendChatMessage } from '../services/match/matchApi';

export const CHAT_MAX_LENGTH = 500;

function getMessageKey(msg) {
  return msg?.messageId || msg?.id || null;
}

function mergeUniqueMessages(existing, incoming) {
  const byKey = new Map();
  for (const item of existing) {
    const key = getMessageKey(item);
    if (key) byKey.set(key, item);
  }
  for (const item of incoming) {
    const key = getMessageKey(item);
    if (key) byKey.set(key, item);
  }

  return [...byKey.values()].sort((a, b) => {
    const tA = new Date(a.createdAt || 0).getTime();
    const tB = new Date(b.createdAt || 0).getTime();
    if (tA !== tB) return tA - tB;
    return String(getMessageKey(a) || '').localeCompare(String(getMessageKey(b) || ''));
  });
}

function classifyChatError(err) {
  if (err?.status === 422 || err?.code === 'CONTENT_MODERATION_REJECTED') {
    return {
      type: 'moderation',
      message: err?.message || 'Message was rejected by chat moderation.',
    };
  }
  if (err?.status === 429 || err?.code === 'RATE_LIMIT_EXCEEDED') {
    return {
      type: 'rate_limit',
      message: err?.message || 'You are sending messages too quickly. Please wait a moment.',
    };
  }
  if (err?.status === 503 || err?.code === 'MODERATION_UNAVAILABLE') {
    return {
      type: 'unavailable',
      message: err?.message || 'Chat moderation is temporarily unavailable. Please try again.',
    };
  }
  return {
    type: 'network',
    message: err?.message || 'Unable to send message. Please try again.',
  };
}

export function useMatchChat({ matchId, enabled = false }) {
  const [messages, setMessages] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);

  const sendingRef = useRef(false);
  const activeLoadIdRef = useRef(0);
  const activeMatchIdRef = useRef(matchId);
  const nextCursorRef = useRef(null);

  useEffect(() => {
    nextCursorRef.current = nextCursor;
  }, [nextCursor]);

  const loadHistory = useCallback(async () => {
    if (!matchId || !enabled) {
      setLoading(false);
      return;
    }

    const loadId = activeLoadIdRef.current + 1;
    activeLoadIdRef.current = loadId;
    setLoading(true);
    setHistoryError(null);

    try {
      const result = await getChatHistory(matchId, { limit: 30 });
      if (activeLoadIdRef.current !== loadId || activeMatchIdRef.current !== matchId) return;

      setMessages((prev) => mergeUniqueMessages(prev, result.messages));
      setHasMore(result.hasMore);
      setNextCursor(result.nextCursor);
    } catch (err) {
      if (activeLoadIdRef.current !== loadId || activeMatchIdRef.current !== matchId) return;
      setHistoryError(err?.message || 'Unable to load chat messages.');
    } finally {
      if (activeLoadIdRef.current === loadId) {
        setLoading(false);
      }
    }
  }, [matchId, enabled]);

  useEffect(() => {
    if (activeMatchIdRef.current !== matchId) {
      activeMatchIdRef.current = matchId;
      setMessages([]);
      setHasMore(false);
      setNextCursor(null);
      setHistoryError(null);
      setSendError(null);
    }

    if (enabled && matchId) {
      void loadHistory();
    } else {
      setLoading(false);
    }

    return () => {
      activeLoadIdRef.current += 1;
    };
  }, [matchId, enabled, loadHistory]);

  const loadMore = useCallback(async () => {
    if (!matchId || !enabled || !nextCursorRef.current || loadingMore) return;
    setLoadingMore(true);
    setHistoryError(null);

    try {
      const result = await getChatHistory(matchId, {
        cursor: nextCursorRef.current,
        limit: 30,
      });
      setMessages((prev) => mergeUniqueMessages(prev, result.messages));
      setHasMore(result.hasMore);
      setNextCursor(result.nextCursor);
    } catch (err) {
      setHistoryError(err?.message || 'Unable to load more messages.');
    } finally {
      setLoadingMore(false);
    }
  }, [matchId, enabled, loadingMore]);

  const recoverHistory = useCallback(async () => {
    if (!matchId || !enabled) return;
    try {
      const result = await getChatHistory(matchId, {
        cursor: nextCursorRef.current || undefined,
        limit: 30,
      });
      setMessages((prev) => mergeUniqueMessages(prev, result.messages));
      setHasMore(result.hasMore);
      if (result.nextCursor) {
        setNextCursor(result.nextCursor);
      }
    } catch {
      // Preserve existing messages on transient recovery failure.
    }
  }, [matchId, enabled]);

  const applyChatMessageEvent = useCallback(
    (msg) => {
      const payload = msg?.data;
      if (!payload || !matchId) return;
      if (payload.matchId && payload.matchId !== matchId) return;
      if (!getMessageKey(payload)) return;

      setMessages((prev) => mergeUniqueMessages(prev, [payload]));
    },
    [matchId],
  );

  const send = useCallback(
    async (rawText) => {
      if (!matchId || !enabled || sendingRef.current) {
        return { ok: false };
      }

      const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
      if (!trimmed) {
        setSendError({ type: 'validation', message: 'Message text cannot be empty.' });
        return { ok: false };
      }
      if (trimmed.length > CHAT_MAX_LENGTH) {
        setSendError({
          type: 'validation',
          message: `Message text must be at most ${CHAT_MAX_LENGTH} characters.`,
        });
        return { ok: false };
      }

      sendingRef.current = true;
      setSending(true);
      setSendError(null);

      try {
        const message = await sendChatMessage(matchId, trimmed);
        setMessages((prev) => mergeUniqueMessages(prev, [message]));
        return { ok: true, message };
      } catch (err) {
        setSendError(classifyChatError(err));
        return { ok: false };
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [matchId, enabled],
  );

  const clearSendError = useCallback(() => {
    setSendError(null);
  }, []);

  return {
    messages,
    hasMore,
    loading,
    loadingMore,
    historyError,
    sending,
    sendError,
    send,
    loadHistory,
    loadMore,
    recoverHistory,
    applyChatMessageEvent,
    clearSendError,
  };
}
