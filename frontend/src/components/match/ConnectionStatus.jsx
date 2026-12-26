export function ConnectionStatus({ status, isAuthenticated }) {
  const labels = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Reconnecting',
    offline: isAuthenticated ? 'Offline' : 'Snapshot (Sign in for live)',
  };

  const label = labels[status] || 'Offline';

  return (
    <span
      className={`kb-conn kb-conn--${status}`}
      role="status"
      aria-live="polite"
    >
      <span className="kb-conn__dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
