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
  validateSignupForm,
} from '../../utils/authValidation';
import '../AuthPages.css';

export function SignupPage() {
  const { signup } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    setServerError('');
    const validationErrors = validateSignupForm({
      name,
      email,
      password,
      confirmPassword,
    });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      await signup({ name, email, password });
      const destination = sanitizeRedirectPath(location.state?.from, '/match/demo');
      navigate(destination, { replace: true });
    } catch (err) {
      const backendFields = mapBackendFieldErrors(err);
      if (Object.keys(backendFields).length > 0) {
        setFieldErrors(backendFields);
      }
      setServerError(err?.message || 'Unable to create account. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="kb-auth-layout">
      <aside className="kb-auth-aside">
        <p className="kb-auth-eyebrow">Fan Registration</p>
        <h1 className="kb-auth-headline">Claim your seat for every over.</h1>
        <p className="kb-auth-subcopy">
          Create a fan account to submit over predictions, climb the match leaderboard, and chat live.
        </p>
        <ul className="kb-auth-highlights">
          <li>
            <span className="kb-auth-dot" aria-hidden="true" />
            Real-time ball-by-ball scoreboard updates
          </li>
          <li>
            <span className="kb-auth-dot" aria-hidden="true" />
            Over-by-over predictions &amp; points ranking
          </li>
          <li>
            <span className="kb-auth-dot kb-auth-dot--ai" aria-hidden="true" />
            AI-moderated fan chat &amp; innings recaps
          </li>
        </ul>
      </aside>

      <Card padding="lg">
        <form className="kb-auth-form" onSubmit={handleSubmit} noValidate>
          <h2 className="kb-auth-form__title">Create Account</h2>

          {serverError ? (
            <div className="kb-auth-banner" role="alert">
              {serverError}
            </div>
          ) : null}

          <Input
            label="Full Name"
            name="name"
            type="text"
            autoComplete="name"
            placeholder="Aman Mishra"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (fieldErrors.name) setFieldErrors((prev) => ({ ...prev, name: '' }));
            }}
            error={fieldErrors.name}
            disabled={isSubmitting}
          />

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
            autoComplete="new-password"
            placeholder="At least 8 characters"
            hint="Minimum 8 characters"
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

          <Input
            label="Confirm Password"
            name="confirmPassword"
            type={showConfirmPassword ? 'text' : 'password'}
            autoComplete="new-password"
            placeholder="Re-enter your password"
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              if (fieldErrors.confirmPassword) {
                setFieldErrors((prev) => ({ ...prev, confirmPassword: '' }));
              }
            }}
            error={fieldErrors.confirmPassword}
            disabled={isSubmitting}
            endAdornment={
              <button
                type="button"
                className="kb-auth-toggle"
                onClick={() => setShowConfirmPassword((prev) => !prev)}
                aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                aria-pressed={showConfirmPassword}
              >
                {showConfirmPassword ? 'Hide' : 'Show'}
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
                <Spinner size="sm" label="Creating account" />
                Creating Account...
              </>
            ) : (
              'Create Account'
            )}
          </Button>
        </form>

        <div className="kb-auth-footer">
          <span>Already have an account?</span>
          <Link to="/login" state={location.state} className="kb-auth-link">
            Sign In
          </Link>
        </div>
      </Card>
    </div>
  );
}
