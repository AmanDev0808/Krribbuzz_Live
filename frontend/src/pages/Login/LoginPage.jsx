import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { Input } from '../../components/ui/Input';
import { Spinner } from '../../components/ui/Spinner';
import { useAuth } from '../../context/AuthContext';
import {
  mapBackendFieldErrors,
  sanitizeRedirectPath,
  validateLoginForm,
} from '../../utils/authValidation';
import '../AuthPages.css';

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    setServerError('');
    const validationErrors = validateLoginForm({ email, password });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      const loggedInUser = await login({ email, password });
      const fallbackDest = loggedInUser.role === 'admin' ? '/admin' : '/match/demo';
      const destination = sanitizeRedirectPath(location.state?.from, fallbackDest);
      navigate(destination, { replace: true });
    } catch (err) {
      const backendFields = mapBackendFieldErrors(err);
      if (Object.keys(backendFields).length > 0) {
        setFieldErrors(backendFields);
      }
      setServerError(err?.message || 'Unable to sign in. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="kb-auth-layout">
      <aside className="kb-auth-aside">
        <p className="kb-auth-eyebrow">Matchday Broadcast Access</p>
        <h1 className="kb-auth-headline">Step into the live commentary box.</h1>
        <p className="kb-auth-subcopy">
          Sign in to follow ball-by-ball updates, lock over predictions, and join match chat.
        </p>
        <ul className="kb-auth-highlights">
          <li>
            <span className="kb-auth-dot" aria-hidden="true" />
            Sub-second WebSocket scoreboard sync
          </li>
          <li>
            <span className="kb-auth-dot" aria-hidden="true" />
            Live over predictions &amp; match leaderboard
          </li>
          <li>
            <span className="kb-auth-dot kb-auth-dot--ai" aria-hidden="true" />
            AI ball-by-ball commentary &amp; Ask Match
          </li>
        </ul>
      </aside>

      <Card padding="lg">
        <form className="kb-auth-form" onSubmit={handleSubmit} noValidate>
          <h2 className="kb-auth-form__title">Sign In</h2>

          {serverError ? (
            <div className="kb-auth-banner" role="alert">
              {serverError}
            </div>
          ) : null}

          <Input
            label="Email"
            name="email"
            type="email"
            autoComplete="email"
            placeholder="fan@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: '' }));
            }}
            error={fieldErrors.email}
            disabled={isSubmitting}
          />

          <Input
            label="Password"
            name="password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="current-password"
            placeholder="Enter your password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: '' }));
            }}
            error={fieldErrors.password}
            disabled={isSubmitting}
            endAdornment={
              <button
                type="button"
                className="kb-auth-toggle"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            }
          />

          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="kb-auth-submit"
            disabled={isSubmitting}
          >
            {isSubmitting ? (
              <>
                <Spinner size="sm" label="Signing in" />
                Signing In...
              </>
            ) : (
              'Sign In'
            )}
          </Button>
        </form>

        <div className="kb-auth-footer">
          <span>New to Krikbuzz Live?</span>
          <Link to="/signup" state={location.state} className="kb-auth-link">
            Create an account
          </Link>
        </div>
      </Card>
    </div>
  );
}
