import { Card } from '../ui/Card';
import { MatchStatus } from './MatchStatus';

function formatRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

function formatRequiredRunRate(target, totalRuns, legalBalls, oversLimit) {
  if (typeof target !== 'number' || typeof oversLimit !== 'number') return null;
  const runsNeeded = Math.max(0, target - totalRuns);
  const ballsRemaining = Math.max(0, oversLimit * 6 - legalBalls);
  if (runsNeeded === 0) return '0.00';
  if (ballsRemaining === 0) return '—';
  return (runsNeeded / (ballsRemaining / 6)).toFixed(2);
}

export function Scoreboard({ match, isStale }) {
  const oversDisplay = match.overs ?? `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`;
  const crr = formatRunRate(match.totalRuns ?? 0, match.legalBalls ?? 0);
  const isSecondInnings = match.currentInnings === 2 && typeof match.target === 'number';
  const rrr = isSecondInnings
    ? formatRequiredRunRate(match.target, match.totalRuns ?? 0, match.legalBalls ?? 0, match.oversLimit)
    : null;
  const runsRequired = isSecondInnings
    ? Math.max(0, match.target - (match.totalRuns ?? 0))
    : null;
  const ballsRemaining =
    typeof match.oversLimit === 'number'
      ? Math.max(0, match.oversLimit * 6 - (match.legalBalls ?? 0))
      : null;

  return (
    <Card className="kb-scoreboard" padding="lg">
      <div className="kb-scoreboard__top">
        <div>
          <p className="kb-scoreboard__teams">
            {match.teamA} <span className="kb-scoreboard__vs">vs</span> {match.teamB}
          </p>
          <p className="kb-scoreboard__meta">
            Innings {match.currentInnings} of 2 &middot; {match.oversLimit} Overs
            {match.cycleNumber > 1 ? ` · Cycle #${match.cycleNumber}` : ''}
          </p>
        </div>
        <MatchStatus status={match.status} result={match.result} />
      </div>

      {isStale ? (
        <div className="kb-stale-banner" role="status">
          Connection interrupted — showing last confirmed scoreboard (seq #{match.lastSeq ?? 0}).
        </div>
      ) : null}

      <div className="kb-scoreboard__hero">
        <div className="kb-scoreboard__batting">
          <span className="kb-scoreboard__batting-label">Batting</span>
          <h1 className="kb-scoreboard__batting-team">{match.battingTeam}</h1>
          <p className="kb-scoreboard__bowling-team">vs {match.bowlingTeam}</p>
        </div>

        <div className="kb-scoreboard__score-block" aria-label="Current score">
          <div className="kb-scoreboard__runs-wickets">
            <span className="kb-scoreboard__runs">{match.totalRuns ?? 0}</span>
            <span className="kb-scoreboard__sep">/</span>
            <span className="kb-scoreboard__wickets">{match.wickets ?? 0}</span>
          </div>
          <p className="kb-scoreboard__overs">
            {oversDisplay} <span className="kb-scoreboard__overs-label">ov</span>
          </p>
        </div>
      </div>

      <div className="kb-scoreboard__stats">
        <div className="kb-stat">
          <span className="kb-stat__label">CRR</span>
          <span className="kb-stat__value">{crr}</span>
        </div>

        <div className="kb-stat">
          <span className="kb-stat__label">Legal Balls</span>
          <span className="kb-stat__value">{match.legalBalls ?? 0}</span>
        </div>

        {isSecondInnings ? (
          <>
            <div className="kb-stat">
              <span className="kb-stat__label">Target</span>
              <span className="kb-stat__value kb-stat__value--lime">{match.target}</span>
            </div>
            <div className="kb-stat">
              <span className="kb-stat__label">Req RR</span>
              <span className="kb-stat__value">{rrr}</span>
            </div>
          </>
        ) : null}
      </div>

      {isSecondInnings && match.status === 'live' && runsRequired !== null ? (
        <p className="kb-scoreboard__chase">
          {match.battingTeam} need <strong>{runsRequired}</strong>{' '}
          {runsRequired === 1 ? 'run' : 'runs'}
          {ballsRemaining !== null ? ` from ${ballsRemaining} balls` : ''}
        </p>
      ) : null}

      {match.striker || match.nonStriker ? (
        <div className="kb-crease">
          {match.striker ? (
            <div className="kb-crease__batter">
              <span className="kb-crease__role">Striker *</span>
              <span className="kb-crease__name">{match.striker}</span>
            </div>
          ) : null}
          {match.nonStriker ? (
            <div className="kb-crease__batter">
              <span className="kb-crease__role">Non-Striker</span>
              <span className="kb-crease__name">{match.nonStriker}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
