import { Link, useLocation } from 'react-router-dom';
import { PREDICTION_BUCKETS } from '../../hooks/useMatchPredictions';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

function getBucketLabel(bucketId) {
  const found = PREDICTION_BUCKETS.find((b) => b.id === bucketId);
  return found ? found.label : `Bucket ${bucketId}`;
}

function getLockStatusInfo({ matchStatus, hasOpenOver, isTargetLocked, activePrediction }) {
  if (matchStatus === 'completed') {
    return { label: 'Match Completed', tone: 'neutral' };
  }
  if (matchStatus === 'innings_break') {
    return { label: 'Innings Break', tone: 'neutral' };
  }
  if (matchStatus === 'upcoming') {
    return { label: 'Awaiting Start', tone: 'neutral' };
  }
  if (activePrediction) {
    return { label: 'Prediction Locked In', tone: 'submitted' };
  }
  if (!hasOpenOver || isTargetLocked) {
    return { label: 'Over Locked', tone: 'locked' };
  }
  return { label: 'Window Open', tone: 'open' };
}

export function PredictionsPanel({
  match,
  isAuthenticated,
  userRole,
  cycleNumber,
  currentInnings,
  targetOver,
  hasOpenOver,
  isTargetLocked,
  selectedBucket,
  onSelectBucket,
  activePrediction,
  matchPredictions,
  submitting,
  submitError,
  submitSuccess,
  historyLoading,
  historyError,
  onRetryHistory,
  onSubmit,
}) {
  const location = useLocation();
  const isFan = isAuthenticated && userRole === 'fan';
  const lockInfo = getLockStatusInfo({
    matchStatus: match?.status,
    hasOpenOver,
    isTargetLocked,
    activePrediction,
  });

  const canSelect = Boolean(
    isFan && hasOpenOver && !isTargetLocked && !activePrediction && !submitting,
  );

  return (
    <div className="kb-predictions-stack">
      <Card padding="lg" className="kb-predictions-card">
        <div className="kb-predictions-header">
          <div>
            <p className="kb-placeholder__eyebrow">Over Run Predictor</p>
            <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
              Innings {currentInnings} · Over {targetOver}
            </h2>
            <p className="kb-commentary-subtitle">
              Predict total runs scored in Over {targetOver} before the first ball is bowled.
              {cycleNumber > 1 ? ` · Cycle ${cycleNumber}` : ''}
            </p>
          </div>

          <span className={`kb-pred-status kb-pred-status--${lockInfo.tone}`}>
            {lockInfo.label}
          </span>
        </div>

        <div className="kb-pred-rules" aria-label="Prediction scoring rules">
          <span>Exact bucket: +10 pts</span>
          <span>Adjacent bucket: +3 pts</span>
          <span>Miss: 0 pts</span>
        </div>

        {!isAuthenticated ? (
          <div className="kb-pred-auth-banner">
            <div>
              <strong>Sign in to lock your prediction</strong>
              <p className="kb-commentary-subtitle">
                Fans can submit one prediction per over and compete on the live match leaderboard.
              </p>
            </div>
            <div className="kb-pred-auth-actions">
              <Link
                to="/login"
                state={{ from: `${location.pathname}${location.search || ''}` }}
                className="kb-btn kb-btn--primary kb-btn--sm"
              >
                Sign in to Predict
              </Link>
              <Link
                to="/signup"
                state={{ from: `${location.pathname}${location.search || ''}` }}
                className="kb-btn kb-btn--secondary kb-btn--sm"
              >
                Create Account
              </Link>
            </div>
          </div>
        ) : userRole !== 'fan' ? (
          <div className="kb-pred-notice" role="status">
            Predictions are available for fan accounts only.
          </div>
        ) : null}

        <div className="kb-bucket-grid" role="group" aria-label={`Run buckets for Over ${targetOver}`}>
          {PREDICTION_BUCKETS.map((bucket) => {
            const isSubmittedBucket = activePrediction?.bucket === bucket.id;
            const isSelected = selectedBucket === bucket.id || isSubmittedBucket;

            return (
              <button
                key={bucket.id}
                type="button"
                aria-pressed={isSelected}
                disabled={!canSelect}
                onClick={() => {
                  if (canSelect) {
                    onSelectBucket(bucket.id);
                  }
                }}
                className={[
                  'kb-bucket-btn',
                  isSelected ? 'kb-bucket-btn--selected' : '',
                  isSubmittedBucket ? 'kb-bucket-btn--submitted' : '',
                  !canSelect ? 'kb-bucket-btn--disabled' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <span className="kb-bucket-btn__runs">{bucket.shortLabel}</span>
                <span className="kb-bucket-btn__label">{bucket.label}</span>
                <span className="kb-bucket-btn__hint">
                  {isSubmittedBucket ? 'Your pick' : bucket.hint}
                </span>
              </button>
            );
          })}
        </div>

        {submitError ? (
          <div className="kb-commentary-error" role="alert">
            <span>{submitError}</span>
          </div>
        ) : null}

        {submitSuccess ? (
          <div className="kb-pred-success" role="status">
            <span>{submitSuccess}</span>
          </div>
        ) : null}

        {isFan ? (
          <div className="kb-pred-actions">
            <Button
              variant="primary"
              size="md"
              disabled={!canSelect || selectedBucket === null}
              onClick={() => void onSubmit(selectedBucket)}
            >
              {submitting
                ? 'Submitting...'
                : activePrediction
                  ? `Submitted: ${getBucketLabel(activePrediction.bucket)}`
                  : isTargetLocked
                    ? 'Prediction Window Closed'
                    : `Lock Prediction for Over ${targetOver}`}
            </Button>
          </div>
        ) : null}
      </Card>

      {isFan ? (
        <Card padding="lg" className="kb-predictions-history">
          <div className="kb-predictions-header">
            <div>
              <h3 className="kb-section-title">Your Match Predictions</h3>
              <p className="kb-commentary-subtitle">
                Updates automatically as overs start and settle.
              </p>
            </div>
          </div>

          {historyError ? (
            <div className="kb-commentary-error" role="alert">
              <span>{historyError}</span>
              {onRetryHistory ? (
                <Button variant="secondary" size="sm" onClick={onRetryHistory}>
                  Retry
                </Button>
              ) : null}
            </div>
          ) : null}

          {historyLoading && matchPredictions.length === 0 ? (
            <div className="kb-match-loading" style={{ paddingBlock: '0.75rem' }}>
              <Spinner size="sm" label="Loading predictions" />
              <span className="kb-commentary-subtitle">Loading your predictions...</span>
            </div>
          ) : matchPredictions.length === 0 && !historyError ? (
            <p className="kb-empty-text">
              You have not submitted any predictions in this cycle yet.
            </p>
          ) : (
            <ul className="kb-pred-list" aria-label="Your submitted predictions">
              {matchPredictions.map((item) => (
                <li
                  key={`${item.innings}-${item.over}`}
                  className={`kb-pred-item kb-pred-item--${item.displayStatus}`}
                >
                  <div className="kb-pred-item__main">
                    <span className="kb-pred-item__over">
                      Inn {item.innings} · Over {item.over}
                    </span>
                    <strong className="kb-pred-item__pick">
                      {getBucketLabel(item.bucket)}
                    </strong>
                  </div>

                  <div className="kb-pred-item__meta">
                    {item.displayStatus === 'settled' ? (
                      <>
                        <span className="kb-pred-item__actual">
                          Actual: {item.actualRuns} runs ({getBucketLabel(item.actualBucket)})
                        </span>
                        <span
                          className={[
                            'kb-pred-points',
                            item.pointsAwarded === 10
                              ? 'kb-pred-points--exact'
                              : item.pointsAwarded === 3
                                ? 'kb-pred-points--adjacent'
                                : 'kb-pred-points--zero',
                          ].join(' ')}
                        >
                          +{item.pointsAwarded ?? 0} pts
                        </span>
                      </>
                    ) : item.displayStatus === 'settling' ? (
                      <span className="kb-pred-pill kb-pred-pill--locked">Settling...</span>
                    ) : item.displayStatus === 'locked' ? (
                      <span className="kb-pred-pill kb-pred-pill--locked">In Progress · Locked</span>
                    ) : (
                      <span className="kb-pred-pill kb-pred-pill--pending">Pending Over Start</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </div>
  );
}
