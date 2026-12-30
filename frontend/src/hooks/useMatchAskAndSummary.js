import { useCallback, useEffect, useRef, useState } from 'react';
import { askMatchWithMeta, getMatchSummary } from '../services/match/matchApi';

export const SUGGESTED_ASK_QUESTIONS = [
  'How many runs have been scored?',
  'Who is currently batting?',
  'What is the current run rate?',
  'How many wickets have fallen?',
  'What is the current target?',
];

export function useMatchAskAndSummary({
  matchId,
  cycleNumber = 1,
  currentInnings = 1,
  enabled = false,
}) {
  const [qaHistory, setQaHistory] = useState([]);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState(null);
  const [lastFailedQuestion, setLastFailedQuestion] = useState(null);

  const [selectedInnings, setSelectedInnings] = useState(currentInnings || 1);
  const [summaryStatus, setSummaryStatus] = useState('pending');
  const [summaryData, setSummaryData] = useState(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState(null);

  const askingRef = useRef(false);
  const summaryReqIdRef = useRef(0);
  const summaryEventVersionByInningsRef = useRef({});

  // Reset match-scoped Ask Match & Summary state when switching matches.
  useEffect(() => {
    summaryEventVersionByInningsRef.current = {};
    setQaHistory([]);
    setAskError(null);
    setLastFailedQuestion(null);
    setSelectedInnings(currentInnings || 1);
    setSummaryStatus('pending');
    setSummaryData(null);
    setSummaryError(null);
  }, [matchId]);

  const loadSummary = useCallback(
    async (inningsOverride = selectedInnings) => {
      if (!matchId || !enabled) {
        setSummaryLoading(false);
        return;
      }

      const reqId = summaryReqIdRef.current + 1;
      summaryReqIdRef.current = reqId;
      const eventVersionBeforeFetch =
        summaryEventVersionByInningsRef.current[inningsOverride] || 0;
      setSummaryLoading(true);
      setSummaryError(null);

      try {
        const result = await getMatchSummary(matchId, {
          cycleNumber,
          innings: inningsOverride,
        });
        if (summaryReqIdRef.current !== reqId) return;
        const currentVersion =
          summaryEventVersionByInningsRef.current[inningsOverride] || 0;
        // Do not overwrite a newer WebSocket innings_summary with an older HTTP response.
        if (currentVersion !== eventVersionBeforeFetch) return;
        if (eventVersionBeforeFetch > 0 && result.status !== 'ready') return;

        setSummaryStatus(result.status);
        setSummaryData(result.summary);
      } catch (err) {
        if (summaryReqIdRef.current !== reqId) return;
        const currentVersion =
          summaryEventVersionByInningsRef.current[inningsOverride] || 0;
        if (currentVersion !== eventVersionBeforeFetch) return;
        setSummaryError(err?.message || 'Unable to load AI innings summary.');
      } finally {
        if (summaryReqIdRef.current === reqId) {
          setSummaryLoading(false);
        }
      }
    },
    [matchId, cycleNumber, selectedInnings, enabled],
  );

  useEffect(() => {
    if (enabled && matchId) {
      void loadSummary(selectedInnings);
    } else {
      setSummaryLoading(false);
    }
    return () => {
      summaryReqIdRef.current += 1;
    };
  }, [enabled, matchId, loadSummary, selectedInnings]);

  const ask = useCallback(
    async (rawQuestion) => {
      if (!matchId || !enabled || askingRef.current) {
        return { ok: false };
      }

      const trimmed = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
      if (trimmed.length < 3) {
        setAskError('Question must be at least 3 characters.');
        return { ok: false };
      }
      if (trimmed.length > 400) {
        setAskError('Question must be at most 400 characters.');
        return { ok: false };
      }

      askingRef.current = true;
      setAsking(true);
      setAskError(null);
      setLastFailedQuestion(null);

      try {
        const result = await askMatchWithMeta(matchId, trimmed);
        setQaHistory((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${prev.length + 1}`,
            question: trimmed,
            answer: result.answer,
            source: result.source,
            createdAt: new Date().toISOString(),
          },
        ]);
        return { ok: true, answer: result.answer, source: result.source };
      } catch (err) {
        setAskError(err?.message || 'Unable to answer right now. Please try again.');
        setLastFailedQuestion(trimmed);
        return { ok: false };
      } finally {
        askingRef.current = false;
        setAsking(false);
      }
    },
    [matchId, enabled],
  );

  const retryLastQuestion = useCallback(() => {
    if (!lastFailedQuestion) return Promise.resolve({ ok: false });
    return ask(lastFailedQuestion);
  }, [ask, lastFailedQuestion]);

  const applyInningsSummaryEvent = useCallback(
    (msg) => {
      const data = msg?.data;
      if (!data || !matchId) return;
      if (data.matchId && data.matchId !== matchId) return;
      if (data.cycleNumber !== undefined && data.cycleNumber !== cycleNumber) return;

      if (data.innings === selectedInnings && data.summary) {
        summaryEventVersionByInningsRef.current[data.innings] =
          (summaryEventVersionByInningsRef.current[data.innings] || 0) + 1;
        setSummaryStatus('ready');
        setSummaryData(data.summary);
        setSummaryError(null);
      } else if (data.innings === selectedInnings) {
        void loadSummary(selectedInnings);
      }
    },
    [matchId, cycleNumber, selectedInnings, loadSummary],
  );

  return {
    qaHistory,
    asking,
    askError,
    lastFailedQuestion,
    ask,
    retryLastQuestion,
    selectedInnings,
    setSelectedInnings,
    summaryStatus,
    summaryData,
    summaryLoading,
    summaryError,
    loadSummary,
    applyInningsSummaryEvent,
  };
}
