import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { sanitizeRedirectPath } from '../../utils/authValidation';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

export function ProtectedRoute({ children, allowedRoles }) {
  const { user, isAuthenticated, isInitializing } = useAuth();
  const location = useLocation();

  if (isInitializing) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem 0' }}>
        <Spinner size="lg" label="Checking authentication" />
      </div>
    );
  }

  if (!isAuthenticated) {
    const intendedPath = `${location.pathname}${location.search || ''}`;
    return <Navigate to="/login" replace state={{ from: intendedPath }} />;
  }

  if (Array.isArray(allowedRoles) && !allowedRoles.includes(user?.role)) {
    return (
      <div className="kb-placeholder">
        <Card tone="critical" padding="lg">
          <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-critical)' }}>
            403 — Access Restricted
          </p>
          <h1 className="kb-placeholder__title" style={{ marginTop: '0.5rem' }}>
            Admin Access Required
          </h1>
          <p className="kb-placeholder__copy" style={{ marginTop: '0.75rem' }}>
            Your account ({user?.role}) does not have permission to access this route.
          </p>
          <div style={{ marginTop: '1.25rem' }}>
            <Link to="/match/demo" className="kb-btn kb-btn--secondary kb-btn--md">
              Go to Match Room
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  return children;
}

export function PublicOnlyRoute({ children }) {
  const { user, isAuthenticated, isInitializing } = useAuth();
  const location = useLocation();

  if (isInitializing) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem 0' }}>
        <Spinner size="lg" label="Checking authentication" />
      </div>
    );
  }

  if (isAuthenticated) {
    const defaultDest = user?.role === 'admin' ? '/admin' : '/match/demo';
    const dest = sanitizeRedirectPath(location.state?.from, defaultDest);
    return <Navigate to={dest} replace />;
  }

  return children;
}
