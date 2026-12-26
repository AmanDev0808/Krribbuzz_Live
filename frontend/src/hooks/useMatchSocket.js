import { useEffect, useRef, useState } from 'react';
import { createMatchSocketClient } from '../services/match/matchSocket';

export function useMatchSocket({
  matchId,
  enabled,
  getSince,
  onBall,
  onMatchStatus,
  onCommentary,
  onPredictionLocked,
  onOverCompleted,
  onPredictionSettled,
  onLeaderboardUpdated,
  onChatMessage,
  onInningsSummary,
  onSyncComplete,
  WebSocketImpl,
}) {
  const [connectionStatus, setConnectionStatus] = useState(enabled ? 'connecting' : 'offline');
  const [socketError, setSocketError] = useState(null);

  const getSinceRef = useRef(getSince);
  const onBallRef = useRef(onBall);
  const onMatchStatusRef = useRef(onMatchStatus);
  const onCommentaryRef = useRef(onCommentary);
  const onPredictionLockedRef = useRef(onPredictionLocked);
  const onOverCompletedRef = useRef(onOverCompleted);
  const onPredictionSettledRef = useRef(onPredictionSettled);
  const onLeaderboardUpdatedRef = useRef(onLeaderboardUpdated);
  const onChatMessageRef = useRef(onChatMessage);
  const onInningsSummaryRef = useRef(onInningsSummary);
  const onSyncCompleteRef = useRef(onSyncComplete);

  useEffect(() => {
    getSinceRef.current = getSince;
    onBallRef.current = onBall;
    onMatchStatusRef.current = onMatchStatus;
    onCommentaryRef.current = onCommentary;
    onPredictionLockedRef.current = onPredictionLocked;
    onOverCompletedRef.current = onOverCompleted;
    onPredictionSettledRef.current = onPredictionSettled;
    onLeaderboardUpdatedRef.current = onLeaderboardUpdated;
    onChatMessageRef.current = onChatMessage;
    onInningsSummaryRef.current = onInningsSummary;
    onSyncCompleteRef.current = onSyncComplete;
  });

  useEffect(() => {
    if (!matchId || !enabled) {
      setConnectionStatus('offline');
      return undefined;
    }

    setSocketError(null);
    const client = createMatchSocketClient({
      matchId,
      WebSocketImpl,
      getSince: () => getSinceRef.current?.() ?? 0,
      onStatusChange: (status) => setConnectionStatus(status),
      onBall: (msg) => onBallRef.current?.(msg),
      onMatchStatus: (msg) => onMatchStatusRef.current?.(msg),
      onCommentary: (msg) => onCommentaryRef.current?.(msg),
      onPredictionLocked: (msg) => onPredictionLockedRef.current?.(msg),
      onOverCompleted: (msg) => onOverCompletedRef.current?.(msg),
      onPredictionSettled: (msg) => onPredictionSettledRef.current?.(msg),
      onLeaderboardUpdated: (msg) => onLeaderboardUpdatedRef.current?.(msg),
      onChatMessage: (msg) => onChatMessageRef.current?.(msg),
      onInningsSummary: (msg) => onInningsSummaryRef.current?.(msg),
      onSyncComplete: (msg) => {
        setSocketError(null);
        onSyncCompleteRef.current?.(msg);
      },
      onError: (err) => {
        setSocketError(err?.message || 'Live feed interrupted');
      },
    });

    return () => {
      client.close();
    };
  }, [matchId, enabled, WebSocketImpl]);

  return {
    connectionStatus,
    socketError,
  };
}
