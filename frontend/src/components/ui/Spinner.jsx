import './ui.css';

export function Spinner({ size = 'md', label = 'Loading', className = '' }) {
  return (
    <span
      className={['kb-spinner', `kb-spinner--${size}`, className].filter(Boolean).join(' ')}
      role="status"
      aria-label={label}
    >
      <span className="kb-spinner__ring" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
