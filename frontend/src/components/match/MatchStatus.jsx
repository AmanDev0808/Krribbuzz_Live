const STATUS_LABELS = {
  live: 'Live',
  innings_break: 'Innings Break',
  completed: 'Completed',
  upcoming: 'Upcoming',
};

export function MatchStatus({ status, result }) {
  const normalized = status || 'upcoming';
  const label = STATUS_LABELS[normalized] || normalized;

  return (
    <div className="kb-match-status">
      <span className={`kb-status-pill kb-status-pill--${normalized}`}>
        {label}
      </span>
      {result ? <span className="kb-match-status__result">{result}</span> : null}
    </div>
  );
}
