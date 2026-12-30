import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import heroStadiumImg from '../../assets/hero-stadium.jpg';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { useAuth } from '../../context/AuthContext';
import { getMatchBalls, resolveMatch } from '../../services/match/matchApi';
import './LandingPage.css';

function formatRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

function getBallChip(ball) {
  if (ball?.wicket?.isWicket) return { label: 'W', tone: 'wicket' };
  if (ball?.deliveryType === 'wide') return { label: 'Wd', tone: 'extra' };
  if (ball?.deliveryType === 'no_ball') return { label: 'Nb', tone: 'extra' };
  if (ball?.deliveryType === 'bye') return { label: `${ball.extras?.bye ?? 1}B`, tone: 'extra' };
  if (ball?.deliveryType === 'leg_bye') return { label: `${ball.extras?.legBye ?? 1}Lb`, tone: 'extra' };
  const runs = ball?.batterRuns ?? ball?.totalRuns ?? 0;
  if (runs === 6) return { label: '6', tone: 'six' };
  if (runs === 4) return { label: '4', tone: 'four' };
  if (runs === 0) return { label: '•', tone: 'dot' };
  return { label: String(runs), tone: 'runs' };
}

function getTeamCode(teamName) {
  if (!teamName) return 'TM';
  const words = teamName.trim().split(/\s+/);
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return words
    .slice(0, 3)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
}

function TeamCrest({ teamName }) {
  const normalized = (teamName || '').trim().toLowerCase();

  if (normalized === 'india' || normalized === 'ind') {
    return (
      <span className="kb-team-flag" aria-hidden="true">
        <svg viewBox="0 0 36 24" className="kb-team-flag__svg">
          <rect width="36" height="8" y="0" fill="#FF9933" />
          <rect width="36" height="8" y="8" fill="#FFFFFF" />
          <rect width="36" height="8" y="16" fill="#138808" />
          <circle cx="18" cy="12" r="3.2" fill="none" stroke="#000080" strokeWidth="1" />
          <circle cx="18" cy="12" r="0.8" fill="#000080" />
        </svg>
      </span>
    );
  }

  if (normalized === 'australia' || normalized === 'aus') {
    return (
      <span className="kb-team-flag" aria-hidden="true">
        <svg viewBox="0 0 36 24" className="kb-team-flag__svg">
          <rect width="36" height="24" fill="#012169" />
          <path d="M0,0 L16,12 M16,0 L0,12" stroke="#FFFFFF" strokeWidth="2.2" />
          <path d="M0,0 L16,12 M16,0 L0,12" stroke="#E4002B" strokeWidth="1" />
          <path d="M8,0 V12 M0,6 H16" stroke="#FFFFFF" strokeWidth="3.2" />
          <path d="M8,0 V12 M0,6 H16" stroke="#E4002B" strokeWidth="1.8" />
          <circle cx="27" cy="6" r="1.4" fill="#FFFFFF" />
          <circle cx="23" cy="11" r="1.2" fill="#FFFFFF" />
          <circle cx="31" cy="12" r="1.2" fill="#FFFFFF" />
          <circle cx="27" cy="17" r="1.5" fill="#FFFFFF" />
          <circle cx="8" cy="18" r="2.1" fill="#FFFFFF" />
        </svg>
      </span>
    );
  }

  return (
    <span className="kb-team-monogram" aria-hidden="true">
      {getTeamCode(teamName)}
    </span>
  );
}

const EXPERIENCE_ITEMS = [
  { label: 'Live Scores & Commentary', tone: 'lime' },
  { label: 'Instant Predictions', tone: 'lime' },
  { label: 'Live Leaderboard', tone: 'lime' },
  { label: 'Fan Chat & Community', tone: 'lime' },
  { label: 'AI Match Insights', tone: 'ai' },
];

const FEATURE_STRIP_ITEMS = [
  {
    id: 'scores',
    title: 'Live Scores',
    subtitle: 'Real-time updates ball by ball',
    tone: 'lime',
    to: '/match/demo',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    id: 'predictions',
    title: 'Predictions',
    subtitle: 'Predict, earn points',
    tone: 'lime',
    to: '/match/demo',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <path d="M4 20h16M7 16v-4M12 16V8M17 16V4" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: 'leaderboard',
    title: 'Leaderboard',
    subtitle: 'Compete with fans',
    tone: 'lime',
    to: '/match/demo',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
    ),
  },
  {
    id: 'chat',
    title: 'Fan Chat',
    subtitle: 'Share your thoughts',
    tone: 'ai',
    to: '/match/demo',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <path
          d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
];

export function LandingPage() {
  const { isAuthenticated, user } = useAuth();
  const [match, setMatch] = useState(null);
  const [recentBalls, setRecentBalls] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadLiveMatch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resolved = await resolveMatch('demo');
      setMatch(resolved);
      const balls = await getMatchBalls(resolved.id, 0, { limit: 6 });
      setRecentBalls(balls.slice(-6));
    } catch (err) {
      setMatch(null);
      setRecentBalls([]);
      setError(err?.message || 'Live match feed is currently unavailable.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLiveMatch();
  }, [loadLiveMatch]);

  const oversDisplay = match
    ? match.overs ?? `${match.currentOver ?? 0}.${match.ballInOver ?? 0}`
    : null;
  const crr = match ? formatRunRate(match.totalRuns ?? 0, match.legalBalls ?? 0) : null;

  return (
    <div className="kb-landing">
      {/* Stadium Hero Section */}
      <section className="kb-hero" aria-labelledby="kb-hero-title">
        <div className="kb-hero__backdrop" aria-hidden="true">
          <img
            src={heroStadiumImg}
            alt=""
            className="kb-hero__image"
            loading="eager"
          />
          <div className="kb-hero__scrim" />
        </div>

        <div className="kb-hero__inner">
          <div className="kb-hero__content">
            <div className="kb-hero__eyebrow-row">
              <span className="kb-hero__live-badge">
                <span className="kb-hero__live-dot" aria-hidden="true" />
                {match?.status === 'live'
                  ? 'Live Cricket'
                  : match?.status === 'completed'
                    ? 'Match Completed'
                    : 'Live Cricket'}
              </span>
            </div>

            <h1 id="kb-hero-title" className="kb-hero__title">
              Every Ball.
              <br />
              <span className="kb-hero__title-accent">Every Moment.</span>
            </h1>

            <p className="kb-hero__subtitle">
              Live scores, ball-by-ball updates, predictions, leaderboard and more — all in one
              place.
            </p>

            <div className="kb-hero__actions">
              <Link to="/match/demo" className="kb-hero-cta">
                <span>Watch Live Match</span>
                <svg
                  viewBox="0 0 16 16"
                  fill="currentColor"
                  className="kb-hero-cta__play"
                  aria-hidden="true"
                >
                  <path d="M4.5 3.2v9.6l8-4.8-8-4.8z" />
                </svg>
              </Link>

              <div className="kb-hero__secondary-links">
                {isAuthenticated ? (
                  user?.role === 'admin' ? (
                    <Link to="/admin" className="kb-btn kb-btn--secondary kb-btn--md">
                      Admin Control
                    </Link>
                  ) : (
                    <Link to="/profile" className="kb-btn kb-btn--secondary kb-btn--md">
                      My Profile
                    </Link>
                  )
                ) : (
                  <>
                    <Link to="/login" className="kb-btn kb-btn--secondary kb-btn--md">
                      Sign In
                    </Link>
                    <Link to="/signup" className="kb-btn kb-btn--ghost kb-btn--md">
                      Create Fan Account
                    </Link>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Broadcast Matchup Card + Experience Card */}
      <section className="kb-broadcast-grid" aria-label="Live match centre and features">
        <div className="kb-matchup-card">
          <div className="kb-matchup-card__header">
            <div className="kb-matchup-card__title">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                className="kb-matchup-card__signal"
                aria-hidden="true"
              >
                <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5M19.1 4.9c3.9 3.9 3.9 10.3 0 14.2M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" />
                <circle cx="12" cy="12" r="2" fill="currentColor" />
              </svg>
              <span>LIVE MATCH</span>
            </div>

            {match ? (
              <Link to="/match/demo" className="kb-matchup-card__status-link">
                <span
                  className={[
                    'kb-status-pill',
                    match.status === 'live' ? 'kb-status-pill--live' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <span className="kb-status-pill__dot" aria-hidden="true" />
                  {match.status === 'live' ? 'LIVE' : match.status.toUpperCase()}
                </span>
                <span className="kb-status-text">
                  {match.status === 'live'
                    ? 'Match In Progress'
                    : match.result || 'View Match Room'}
                </span>
                <span aria-hidden="true">&rsaquo;</span>
              </Link>
            ) : null}
          </div>

          {loading ? (
            <div className="kb-matchup-state">
              <Spinner size="md" label="Loading live match" />
              <div>
                <p className="kb-matchup-state__title">Syncing Match Feed</p>
                <p className="kb-matchup-state__copy">
                  Connecting to authoritative match scoreboard...
                </p>
              </div>
            </div>
          ) : error || !match ? (
            <div className="kb-matchup-state kb-matchup-state--error">
              <p className="kb-matchup-state__eyebrow">Feed Offline</p>
              <p className="kb-matchup-state__title">Live Match Unavailable</p>
              <p className="kb-matchup-state__copy">
                {error || 'Unable to reach the live match service right now.'}
              </p>
              <div className="kb-matchup-state__actions">
                <Button variant="primary" size="sm" onClick={() => void loadLiveMatch()}>
                  Retry Connection
                </Button>
                <Link to="/match/demo" className="kb-btn kb-btn--secondary kb-btn--sm">
                  Open Match Room
                </Link>
              </div>
            </div>
          ) : (
            <div className="kb-matchup-body">
              <div className="kb-matchup-teams" aria-label={`${match.teamA} vs ${match.teamB}`}>
                <div className="kb-matchup-team kb-matchup-team--left">
                  <TeamCrest teamName={match.teamA} />
                  <span className="kb-matchup-team__name">{match.teamA}</span>
                </div>

                <div className="kb-matchup-vs" aria-hidden="true">
                  <span className="kb-matchup-vs__slash">/</span>
                  <span className="kb-matchup-vs__text">VS</span>
                  <span className="kb-matchup-vs__slash">/</span>
                </div>

                <div className="kb-matchup-team kb-matchup-team--right">
                  <span className="kb-matchup-team__name">{match.teamB}</span>
                  <TeamCrest teamName={match.teamB} />
                </div>
              </div>

              <div className="kb-matchup-scoreboard" aria-label="Live score">
                <div className="kb-matchup-score-main">
                  <span className="kb-matchup-batting">{match.battingTeam}</span>
                  <span className="kb-matchup-digits">
                    <span>{match.totalRuns ?? 0}</span>
                    <span className="kb-matchup-sep">/</span>
                    <span className="kb-matchup-wickets">{match.wickets ?? 0}</span>
                  </span>
                  <span className="kb-matchup-overs">{oversDisplay} ov</span>
                </div>

                <div className="kb-matchup-metrics">
                  <span>CRR {crr}</span>
                  <span>Seq #{match.lastSeq ?? 0}</span>
                  {match.striker ? (
                    <span>
                      <strong>{match.striker}</strong> *
                    </span>
                  ) : null}
                </div>

                {recentBalls.length > 0 ? (
                  <div className="kb-matchup-balls" aria-label="Recent deliveries">
                    {recentBalls.map((b) => {
                      const chip = getBallChip(b);
                      return (
                        <span
                          key={b.id || b.seq}
                          className={`kb-mini-chip kb-mini-chip--${chip.tone}`}
                          title={`Seq #${b.seq}`}
                        >
                          {chip.label}
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <p className="kb-matchup-meta">
                Innings {match.currentInnings} of 2 &middot; {match.oversLimit} Overs
                {match.cycleNumber > 1 ? ` · Cycle #${match.cycleNumber}` : ''}
                {typeof match.target === 'number' ? ` · Target ${match.target}` : ''}
              </p>
            </div>
          )}
        </div>

        {/* Right Card: Krikbuzz Live Experience */}
        <aside className="kb-experience-card" aria-label="Krikbuzz Live Experience">
          <div className="kb-experience-card__header">
            <span className="kb-experience-card__crown" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M3 18h18v2H3v-2zm0-2l2-9 4.5 4L12 5l2.5 6L19 7l2 9H3z" />
              </svg>
            </span>
            <h2 className="kb-experience-card__title">Krikbuzz Live Experience</h2>
          </div>

          <ul className="kb-experience-list">
            {EXPERIENCE_ITEMS.map((item) => (
              <li key={item.label} className="kb-experience-list__item">
                <span
                  className={[
                    'kb-experience-list__dot',
                    item.tone === 'ai' ? 'kb-experience-list__dot--ai' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  aria-hidden="true"
                />
                <span>{item.label}</span>
              </li>
            ))}
          </ul>

          <p className="kb-experience-card__tagline">Play. Predict. Win.</p>
        </aside>
      </section>

      {/* Bottom 4-Card Feature Strip */}
      <section className="kb-feature-strip" aria-label="Platform capabilities">
        {FEATURE_STRIP_ITEMS.map((item) => (
          <Link key={item.id} to={item.to} className="kb-strip-card">
            <div
              className={[
                'kb-strip-card__icon',
                item.tone === 'ai' ? 'kb-strip-card__icon--ai' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {item.icon}
            </div>
            <div className="kb-strip-card__body">
              <h3 className="kb-strip-card__title">{item.title}</h3>
              <p className="kb-strip-card__subtitle">{item.subtitle}</p>
            </div>
            <span className="kb-strip-card__arrow" aria-hidden="true">
              &rarr;
            </span>
          </Link>
        ))}
      </section>

      {/* Editorial Footer Strip */}
      <footer className="kb-landing-footer">
        <div className="kb-landing-footer__brand">
          <span className="kb-brand__mark" aria-hidden="true" />
          <span className="kb-landing-footer__logo">
            KRIKBUZZ <span className="kb-landing-footer__live">LIVE</span>
          </span>
          <span className="kb-landing-footer__sep" aria-hidden="true">
            &middot;
          </span>
          <span className="kb-landing-footer__muted">Cricket, connected.</span>
        </div>
        <p className="kb-landing-footer__tagline">Live. Engage. Belong.</p>
      </footer>
    </div>
  );
}
