import { useCallback, useEffect, useRef, useState } from 'react';
import { getMatchBalls, getMatchById, resolveMatch } from '../services/match/matchApi';

const MAX_RECENT_BALLS = 60;

function mergeScoreboard(prevMatch, scoreboard) {
  if (!scoreboard) return prevMatch;
  return {
    ...(prevMatch || {}),
    ...scoreboard,
    id: scoreboard.matchId || prevMatch?.id,
  };
}

function appendUniqueBalls(prevBalls, incomingBalls) {
  const bySeq = new Map(prevBalls.map((b) => [b.seq, b]));
  for (const ball of incomingBalls) {
    if (ball && typeof ball.seq === 'number') {
      bySeq.set(ball.seq, ball);
    }
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return sorted.slice(-MAX_RECENT_BALLS);
}

export function useMatch(matchIdParam) {
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [lastSeq, setLastSeq] = useState(0);
  const [loading, setLoading] = useState(true);
  const [ballsLoading, setBallsLoading] = useState(false);
  const [ballsError, setBallsError] = useState(null);
  const [error, setError] = useState(null);
  const [notFound, setNotFound] = useState(false);

  const matchRef = useRef(null);
  const lastSeqRef = useRef(0);
  const pendingOutOfOrderRef = useRef(new Map());
  const gapRecoveryPromiseRef = useRef(null);
  const activeLoadIdRef = useRef(0);

  const loadMatch = useCallback(async () => {
    const loadId = activeLoadIdRef.current + 1;
    activeLoadIdRef.current = loadId;

    setLoading(true);
    setBallsLoading(false);
    setBallsError(null);
    setError(null);
    setNotFound(false);
    pendingOutOfOrderRef.current.clear();

    let resolved;
    try {
      resolved = await resolveMatch(matchIdParam);
      if (activeLoadIdRef.current !== loadId) return;

      const initialSeq = resolved.lastSeq ?? 0;
      matchRef.current = resolved;
      lastSeqRef.current = initialSeq;
      setMatch(resolved);
      setBalls([]);
      setLastSeq(initialSeq);
      setLoading(false);
    } catch (err) {
      if (activeLoadIdRef.current !== loadId) return;
      if (err?.status === 404 || err?.status === 400) {
        setNotFound(true);
      } else {
        setError(err?.message || 'Unable to load match data');
      }
      setLoading(false);
      return;
    }

    // Load recent ball history separately without blocking the main match scoreboard.
    setBallsLoading(true);
    try {
      const historyBalls = await getMatchBalls(resolved.id, 0, { limit: MAX_RECENT_BALLS });
      if (activeLoadIdRef.current !== loadId) return;

      const highestBallSeq = historyBalls.reduce(
        (max, b) => (typeof b.seq === 'number' && b.seq > max ? b.seq : max),
        0,
      );
      if (highestBallSeq > lastSeqRef.current) {
        lastSeqRef.current = highestBallSeq;
        setLastSeq(highestBallSeq);
      }

      setBalls((prev) => appendUniqueBalls(prev, historyBalls));
    } catch (err) {
      if (activeLoadIdRef.current !== loadId) return;
      // Keep the resolved match and scoreboard usable even if ball history fails.
      setBallsError(err?.message || 'Unable to load recent deliveries');
    } finally {
      if (activeLoadIdRef.current === loadId) {
        setBallsLoading(false);
      }
    }
  }, [matchIdParam]);

  useEffect(() => {
    void loadMatch();
    return () => {
      activeLoadIdRef.current += 1;
    };
  }, [loadMatch]);

  const flushContiguousPending = useCallback(() => {
    const pending = pendingOutOfOrderRef.current;
    const flushedBalls = [];
    let latestScoreboard = null;

    while (pending.has(lastSeqRef.current + 1)) {
      const nextSeq = lastSeqRef.current + 1;
      const msg = pending.get(nextSeq);
      pending.delete(nextSeq);
      lastSeqRef.current = nextSeq;
      if (msg?.data?.ball) {
        flushedBalls.push(msg.data.ball);
      }
      if (msg?.data?.scoreboard) {
        latestScoreboard = msg.data.scoreboard;
      }
    }

    if (flushedBalls.length > 0) {
      setBalls((prev) => appendUniqueBalls(prev, flushedBalls));
    }
    if (latestScoreboard) {
      setMatch((prev) => {
        const next = mergeScoreboard(prev, latestScoreboard);
        matchRef.current = next;
        return next;
      });
    }
    setLastSeq(lastSeqRef.current);
  }, []);

  const recoverSequenceGap = useCallback(async () => {
    if (gapRecoveryPromiseRef.current) {
      return gapRecoveryPromiseRef.current;
    }

    const currentMatchId = matchRef.current?.id;
    if (!currentMatchId) return;

    gapRecoveryPromiseRef.current = (async () => {
      try {
        const [missingBalls, latestMatch] = await Promise.all([
          getMatchBalls(currentMatchId, lastSeqRef.current),
          getMatchById(currentMatchId),
        ]);

        if (matchRef.current?.id !== currentMatchId) return;

        if (missingBalls.length > 0) {
          const maxFetchedSeq = missingBalls[missingBalls.length - 1].seq;
          if (maxFetchedSeq > lastSeqRef.current) {
            lastSeqRef.current = maxFetchedSeq;
          }
          setBalls((prev) => appendUniqueBalls(prev, missingBalls));
        }

        if (latestMatch) {
          matchRef.current = latestMatch;
          setMatch(latestMatch);
          if ((latestMatch.lastSeq ?? 0) > lastSeqRef.current) {
            lastSeqRef.current = latestMatch.lastSeq;
          }
        }

        // Drop any out-of-order entries that are now already covered, then flush contiguous ones.
        for (const queuedSeq of pendingOutOfOrderRef.current.keys()) {
          if (queuedSeq <= lastSeqRef.current) {
            pendingOutOfOrderRef.current.delete(queuedSeq);
          }
        }
        flushContiguousPending();
      } catch {
        // Keep last known scoreboard; next reconnect or delivery will retry recovery.
      } finally {
        gapRecoveryPromiseRef.current = null;
      }
    })();

    return gapRecoveryPromiseRef.current;
  }, [flushContiguousPending]);

  const applyBallEvent = useCallback(
    (msg) => {
      const seq = msg?.seq;
      if (typeof seq !== 'number') return;

      if (seq <= lastSeqRef.current) {
        return;
      }

      if (seq === lastSeqRef.current + 1 && !gapRecoveryPromiseRef.current) {
        lastSeqRef.current = seq;
        setLastSeq(seq);

        if (msg.data?.ball) {
          setBalls((prev) => appendUniqueBalls(prev, [msg.data.ball]));
        }

        if (msg.data?.scoreboard) {
          setMatch((prev) => {
            const next = mergeScoreboard(prev, msg.data.scoreboard);
            matchRef.current = next;
            return next;
          });
        } else if (matchRef.current?.id) {
          void getMatchById(matchRef.current.id)
            .then((fresh) => {
              matchRef.current = fresh;
              setMatch(fresh);
            })
            .catch(() => {});
        }

        flushContiguousPending();
        return;
      }

      pendingOutOfOrderRef.current.set(seq, msg);
      void recoverSequenceGap();
    },
    [flushContiguousPending, recoverSequenceGap],
  );

  const applyMatchStatusEvent = useCallback((msg) => {
    const scoreboard = msg?.data?.scoreboard;
    if (scoreboard) {
      setMatch((prev) => {
        const next = mergeScoreboard(prev, scoreboard);
        matchRef.current = next;
        return next;
      });
    } else if (msg?.data?.status) {
      setMatch((prev) => {
        if (!prev) return prev;
        const next = { ...prev, status: msg.data.status };
        matchRef.current = next;
        return next;
      });
    }
  }, []);

  const getLastSeq = useCallback(() => lastSeqRef.current, []);

  return {
    match,
    balls,
    lastSeq,
    loading,
    ballsLoading,
    ballsError,
    error,
    notFound,
    reload: loadMatch,
    getLastSeq,
    applyBallEvent,
    applyMatchStatusEvent,
    recoverSequenceGap,
  };
}
