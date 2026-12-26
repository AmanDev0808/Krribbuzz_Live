import { useId } from 'react';
import './ui.css';

export function Input({
  label,
  error,
  hint,
  endAdornment,
  id,
  className = '',
  ...props
}) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const errorId = error ? `${inputId}-error` : undefined;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={['kb-field', className].filter(Boolean).join(' ')}>
      {label ? (
        <label htmlFor={inputId} className="kb-field__label">
          {label}
        </label>
      ) : null}
      <div className="kb-input-wrap">
        <input
          id={inputId}
          className={[
            'kb-input',
            endAdornment ? 'kb-input--with-adornment' : '',
            error ? 'kb-input--error' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          {...props}
        />
        {endAdornment ? <div className="kb-input-adornment">{endAdornment}</div> : null}
      </div>
      {hint && !error ? (
        <p id={hintId} className="kb-field__hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="kb-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
