import { useCallback, useEffect, useRef, useState } from 'react';
import { getMatchCommentary } from '../services/match/matchApi';

export function useMatchCommentary({ matchId, cycleNumber, enabled }) {
  const [commentaryBySeq, setCommentaryBySeq] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [authRequired, setAuthRequired] = useState(!enabled);

  const activeFetchIdRef = useRef(0);
  const activeMatchIdRef = useRef(matchId);

  const loadCommentary = useCallback(async () => {
    if (!matchId || !enabled) {
      setAuthRequired(!enabled);
      setLoading(false);
      return;
    }

    const fetchId = activeFetchIdRef.current + 1;
    activeFetchIdRef.current = fetchId;

    setLoading(true);
    setError(null);
    setAuthRequired(false);

    try {
      const query = { page: 1, limit: 100 };
      if (cycleNumber !== undefined && cycleNumber !== null) {
        query.cycleNumber = cycleNumber;
      }
      const { commentary } = await getMatchCommentary(matchId, query);
      if (activeFetchIdRef.current !== fetchId || activeMatchIdRef.current !== matchId) {
        return;
      }

      setCommentaryBySeq((prev) => {
        const next = { ...prev };
        for (const item of commentary) {
          if (item && typeof item.seq === 'number' && typeof item.text === 'string') {
            next[item.seq] = item;
          }
        }
        return next;
      });
    } catch (err) {
      if (activeFetchIdRef.current !== fetchId || activeMatchIdRef.current !== matchId) {
        return;
      }
      if (err?.status === 401 || err?.status === 403) {
        setAuthRequired(true);
      } else {
        setError(err?.message || 'Unable to load AI commentary');
      }
    } finally {
      if (activeFetchIdRef.current === fetchId) {
        setLoading(false);
      }
    }
  }, [matchId, cycleNumber, enabled]);

  useEffect(() => {
    const matchChanged = activeMatchIdRef.current !== matchId;
    activeMatchIdRef.current = matchId;

    if (matchChanged) {
      setCommentaryBySeq({});
      setError(null);
    }

    void loadCommentary();

    return () => {
      activeFetchIdRef.current += 1;
    };
  }, [matchId, loadCommentary]);

  const applyCommentaryEvent = useCallback((msg) => {
    const data = msg?.data;
    const seq = typeof msg?.seq === 'number' ? msg.seq : data?.seq;

    if (typeof seq !== 'number' || !data || typeof data.text !== 'string') {
      return;
    }
    if (data.matchId && activeMatchIdRef.current && data.matchId !== activeMatchIdRef.current) {
      return;
    }

    setCommentaryBySeq((prev) => {
      if (prev[seq]?.text === data.text) {
        return prev;
      }
      return {
        ...prev,
        [seq]: {
          id: data.id,
          matchId: data.matchId,
          cycleNumber: data.cycleNumber,
          innings: data.innings,
          seq,
          text: data.text,
          status: data.status || 'ready',
          createdAt: data.createdAt,
        },
      };
    });
  }, []);

  return {
    commentaryBySeq,
    loading,
    error,
    authRequired,
    refreshCommentary: loadCommentary,
    applyCommentaryEvent,
  };
}
