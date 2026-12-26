import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { Spinner } from '../../components/ui/Spinner';
import { useAuth } from '../../context/AuthContext';
import { getMyPredictions, resolveMatch } from '../../services/match/matchApi';
import './ProfilePage.css';

const BUCKET_LABELS = Object.freeze({
  0: '0–5 runs',
  1: '6–10 runs',
  2: '11+ runs',
  '0-5': '0–5 runs',
  '6-10': '6–10 runs',
  '11+': '11+ runs',
});

export function ProfilePage() {
  const { user } = useAuth();
  const isFan = user?.role === 'fan';

  const [demoMatch, setDemoMatch] = useState(null);
  const [predictions, setPredictions] = useState([]);
  const [loading, setLoading] = useState(isFan);
  const [error, setError] = useState(null);

  const loadProfileData = useCallback(async () => {
    if (!isFan) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const resolved = await resolveMatch('demo');
      setDemoMatch(resolved);
      const res = await getMyPredictions(resolved.id, { cycleNumber: resolved.cycleNumber });
      setPredictions(res.predictions);
    } catch (err) {
      setError(err?.message || 'Unable to load your prediction history right now.');
    } finally {
      setLoading(false);
    }
  }, [isFan]);

  useEffect(() => {
    void loadProfileData();
  }, [loadProfileData]);

  const totalPoints = predictions.reduce(
    (sum, item) => sum + (typeof item.pointsAwarded === 'number' ? item.pointsAwarded : 0),
    0,
  );

  return (
    <div className="kb-profile">
      <header className="kb-profile__header">
        <div>
          <p className="kb-profile__eyebrow">Account Profile</p>
          <h1 className="kb-profile__title">{user?.name || 'Fan Profile'}</h1>
          <p className="kb-profile__subtitle">{user?.email}</p>
        </div>

        <div className="kb-profile__actions">
          <span className="kb-profile__role">{user?.role || 'fan'}</span>
          <Link to="/match/demo" className="kb-btn kb-btn--primary kb-btn--sm">
            Open Match Room
          </Link>
          {user?.role === 'admin' ? (
            <Link to="/admin" className="kb-btn kb-btn--secondary kb-btn--sm">
              Admin Control
            </Link>
          ) : null}
        </div>
      </header>

      <div className="kb-profile__grid">
        <Card padding="md" className="kb-profile-card">
          <h2 className="kb-profile-card__title">Account Details</h2>
          <dl className="kb-profile-details">
            <div>
              <dt>Name</dt>
              <dd>{user?.name || '—'}</dd>
            </div>
            <div>
              <dt>Email</dt>
              <dd>{user?.email || '—'}</dd>
            </div>
            <div>
              <dt>Role</dt>
              <dd className="kb-profile-details__role">{user?.role || 'fan'}</dd>
            </div>
          </dl>
        </Card>

        {isFan ? (
          <Card padding="md" className="kb-profile-card">
            <div className="kb-profile-card__head">
              <div>
                <h2 className="kb-profile-card__title">Demo Match Predictions</h2>
                {demoMatch ? (
                  <p className="kb-profile-card__meta">
                    {demoMatch.teamA} vs {demoMatch.teamB} &middot; Cycle #{demoMatch.cycleNumber ?? 1}
                  </p>
                ) : null}
              </div>
              <span className="kb-profile-points">{totalPoints} pts</span>
            </div>

            {loading ? (
              <div className="kb-profile-state">
                <Spinner size="md" label="Loading predictions" />
                <p>Loading your prediction history...</p>
              </div>
            ) : error ? (
              <div className="kb-profile-state kb-profile-state--error" role="alert">
                <p>{error}</p>
                <Button variant="primary" size="sm" onClick={() => void loadProfileData()}>
                  Retry
                </Button>
              </div>
            ) : predictions.length === 0 ? (
              <div className="kb-profile-state">
                <p>You have not submitted any predictions in the current demo match cycle yet.</p>
                <Link to="/match/demo" className="kb-btn kb-btn--secondary kb-btn--sm">
                  Make a Prediction
                </Link>
              </div>
            ) : (
              <ul className="kb-profile-pred-list" aria-label="Prediction history">
                {predictions.map((p) => (
                  <li key={p.id || `${p.innings}-${p.over}`} className="kb-profile-pred-item">
                    <div>
                      <span className="kb-profile-pred-item__over">
                        Inn {p.innings} &middot; Over {p.over}
                      </span>
                      <strong className="kb-profile-pred-item__bucket">
                        {BUCKET_LABELS[p.bucket] ?? String(p.bucket)}
                      </strong>
                    </div>
                    <div className="kb-profile-pred-item__right">
                      <span className="kb-profile-pred-item__status">{p.status}</span>
                      {typeof p.pointsAwarded === 'number' ? (
                        <strong className="kb-profile-pred-item__pts">+{p.pointsAwarded} pts</strong>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        ) : (
          <Card padding="md" className="kb-profile-card">
            <h2 className="kb-profile-card__title">Match Control Access</h2>
            <p className="kb-profile-card__meta">
              Your account has administrator privileges for creating matches, manual scoring,
              innings transitions, and simulator control.
            </p>
            <div>
              <Link to="/admin" className="kb-btn kb-btn--primary kb-btn--md">
                Open Admin Dashboard
              </Link>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
