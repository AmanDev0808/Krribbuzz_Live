import { Card } from '../ui/Card';

function formatOvers(legalBalls) {
  const balls = Number(legalBalls) || 0;
  return `${Math.floor(balls / 6)}.${balls % 6}`;
}

export function InningsInfo({ match }) {
  const first = match.firstInnings;

  return (
    <Card padding="md" className="kb-innings-card">
      <h2 className="kb-section-title">Innings Summary</h2>

      <div className="kb-innings-grid">
        <div className="kb-innings-row">
          <div>
            <p className="kb-innings-row__label">
              {match.currentInnings === 1 ? '1st Innings (Current)' : '1st Innings'}
            </p>
            <p className="kb-innings-row__team">
              {first ? first.battingTeam : match.battingTeam}
            </p>
          </div>
          <div className="kb-innings-row__score">
            {first ? (
              <>
                <span>
                  {first.totalRuns}/{first.wickets}
                </span>
                <span className="kb-innings-row__overs">
                  ({formatOvers(first.legalBalls)} ov)
                </span>
              </>
            ) : (
              <>
                <span>
                  {match.totalRuns ?? 0}/{match.wickets ?? 0}
                </span>
                <span className="kb-innings-row__overs">
                  ({match.overs ?? `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`} ov)
                </span>
              </>
            )}
          </div>
        </div>

        {match.currentInnings === 2 ? (
          <div className="kb-innings-row kb-innings-row--active">
            <div>
              <p className="kb-innings-row__label">2nd Innings (Current)</p>
              <p className="kb-innings-row__team">{match.battingTeam}</p>
            </div>
            <div className="kb-innings-row__score">
              <span>
                {match.totalRuns ?? 0}/{match.wickets ?? 0}
              </span>
              <span className="kb-innings-row__overs">
                ({match.overs ?? `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`} ov)
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
