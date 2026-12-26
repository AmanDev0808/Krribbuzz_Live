import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMyPredictions, submitPrediction } from '../services/match/matchApi';

export const PREDICTION_BUCKETS = [
  { id: 0, label: '0–5 runs', shortLabel: '0–5', hint: 'Quiet over' },
  { id: 1, label: '6–10 runs', shortLabel: '6–10', hint: 'Steady scoring' },
  { id: 2, label: '11+ runs', shortLabel: '11+', hint: 'Big over' },
];

function makeOverKey(matchId, cycleNumber, innings, over) {
  return `${matchId}:${cycleNumber}:${innings}:${over}`;
}

export function useMatchPredictions({ match, userId, enabled = false }) {
  const [predictionsByKey, setPredictionsByKey] = useState({});
  const [lockedKeys, setLockedKeys] = useState(() => new Set());
  const [outcomesByKey, setOutcomesByKey] = useState({});
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const [selectedBucket, setSelectedBucket] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [submitSuccess, setSubmitSuccess] = useState(null);

  const submittingRef = useRef(false);
  const activeLoadIdRef = useRef(0);
  const matchId = match?.id || null;
  const cycleNumber = match?.cycleNumber ?? 1;
  const currentInnings = match?.currentInnings ?? 1;
  const oversLimit = match?.oversLimit ?? 20;
  const lockedOver = match?.lockedOver ?? 0;

  const loadPredictions = useCallback(async () => {
    if (!matchId || !enabled) {
      setPredictionsByKey({});
      setHistoryLoading(false);
      setHistoryError(null);
      return;
    }

    const loadId = activeLoadIdRef.current + 1;
    activeLoadIdRef.current = loadId;
    setHistoryLoading(true);
    setHistoryError(null);

    try {
      const result = await getMyPredictions(matchId, { cycleNumber });
      if (activeLoadIdRef.current !== loadId) return;

      const nextMap = {};
      for (const pred of result.predictions) {
        if (!pred) continue;
        const key = makeOverKey(
          pred.matchId || matchId,
          pred.cycleNumber ?? cycleNumber,
          pred.innings,
          pred.over,
        );
        nextMap[key] = pred;
      }
      setPredictionsByKey(nextMap);
    } catch (err) {
      if (activeLoadIdRef.current !== loadId) return;
      setHistoryError(err?.message || 'Unable to load your predictions.');
    } finally {
      if (activeLoadIdRef.current === loadId) {
        setHistoryLoading(false);
      }
    }
  }, [matchId, cycleNumber, enabled]);

  // Reset match-scoped state when switching matches or users.
  useEffect(() => {
    setPredictionsByKey({});
    setLockedKeys(new Set());
    setOutcomesByKey({});
    setSelectedBucket(null);
    setSubmitError(null);
    setSubmitSuccess(null);
    setHistoryError(null);
  }, [matchId, userId]);

  // Fetch authoritative personal predictions from backend on load, match/cycle change, or auth change.
  useEffect(() => {
    void loadPredictions();
    return () => {
      activeLoadIdRef.current += 1;
    };
  }, [loadPredictions]);

  const nextOpenOver = lockedOver + 1;
  const isMatchLive = match?.status === 'live';
  const hasOpenOver = Boolean(isMatchLive && nextOpenOver <= oversLimit);
  const targetOver = hasOpenOver
    ? nextOpenOver
    : Math.min(Math.max((match?.currentOver ?? 0) + 1, 1), oversLimit);

  const targetKey = matchId
    ? makeOverKey(matchId, cycleNumber, currentInnings, targetOver)
    : null;

  const isTargetLocked = Boolean(
    !isMatchLive ||
      !hasOpenOver ||
      targetOver <= lockedOver ||
      (targetKey && lockedKeys.has(targetKey)),
  );

  const activePrediction = targetKey ? predictionsByKey[targetKey] || null : null;

  // Clear selection/feedback when moving to a new open over or cycle.
  useEffect(() => {
    setSelectedBucket(null);
    setSubmitError(null);
    setSubmitSuccess(null);
  }, [targetKey]);

  const applyPredictionLockedEvent = useCallback(
    (msg) => {
      const data = msg?.data;
      if (!data || !matchId) return;
      if (data.matchId && data.matchId !== matchId) return;

      const key = makeOverKey(
        matchId,
        data.cycleNumber ?? cycleNumber,
        data.innings ?? currentInnings,
        data.over,
      );
      setLockedKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    },
    [matchId, cycleNumber, currentInnings],
  );

  const applyOverOutcomeEvent = useCallback(
    (msg) => {
      const data = msg?.data;
      if (!data || !matchId) return;
      if (data.matchId && data.matchId !== matchId) return;

      const key = makeOverKey(
        matchId,
        data.cycleNumber ?? cycleNumber,
        data.innings ?? currentInnings,
        data.over,
      );

      setOutcomesByKey((prev) => ({
        ...prev,
        [key]: {
          actualRuns: data.actualRuns,
          actualBucket: data.actualBucket,
          settledCount: data.settledCount,
        },
      }));

      if (enabled && msg?.type === 'prediction_settled') {
        void loadPredictions();
      }
    },
    [matchId, cycleNumber, currentInnings, enabled, loadPredictions],
  );

  const submit = useCallback(
    async (bucketToSubmit = selectedBucket) => {
      if (!matchId || submittingRef.current) return null;
      if (bucketToSubmit === null || bucketToSubmit === undefined) {
        setSubmitError('Select a run bucket before submitting.');
        return null;
      }
      if (!hasOpenOver || isTargetLocked) {
        setSubmitError('Predictions are locked for this over.');
        return null;
      }
      if (activePrediction) {
        setSubmitError('You have already submitted a prediction for this over.');
        return null;
      }

      submittingRef.current = true;
      setSubmitting(true);
      setSubmitError(null);
      setSubmitSuccess(null);

      try {
        const prediction = await submitPrediction(matchId, {
          innings: currentInnings,
          over: targetOver,
          bucket: bucketToSubmit,
        });

        const key = makeOverKey(
          matchId,
          prediction.cycleNumber ?? cycleNumber,
          prediction.innings ?? currentInnings,
          prediction.over ?? targetOver,
        );

        setPredictionsByKey((prev) => ({ ...prev, [key]: prediction }));
        setSelectedBucket(null);
        setSubmitSuccess(`Prediction locked in for Over ${prediction.over ?? targetOver}.`);
        return prediction;
      } catch (err) {
        if (
          err?.code === 'OVER_ALREADY_STARTED' ||
          err?.code === 'OVER_LOCKED' ||
          (err?.status === 409 && /lock|started|closed/i.test(err?.message || ''))
        ) {
          if (targetKey) {
            setLockedKeys((prev) => {
              const next = new Set(prev);
              next.add(targetKey);
              return next;
            });
          }
        }
        setSubmitError(err?.message || 'Unable to submit prediction.');
        return null;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [
      matchId,
      selectedBucket,
      hasOpenOver,
      isTargetLocked,
      activePrediction,
      currentInnings,
      targetOver,
      cycleNumber,
      targetKey,
    ],
  );

  const matchPredictions = useMemo(() => {
    if (!matchId) return [];
    return Object.entries(predictionsByKey)
      .filter(([, item]) => item && item.matchId === matchId && (item.cycleNumber ?? 1) === cycleNumber)
      .map(([key, item]) => {
        const outcome = outcomesByKey[key];
        const isSettled = item.status === 'settled';
        const isLocked = isSettled
          ? false
          : item.innings < currentInnings ||
            item.over <= lockedOver ||
            lockedKeys.has(key) ||
            !isMatchLive;

        const actualBucket = item.actualBucket ?? outcome?.actualBucket ?? null;
        const actualRuns = item.actualRuns ?? outcome?.actualRuns ?? null;

        return {
          ...item,
          displayStatus: isSettled
            ? 'settled'
            : actualBucket !== null
              ? 'settling'
              : isLocked
                ? 'locked'
                : 'pending',
          actualBucket,
          actualRuns,
          pointsAwarded: isSettled ? item.pointsAwarded : null,
        };
      })
      .sort((a, b) => {
        if (b.innings !== a.innings) return b.innings - a.innings;
        return b.over - a.over;
      });
  }, [
    matchId,
    predictionsByKey,
    cycleNumber,
    outcomesByKey,
    currentInnings,
    lockedOver,
    lockedKeys,
    isMatchLive,
  ]);

  return {
    cycleNumber,
    currentInnings,
    targetOver,
    hasOpenOver,
    isTargetLocked,
    selectedBucket,
    setSelectedBucket,
    activePrediction,
    matchPredictions,
    historyLoading,
    historyError,
    refreshPredictions: loadPredictions,
    submitting,
    submitError,
    submitSuccess,
    submit,
    applyPredictionLockedEvent,
    applyOverOutcomeEvent,
  };
}
