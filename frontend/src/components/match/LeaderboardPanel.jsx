import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

export function LeaderboardPanel({
  leaderboard,
  currentUserId,
  cycleNumber,
  matchStatus,
  loading,
  error,
  onRetry,
  onRefresh,
}) {
  return (
    <Card padding="lg" className="kb-leaderboard-card">
      <div className="kb-commentary-header">
        <div>
          <p className="kb-placeholder__eyebrow">Live Standings</p>
          <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
            Match Leaderboard
          </h2>
          <p className="kb-commentary-subtitle">
            Ranked by total prediction points, then exact hits
            {cycleNumber > 1 ? ` · Cycle ${cycleNumber}` : ''}
            {matchStatus === 'completed' ? ' · Final Standings' : ''}
          </p>
        </div>

        <Button variant="ghost" size="sm" onClick={onRefresh} disabled={loading}>
          Refresh
        </Button>
      </div>

      {error ? (
        <div className="kb-commentary-error" role="alert">
          <span>{error}</span>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}

      {loading && leaderboard.length === 0 ? (
        <div className="kb-match-loading" style={{ paddingBlock: '1rem' }}>
          <Spinner size="sm" label="Loading leaderboard" />
          <span className="kb-commentary-subtitle">Fetching live standings...</span>
        </div>
      ) : leaderboard.length === 0 && !error ? (
        <p className="kb-empty-text">
          No settled predictions yet. Standings update as soon as the first predicted over completes.
        </p>
      ) : (
        <ol className="kb-leaderboard-list" aria-label="Match prediction leaderboard">
          {leaderboard.map((entry) => {
            const isCurrentUser = Boolean(currentUserId && entry.userId === currentUserId);
            const isTopThree = entry.rank <= 3;

            return (
              <li
                key={entry.userId}
                className={[
                  'kb-leaderboard-row',
                  isTopThree ? 'kb-leaderboard-row--top' : '',
                  isCurrentUser ? 'kb-leaderboard-row--self' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div className="kb-leaderboard-row__rank">
                  <span className={entry.rank === 1 ? 'kb-rank-badge kb-rank-badge--first' : 'kb-rank-badge'}>
                    #{entry.rank}
                  </span>
                </div>

                <div className="kb-leaderboard-row__user">
                  <div className="kb-leaderboard-row__name-wrap">
                    <strong className="kb-leaderboard-row__name">{entry.name}</strong>
                    {isCurrentUser ? <span className="kb-you-badge">You</span> : null}
                  </div>
                  <span className="kb-leaderboard-row__stats">
                    {entry.exactHits} exact · {entry.adjacentHits} adjacent · {entry.settledPredictions} settled
                  </span>
                </div>

                <div className="kb-leaderboard-row__points">
                  <span className="kb-leaderboard-points">{entry.totalPoints}</span>
                  <span className="kb-leaderboard-points-label">pts</span>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
