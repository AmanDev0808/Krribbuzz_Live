import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { AskMatchPanel } from '../../components/match/AskMatchPanel';
import { ChatPanel } from '../../components/match/ChatPanel';
import { CommentaryTimeline } from '../../components/match/CommentaryTimeline';
import { ConnectionStatus } from '../../components/match/ConnectionStatus';
import { InningsInfo } from '../../components/match/InningsInfo';
import { LeaderboardPanel } from '../../components/match/LeaderboardPanel';
import { MatchNavigation } from '../../components/match/MatchNavigation';
import { PredictionsPanel } from '../../components/match/PredictionsPanel';
import { RecentDeliveries } from '../../components/match/RecentDeliveries';
import { Scoreboard } from '../../components/match/Scoreboard';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { Spinner } from '../../components/ui/Spinner';
import { useAuth } from '../../context/AuthContext';
import { useMatch } from '../../hooks/useMatch';
import { useMatchAskAndSummary } from '../../hooks/useMatchAskAndSummary';
import { useMatchChat } from '../../hooks/useMatchChat';
import { useMatchCommentary } from '../../hooks/useMatchCommentary';
import { useMatchLeaderboard } from '../../hooks/useMatchLeaderboard';
import { useMatchPredictions } from '../../hooks/useMatchPredictions';
import { useMatchSocket } from '../../hooks/useMatchSocket';
import './MatchPage.css';

export function MatchPage({ WebSocketImpl } = {}) {
  const { matchId } = useParams();
  const location = useLocation();
  const { isAuthenticated, user } = useAuth();
  const [activeTab, setActiveTab] = useState('overview');
  const [visitedTabs, setVisitedTabs] = useState(() => new Set(['overview']));

  useEffect(() => {
    setActiveTab('overview');
    setVisitedTabs(new Set(['overview']));
  }, [matchId]);

  const handleSelectTab = (tab) => {
    setActiveTab(tab);
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  };

  const {
    match,
    balls,
    loading,
    error,
    notFound,
    reload,
    getLastSeq,
    applyBallEvent,
    applyMatchStatusEvent,
  } = useMatch(matchId);

  const commentaryVisited = visitedTabs.has('commentary');
  const predictionsVisited = visitedTabs.has('predictions');
  const leaderboardVisited = visitedTabs.has('leaderboard');
  const chatVisited = visitedTabs.has('chat');
  const askVisited = visitedTabs.has('ask');

  const {
    commentaryBySeq,
    loading: commentaryLoading,
    error: commentaryError,
    authRequired: commentaryAuthRequired,
    refreshCommentary,
    applyCommentaryEvent,
  } = useMatchCommentary({
    matchId: match?.id,
    cycleNumber: match?.cycleNumber,
    enabled: Boolean(match?.id && isAuthenticated && commentaryVisited),
  });

  const isFanAuthenticated = Boolean(match?.id && isAuthenticated && user?.role === 'fan');

  const predictionsState = useMatchPredictions({
    match,
    userId: user?.id,
    enabled: Boolean(isFanAuthenticated && predictionsVisited),
  });

  const {
    leaderboard,
    loading: leaderboardLoading,
    error: leaderboardError,
    refresh: refreshLeaderboard,
    applyLeaderboardUpdatedEvent,
  } = useMatchLeaderboard({
    matchId: match?.id,
    cycleNumber: match?.cycleNumber,
    enabled: Boolean(match?.id && leaderboardVisited),
  });

  const chatState = useMatchChat({
    matchId: match?.id,
    enabled: Boolean(isFanAuthenticated && chatVisited),
  });

  const askAndSummaryState = useMatchAskAndSummary({
    matchId: match?.id,
    cycleNumber: match?.cycleNumber ?? 1,
    currentInnings: match?.currentInnings ?? 1,
    enabled: Boolean(isFanAuthenticated && askVisited),
  });

  const { connectionStatus } = useMatchSocket({
    matchId: match?.id,
    enabled: Boolean(match?.id && isAuthenticated),
    getSince: getLastSeq,
    onBall: applyBallEvent,
    onMatchStatus: applyMatchStatusEvent,
    onCommentary: applyCommentaryEvent,
    onPredictionLocked: predictionsState.applyPredictionLockedEvent,
    onOverCompleted: predictionsState.applyOverOutcomeEvent,
    onPredictionSettled: predictionsState.applyOverOutcomeEvent,
    onLeaderboardUpdated: applyLeaderboardUpdatedEvent,
    onChatMessage: chatState.applyChatMessageEvent,
    onInningsSummary: askAndSummaryState.applyInningsSummaryEvent,
    onSyncComplete: () => {
      if (isAuthenticated && commentaryVisited) {
        void refreshCommentary();
      }
      if (match?.id && leaderboardVisited) {
        void refreshLeaderboard();
      }
      if (isFanAuthenticated && chatVisited) {
        void chatState.recoverHistory();
      }
      if (isFanAuthenticated && predictionsVisited) {
        void predictionsState.refreshPredictions();
      }
      if (isFanAuthenticated && askVisited) {
        void askAndSummaryState.loadSummary();
      }
    },
    WebSocketImpl,
  });

  if (loading) {
    return (
      <div className="kb-match-state">
        <Card padding="lg" className="kb-match-loading">
          <Spinner size="md" label="Loading match" />
          <div>
            <h1 style={{ fontSize: 'var(--text-lg)' }}>Loading Match Centre</h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 'var(--text-sm)' }}>
              Fetching authoritative scoreboard and ball history...
            </p>
          </div>
        </Card>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="kb-match-state">
        <Card tone="critical" padding="lg">
          <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-critical)' }}>
            404 — Match Not Found
          </p>
          <h1 style={{ marginTop: '0.5rem' }}>Match Unavailable</h1>
          <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem' }}>
            The requested match could not be found. It may not have started yet.
          </p>
          <div style={{ marginTop: '1.25rem', display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={reload}>
              Retry
            </Button>
            <Link to="/match/demo" className="kb-btn kb-btn--secondary kb-btn--md">
              Open Demo Match
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  if (error || !match) {
    return (
      <div className="kb-match-state">
        <Card tone="critical" padding="lg">
          <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-critical)' }}>
            Service Unavailable
          </p>
          <h1 style={{ marginTop: '0.5rem' }}>Unable to Load Match</h1>
          <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem' }}>
            {error || 'The match service is currently unreachable.'}
          </p>
          <div style={{ marginTop: '1.25rem' }}>
            <Button variant="primary" onClick={reload}>
              Retry
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  const isStale =
    isAuthenticated &&
    match.status === 'live' &&
    (connectionStatus === 'reconnecting' || connectionStatus === 'offline');

  return (
    <div className="kb-match-page">
      <div className="kb-match-topbar">
        <MatchNavigation activeTab={activeTab} onSelectTab={handleSelectTab} />

        <div className="kb-match-topbar__right">
          {!isAuthenticated ? (
            <Link
              to="/login"
              state={{ from: `${location.pathname}${location.search || ''}` }}
              className="kb-match-signin-hint"
            >
              Sign in for live updates
            </Link>
          ) : null}
          <ConnectionStatus status={connectionStatus} isAuthenticated={isAuthenticated} />
        </div>
      </div>

      {activeTab === 'commentary' ? (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <CommentaryTimeline
              balls={balls}
              commentaryBySeq={commentaryBySeq}
              matchStatus={match.status}
              loading={commentaryLoading}
              error={commentaryError}
              authRequired={commentaryAuthRequired}
              onRetry={refreshCommentary}
              onRefresh={refreshCommentary}
            />
          </div>

          <aside aria-label="Scoreboard summary">
            <Scoreboard match={match} isStale={isStale} />
          </aside>
        </div>
      ) : activeTab === 'predictions' ? (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <PredictionsPanel
              match={match}
              isAuthenticated={isAuthenticated}
              userRole={user?.role}
              cycleNumber={predictionsState.cycleNumber}
              currentInnings={predictionsState.currentInnings}
              targetOver={predictionsState.targetOver}
              hasOpenOver={predictionsState.hasOpenOver}
              isTargetLocked={predictionsState.isTargetLocked}
              selectedBucket={predictionsState.selectedBucket}
              onSelectBucket={predictionsState.setSelectedBucket}
              activePrediction={predictionsState.activePrediction}
              matchPredictions={predictionsState.matchPredictions}
              submitting={predictionsState.submitting}
              submitError={predictionsState.submitError}
              submitSuccess={predictionsState.submitSuccess}
              historyLoading={predictionsState.historyLoading}
              historyError={predictionsState.historyError}
              onRetryHistory={predictionsState.refreshPredictions}
              onSubmit={predictionsState.submit}
            />
          </div>

          <aside aria-label="Scoreboard summary">
            <Scoreboard match={match} isStale={isStale} />
          </aside>
        </div>
      ) : activeTab === 'leaderboard' ? (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <LeaderboardPanel
              leaderboard={leaderboard}
              currentUserId={user?.id}
              cycleNumber={match.cycleNumber ?? 1}
              matchStatus={match.status}
              loading={leaderboardLoading}
              error={leaderboardError}
              onRetry={refreshLeaderboard}
              onRefresh={refreshLeaderboard}
            />
          </div>

          <aside aria-label="Scoreboard summary">
            <Scoreboard match={match} isStale={isStale} />
          </aside>
        </div>
      ) : activeTab === 'chat' ? (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <ChatPanel
              isAuthenticated={isAuthenticated}
              userId={user?.id}
              userRole={user?.role}
              messages={chatState.messages}
              hasMore={chatState.hasMore}
              loading={chatState.loading}
              loadingMore={chatState.loadingMore}
              historyError={chatState.historyError}
              sending={chatState.sending}
              sendError={chatState.sendError}
              onSend={chatState.send}
              onRetryHistory={chatState.loadHistory}
              onLoadMore={chatState.loadMore}
              onClearSendError={chatState.clearSendError}
            />
          </div>

          <aside aria-label="Scoreboard summary">
            <Scoreboard match={match} isStale={isStale} />
          </aside>
        </div>
      ) : activeTab === 'ask' ? (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <AskMatchPanel
              isAuthenticated={isAuthenticated}
              userRole={user?.role}
              qaHistory={askAndSummaryState.qaHistory}
              asking={askAndSummaryState.asking}
              askError={askAndSummaryState.askError}
              lastFailedQuestion={askAndSummaryState.lastFailedQuestion}
              onAsk={askAndSummaryState.ask}
              onRetryAsk={askAndSummaryState.retryLastQuestion}
              selectedInnings={askAndSummaryState.selectedInnings}
              onSelectInnings={askAndSummaryState.setSelectedInnings}
              summaryStatus={askAndSummaryState.summaryStatus}
              summaryData={askAndSummaryState.summaryData}
              summaryLoading={askAndSummaryState.summaryLoading}
              summaryError={askAndSummaryState.summaryError}
              onRefreshSummary={askAndSummaryState.loadSummary}
            />
          </div>

          <aside aria-label="Scoreboard summary">
            <Scoreboard match={match} isStale={isStale} />
          </aside>
        </div>
      ) : (
        <div className="kb-match-grid">
          <div className="kb-match-primary">
            <Scoreboard match={match} isStale={isStale} />
            <InningsInfo match={match} />
          </div>

          <aside aria-label="Ball by ball feed">
            <RecentDeliveries balls={balls} />
          </aside>
        </div>
      )}
    </div>
  );
}
