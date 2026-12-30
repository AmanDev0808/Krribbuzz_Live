import { useCallback, useEffect, useRef, useState } from 'react';
import { getMatchLeaderboard } from '../services/match/matchApi';

export function useMatchLeaderboard({ matchId, cycleNumber, enabled = true }) {
  const [leaderboard, setLeaderboard] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const activeRequestIdRef = useRef(0);
  const lastEventKeyRef = useRef('');
  const activeScopeKeyRef = useRef(`${matchId ?? ''}:${cycleNumber ?? ''}`);

  const fetchLeaderboard = useCallback(async () => {
    if (!matchId || !enabled) {
      setLoading(false);
      return;
    }

    const requestId = activeRequestIdRef.current + 1;
    activeRequestIdRef.current = requestId;
    const eventKeyBeforeFetch = lastEventKeyRef.current;
    setLoading(true);
    setError(null);

    try {
      const result = await getMatchLeaderboard(matchId, {
        cycleNumber,
        limit: 50,
      });
      if (activeRequestIdRef.current !== requestId) return;
      // Do not overwrite fresher live WS updates with an older HTTP snapshot.
      if (lastEventKeyRef.current !== eventKeyBeforeFetch) return;
      if (eventKeyBeforeFetch && result.leaderboard.length === 0) return;
      setLeaderboard(result.leaderboard);
    } catch (err) {
      if (activeRequestIdRef.current !== requestId) return;
      setError(err?.message || 'Unable to load leaderboard.');
    } finally {
      if (activeRequestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [matchId, cycleNumber, enabled]);

  useEffect(() => {
    const scopeKey = `${matchId ?? ''}:${cycleNumber ?? ''}`;
    if (activeScopeKeyRef.current !== scopeKey) {
      activeScopeKeyRef.current = scopeKey;
      lastEventKeyRef.current = '';
      setLeaderboard([]);
      setError(null);
    }

    if (enabled && matchId) {
      void fetchLeaderboard();
    } else {
      setLoading(false);
    }

    return () => {
      activeRequestIdRef.current += 1;
    };
  }, [matchId, cycleNumber, enabled, fetchLeaderboard]);

  const applyLeaderboardUpdatedEvent = useCallback(
    (msg) => {
      const data = msg?.data;
      if (!data || !matchId) return;
      if (data.matchId && data.matchId !== matchId) return;
      if (
        cycleNumber !== undefined &&
        data.cycleNumber !== undefined &&
        data.cycleNumber !== cycleNumber
      ) {
        return;
      }

      const eventKey = `${data.cycleNumber ?? ''}:${data.innings ?? ''}:${data.over ?? ''}:${msg.seq ?? ''}`;
      if (lastEventKeyRef.current === eventKey) return;
      lastEventKeyRef.current = eventKey;

      if (Array.isArray(data.topEntries)) {
        setLeaderboard(data.topEntries);
        setError(null);
      }
    },
    [matchId, cycleNumber],
  );

  return {
    leaderboard,
    loading,
    error,
    refresh: fetchLeaderboard,
    applyLeaderboardUpdatedEvent,
  };
}
