import { useCallback, useEffect, useRef, useState } from 'react';
import { getMatchLeaderboard } from '../services/match/matchApi';

export function useMatchLeaderboard({ matchId, cycleNumber, enabled = true }) {
  const [leaderboard, setLeaderboard] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const activeRequestIdRef = useRef(0);
  const lastEventKeyRef = useRef('');

  const fetchLeaderboard = useCallback(async () => {
    if (!matchId || !enabled) {
      setLeaderboard([]);
      setLoading(false);
      setError(null);
      return;
    }

    const requestId = activeRequestIdRef.current + 1;
    activeRequestIdRef.current = requestId;
    setLoading(true);
    setError(null);

    try {
      const result = await getMatchLeaderboard(matchId, {
        cycleNumber,
        limit: 50,
      });
      if (activeRequestIdRef.current !== requestId) return;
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
    lastEventKeyRef.current = '';
    setLeaderboard([]);
    setError(null);
    void fetchLeaderboard();

    return () => {
      activeRequestIdRef.current += 1;
    };
  }, [fetchLeaderboard]);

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
