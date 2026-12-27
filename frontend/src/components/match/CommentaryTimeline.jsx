import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

function describeDelivery(ball) {
  if (ball?.wicket?.isWicket) {
    const kind = ball.wicket.kind ? ball.wicket.kind.replace('_', ' ') : 'wicket';
    const dismissed = ball.wicket.dismissedBatter || ball.batter;
    return {
      badge: 'W',
      tone: 'wicket',
      headline: `WICKET (${kind}) — ${dismissed} out`,
      runsLabel: `${ball.totalRuns ?? 0} run${ball.totalRuns === 1 ? '' : 's'}`,
    };
  }

  const type = ball?.deliveryType;
  if (type === 'wide') {
    const wideRuns = ball.extras?.wide ?? ball.totalRuns ?? 1;
    return {
      badge: wideRuns > 1 ? `Wd+${wideRuns - 1}` : 'Wd',
      tone: 'extra',
      headline: `Wide ball (${wideRuns} extra${wideRuns === 1 ? '' : 's'})`,
      runsLabel: `${ball.totalRuns ?? wideRuns} total`,
    };
  }

  if (type === 'no_ball') {
    const total = ball.totalRuns ?? 1;
    return {
      badge: total > 1 ? `Nb+${total - 1}` : 'Nb',
      tone: 'extra',
      headline: `No-ball${ball.batterRuns ? ` + ${ball.batterRuns} off the bat` : ''}`,
      runsLabel: `${total} total`,
    };
  }

  if (type === 'bye') {
    const runs = ball.extras?.bye ?? ball.totalRuns ?? 1;
    return {
      badge: `${runs}B`,
      tone: 'extra',
      headline: `${runs} bye${runs === 1 ? '' : 's'}`,
      runsLabel: `${runs} extra${runs === 1 ? '' : 's'}`,
    };
  }

  if (type === 'leg_bye') {
    const runs = ball.extras?.legBye ?? ball.totalRuns ?? 1;
    return {
      badge: `${runs}Lb`,
      tone: 'extra',
      headline: `${runs} leg-bye${runs === 1 ? '' : 's'}`,
      runsLabel: `${runs} extra${runs === 1 ? '' : 's'}`,
    };
  }

  const runs = ball?.batterRuns ?? ball?.totalRuns ?? 0;
  if (runs === 6) {
    return { badge: '6', tone: 'six', headline: 'SIX!', runsLabel: '6 runs' };
  }
  if (runs === 4) {
    return { badge: '4', tone: 'four', headline: 'FOUR!', runsLabel: '4 runs' };
  }
  if (runs === 0) {
    return { badge: '•', tone: 'dot', headline: 'Dot ball', runsLabel: '0 runs' };
  }
  return {
    badge: String(runs),
    tone: 'runs',
    headline: `${runs} run${runs === 1 ? '' : 's'}`,
    runsLabel: `${runs} run${runs === 1 ? '' : 's'}`,
  };
}

function isKeyMomentDelivery(ball) {
  if (!ball) return false;
  if (ball.wicket?.isWicket) return true;
  if (ball.batterRuns === 4 || ball.batterRuns === 6) return true;
  if (ball.isLegal === true && Number(ball.ballNumber) === 6) return true;
  return false;
}

export function CommentaryTimeline({
  balls,
  commentaryBySeq,
  matchStatus,
  loading,
  error,
  authRequired,
  onRetry,
  onRefresh,
}) {
  const orderedBalls = [...(balls || [])].sort((a, b) => b.seq - a.seq);

  return (
    <Card padding="lg" className="kb-commentary-card">
      <div className="kb-commentary-header">
        <div>
          <h2 className="kb-section-title" style={{ marginBottom: '0.25rem' }}>
            Ball-by-Ball Commentary
          </h2>
          <p className="kb-commentary-subtitle">
            Authoritative delivery facts paired with asynchronous AI commentary.
          </p>
        </div>

        {onRefresh ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={onRefresh}
            disabled={loading}
          >
            {loading ? (
              <>
                <Spinner size="sm" label="Refreshing commentary" />
                Refreshing
              </>
            ) : (
              'Refresh'
            )}
          </Button>
        ) : null}
      </div>

      {error ? (
        <div className="kb-commentary-error" role="alert">
          <span>AI commentary unavailable: {error}</span>
          {onRetry ? (
            <Button variant="secondary" size="sm" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      {loading && orderedBalls.length === 0 ? (
        <div className="kb-match-loading" style={{ paddingBlock: '1rem' }}>
          <Spinner size="md" label="Loading commentary" />
          <span>Loading ball-by-ball commentary...</span>
        </div>
      ) : orderedBalls.length === 0 ? (
        <p className="kb-deliveries-empty">
          No deliveries recorded yet. Commentary will appear here as soon as the first ball is bowled.
        </p>
      ) : (
        <ol className="kb-commentary-list" aria-label="Ball-by-ball commentary timeline">
          {orderedBalls.map((ball) => {
            const { badge, tone, headline, runsLabel } = describeDelivery(ball);
            const aiEntry = commentaryBySeq?.[ball.seq];

            return (
              <li
                key={ball.id || ball.seq}
                className={`kb-commentary-item kb-commentary-item--${tone}`}
              >
                <div className="kb-commentary-item__fact">
                  <span
                    className={`kb-ball-chip kb-ball-chip--${tone}`}
                    aria-label={`Over ${ball.over}.${ball.ballNumber}: ${headline}`}
                  >
                    {badge}
                  </span>

                  <div className="kb-commentary-item__meta">
                    <div className="kb-commentary-item__top">
                      <span className="kb-commentary-item__over">
                        Ov {ball.over}.{ball.ballNumber}
                      </span>
                      <span className="kb-commentary-item__actors">
                        {ball.bowler} to {ball.batter}
                      </span>
                      <span className="kb-commentary-item__seq">#{ball.seq}</span>
                    </div>
                    <p className="kb-commentary-item__result">
                      <strong>{headline}</strong> &middot; {runsLabel}
                    </p>
                  </div>
                </div>

                {aiEntry?.text || isKeyMomentDelivery(ball) ? (
                  <div className="kb-commentary-ai" aria-label="AI commentary">
                    <span className="kb-commentary-ai__tag">AI Commentary</span>
                    {aiEntry?.text ? (
                      <p className="kb-commentary-ai__text">{aiEntry.text}</p>
                    ) : authRequired ? (
                      <p className="kb-commentary-ai__pending">
                        Sign in as a fan to view AI-generated commentary.
                      </p>
                    ) : error ? (
                      <p className="kb-commentary-ai__pending">
                        AI commentary unavailable right now.
                      </p>
                    ) : matchStatus === 'completed' ? (
                      <p className="kb-commentary-ai__pending">
                        AI commentary unavailable for this delivery.
                      </p>
                    ) : (
                      <p className="kb-commentary-ai__pending">
                        Generating AI commentary...
                      </p>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
