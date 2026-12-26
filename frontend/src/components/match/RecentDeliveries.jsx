import { Card } from '../ui/Card';

function classifyDelivery(ball) {
  if (ball?.wicket?.isWicket) {
    return { badge: 'W', tone: 'wicket', detail: ball.wicket.kind || 'wicket' };
  }

  const type = ball?.deliveryType;
  if (type === 'wide') {
    const extra = ball.extras?.wide ?? ball.totalRuns ?? 1;
    return {
      badge: extra > 1 ? `Wd+${extra - 1}` : 'Wd',
      tone: 'extra',
      detail: 'wide',
    };
  }

  if (type === 'no_ball') {
    return {
      badge: ball.totalRuns > 1 ? `Nb+${ball.totalRuns - 1}` : 'Nb',
      tone: 'extra',
      detail: 'no-ball',
    };
  }

  if (type === 'bye') {
    return {
      badge: `${ball.extras?.bye ?? ball.totalRuns}B`,
      tone: 'extra',
      detail: 'bye',
    };
  }

  if (type === 'leg_bye') {
    return {
      badge: `${ball.extras?.legBye ?? ball.totalRuns}Lb`,
      tone: 'extra',
      detail: 'leg-bye',
    };
  }

  const runs = ball?.batterRuns ?? ball?.totalRuns ?? 0;
  if (runs === 6) return { badge: '6', tone: 'six', detail: 'six' };
  if (runs === 4) return { badge: '4', tone: 'four', detail: 'boundary' };
  if (runs === 0) return { badge: '•', tone: 'dot', detail: 'dot ball' };
  return { badge: String(runs), tone: 'runs', detail: `${runs} run${runs === 1 ? '' : 's'}` };
}

export function RecentDeliveries({ balls }) {
  const recent = [...(balls || [])].slice(-18).reverse();

  return (
    <Card padding="md" className="kb-deliveries-card">
      <div className="kb-deliveries-header">
        <h2 className="kb-section-title">Recent Deliveries</h2>
        <span className="kb-deliveries-count">
          {recent.length > 0 ? `Latest ${recent.length}` : 'Awaiting first ball'}
        </span>
      </div>

      {recent.length === 0 ? (
        <p className="kb-deliveries-empty">
          No deliveries have been recorded yet for this match.
        </p>
      ) : (
        <ul className="kb-deliveries-list" aria-label="Recent deliveries">
          {recent.map((ball) => {
            const { badge, tone, detail } = classifyDelivery(ball);
            return (
              <li
                key={ball.id || ball.seq}
                className="kb-delivery-item"
              >
                <span
                  className={`kb-ball-chip kb-ball-chip--${tone}`}
                  aria-label={`Over ${ball.over}.${ball.ballNumber}: ${detail}`}
                >
                  {badge}
                </span>
                <div className="kb-delivery-item__info">
                  <span className="kb-delivery-item__over">
                    {ball.over}.{ball.ballNumber}
                  </span>
                  <span className="kb-delivery-item__actors">
                    {ball.bowler} to {ball.batter}
                  </span>
                </div>
                <span className="kb-delivery-item__seq">#{ball.seq}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
