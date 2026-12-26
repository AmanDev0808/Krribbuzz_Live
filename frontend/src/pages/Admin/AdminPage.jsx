import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { Input } from '../../components/ui/Input';
import { Spinner } from '../../components/ui/Spinner';
import {
  createMatch,
  getMatchById,
  listMatches,
  recordDelivery,
  simulateMatchStep,
  startSecondInnings,
} from '../../services/match/matchApi';
import './AdminPage.css';

const DELIVERY_OPTIONS = [
  { value: 'normal', label: 'Normal' },
  { value: 'wide', label: 'Wide' },
  { value: 'no_ball', label: 'No Ball' },
  { value: 'bye', label: 'Bye' },
  { value: 'leg_bye', label: 'Leg Bye' },
];

const WICKET_OPTIONS = [
  { value: 'caught', label: 'Caught' },
  { value: 'bowled', label: 'Bowled' },
  { value: 'lbw', label: 'LBW' },
  { value: 'run_out', label: 'Run Out' },
  { value: 'stumped', label: 'Stumped' },
  { value: 'hit_wicket', label: 'Hit Wicket' },
];

const QUICK_RUNS = [0, 1, 2, 3, 4, 6];

function formatRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

function formatApiError(err, fallback) {
  if (!err) return fallback;
  const details = err.details;
  if (details && Array.isArray(details.errors) && details.errors.length > 0) {
    const first = details.errors[0];
    if (typeof first === 'string') return first;
    if (first?.message) return first.message;
  }
  return err.message || fallback;
}

export function AdminPage() {
  const [matches, setMatches] = useState([]);
  const [selectedMatch, setSelectedMatch] = useState(null);
  const [loadingMatches, setLoadingMatches] = useState(true);
  const [loadingSelected, setLoadingSelected] = useState(false);
  const [listError, setListError] = useState(null);

  const [actionSuccess, setActionSuccess] = useState(null);
  const [actionError, setActionError] = useState(null);

  // Create Match form state
  const [createForm, setCreateForm] = useState({
    teamA: '',
    teamB: '',
    battingTeam: '',
    oversLimit: '20',
    striker: '',
    nonStriker: '',
  });
  const [creatingMatch, setCreatingMatch] = useState(false);
  const [createError, setCreateError] = useState(null);

  // Manual Scoring state
  const [ballForm, setBallForm] = useState({
    bowler: '',
    deliveryType: 'normal',
    batterRuns: 0,
    extraRuns: 0,
    noBallExtraType: '',
    isWicket: false,
    wicketKind: 'caught',
    dismissedBatter: '',
    newBatter: '',
  });
  const [submittingBall, setSubmittingBall] = useState(false);
  const [ballError, setBallError] = useState(null);
  const ballSubmitLockRef = useRef(false);

  // Second Innings Control state
  const [inningsForm, setInningsForm] = useState({
    striker: '',
    nonStriker: '',
  });
  const [confirmingInnings, setConfirmingInnings] = useState(false);
  const [startingInnings, setStartingInnings] = useState(false);
  const [inningsError, setInningsError] = useState(null);

  // Simulator Control state
  const [confirmingSimulate, setConfirmingSimulate] = useState(false);
  const [simulatingStep, setSimulatingStep] = useState(false);
  const [simulateError, setSimulateError] = useState(null);

  const syncMatchInList = useCallback((updatedMatch) => {
    if (!updatedMatch?.id) return;
    setSelectedMatch(updatedMatch);
    setMatches((prev) => {
      const exists = prev.some((m) => m.id === updatedMatch.id);
      if (!exists) return [updatedMatch, ...prev];
      return prev.map((m) => (m.id === updatedMatch.id ? updatedMatch : m));
    });
  }, []);

  const selectMatchById = useCallback(async (matchId) => {
    if (!matchId) return;
    setLoadingSelected(true);
    setBallError(null);
    setInningsError(null);
    setSimulateError(null);
    setConfirmingInnings(false);
    setConfirmingSimulate(false);
    try {
      const fresh = await getMatchById(matchId);
      syncMatchInList(fresh);
    } catch (err) {
      setActionError(formatApiError(err, 'Failed to load match details.'));
    } finally {
      setLoadingSelected(false);
    }
  }, [syncMatchInList]);

  const loadMatches = useCallback(async (preferredMatchId = null) => {
    setLoadingMatches(true);
    setListError(null);
    try {
      const list = await listMatches();
      setMatches(list);

      if (list.length === 0) {
        setSelectedMatch(null);
        return;
      }

      const target =
        (preferredMatchId && list.find((m) => m.id === preferredMatchId)) ||
        list.find((m) => m.isDemo && m.status === 'live') ||
        list.find((m) => m.isDemo) ||
        list[0];

      if (target) {
        const fresh = await getMatchById(target.id);
        syncMatchInList(fresh);
      }
    } catch (err) {
      setListError(formatApiError(err, 'Unable to load matches.'));
    } finally {
      setLoadingMatches(false);
    }
  }, [syncMatchInList]);

  useEffect(() => {
    void loadMatches();
  }, [loadMatches]);

  async function handleCreateMatch(e) {
    e.preventDefault();
    setCreateError(null);
    setActionSuccess(null);
    setActionError(null);

    const teamA = createForm.teamA.trim();
    const teamB = createForm.teamB.trim();
    const battingTeam = createForm.battingTeam.trim();
    const striker = createForm.striker.trim();
    const nonStriker = createForm.nonStriker.trim();
    const oversLimit = Number.parseInt(createForm.oversLimit, 10);

    if (!teamA || !teamB || !striker || !nonStriker) {
      setCreateError('Team A, Team B, Striker, and Non-Striker are required.');
      return;
    }
    if (!Number.isInteger(oversLimit) || oversLimit < 1 || oversLimit > 50) {
      setCreateError('Overs limit must be a whole number between 1 and 50.');
      return;
    }

    setCreatingMatch(true);
    try {
      const payload = {
        teamA,
        teamB,
        oversLimit,
        striker,
        nonStriker,
        ...(battingTeam ? { battingTeam } : {}),
      };
      const created = await createMatch(payload);
      syncMatchInList(created);
      setCreateForm({
        teamA: '',
        teamB: '',
        battingTeam: '',
        oversLimit: '20',
        striker: '',
        nonStriker: '',
      });
      setActionSuccess(`Created match ${created.teamA} vs ${created.teamB}.`);
    } catch (err) {
      setCreateError(formatApiError(err, 'Failed to create match.'));
    } finally {
      setCreatingMatch(false);
    }
  }

  async function handleRecordDelivery(e) {
    e.preventDefault();
    if (!selectedMatch || ballSubmitLockRef.current || submittingBall) return;

    setBallError(null);
    setActionSuccess(null);
    setActionError(null);

    const bowler = ballForm.bowler.trim();
    if (!bowler) {
      setBallError('Bowler name is required.');
      return;
    }

    const batterRuns = Number(ballForm.batterRuns);
    const extraRuns = Number(ballForm.extraRuns);
    if (!Number.isInteger(batterRuns) || batterRuns < 0 || batterRuns > 6) {
      setBallError('Batter runs must be between 0 and 6.');
      return;
    }
    if (!Number.isInteger(extraRuns) || extraRuns < 0 || extraRuns > 6) {
      setBallError('Extra runs must be between 0 and 6.');
      return;
    }

    const payload = {
      bowler,
      deliveryType: ballForm.deliveryType,
      batterRuns,
      extraRuns,
      expectedSeq: selectedMatch.lastSeq ?? 0,
      ...(ballForm.deliveryType === 'no_ball' && ballForm.noBallExtraType
        ? { noBallExtraType: ballForm.noBallExtraType }
        : {}),
      ...(ballForm.isWicket
        ? {
            wicket: {
              kind: ballForm.wicketKind,
              ...(ballForm.dismissedBatter.trim()
                ? { dismissedBatter: ballForm.dismissedBatter.trim() }
                : {}),
              ...(ballForm.newBatter.trim() ? { newBatter: ballForm.newBatter.trim() } : {}),
            },
          }
        : { wicket: null }),
    };

    ballSubmitLockRef.current = true;
    setSubmittingBall(true);
    try {
      const result = await recordDelivery(selectedMatch.id, payload);
      syncMatchInList(result.match);
      setActionSuccess(
        `Recorded seq #${result.ball.seq}: ${result.match.totalRuns}/${result.match.wickets} (${result.match.overs ?? `${result.match.currentOver}.${result.match.ballInOver}`} ov).`,
      );
      setBallForm((prev) => ({
        ...prev,
        isWicket: false,
        dismissedBatter: '',
        newBatter: '',
      }));
    } catch (err) {
      setBallError(formatApiError(err, 'Failed to record delivery.'));
    } finally {
      ballSubmitLockRef.current = false;
      setSubmittingBall(false);
    }
  }

  function handleRequestInningsConfirm(e) {
    e.preventDefault();
    setInningsError(null);
    setActionSuccess(null);

    if (!inningsForm.striker.trim() || !inningsForm.nonStriker.trim()) {
      setInningsError('2nd innings striker and non-striker are required.');
      return;
    }
    setConfirmingInnings(true);
  }

  async function handleConfirmSecondInnings() {
    if (!selectedMatch || startingInnings) return;
    setInningsError(null);
    setActionSuccess(null);
    setStartingInnings(true);

    try {
      const updated = await startSecondInnings(selectedMatch.id, {
        striker: inningsForm.striker.trim(),
        nonStriker: inningsForm.nonStriker.trim(),
      });
      syncMatchInList(updated);
      setConfirmingInnings(false);
      setInningsForm({ striker: '', nonStriker: '' });
      setActionSuccess(
        `Started 2nd innings for ${updated.battingTeam} (target ${updated.target ?? 'TBD'}).`,
      );
    } catch (err) {
      setInningsError(formatApiError(err, 'Failed to start second innings.'));
      setConfirmingInnings(false);
    } finally {
      setStartingInnings(false);
    }
  }

  async function handleConfirmSimulateStep() {
    if (!selectedMatch || simulatingStep) return;
    setSimulateError(null);
    setActionSuccess(null);
    setSimulatingStep(true);

    try {
      const result = await simulateMatchStep(selectedMatch.id);
      syncMatchInList(result.match);
      setConfirmingSimulate(false);
      if (result.ball) {
        setActionSuccess(
          `Simulated delivery seq #${result.ball.seq}: ${result.match.totalRuns}/${result.match.wickets} (${result.match.overs ?? `${result.match.currentOver}.${result.match.ballInOver}`} ov).`,
        );
      } else {
        setActionSuccess(
          `Simulator step completed. Match status: ${result.match.status}.`,
        );
      }
    } catch (err) {
      setSimulateError(formatApiError(err, 'Failed to trigger simulator step.'));
      setConfirmingSimulate(false);
    } finally {
      setSimulatingStep(false);
    }
  }

  const oversDisplay = selectedMatch
    ? selectedMatch.overs ?? `${selectedMatch.currentOver ?? 0}.${selectedMatch.ballInOver ?? 0}`
    : '0.0';
  const crr = selectedMatch
    ? formatRunRate(selectedMatch.totalRuns ?? 0, selectedMatch.legalBalls ?? 0)
    : '0.00';
  const canScoreDelivery = Boolean(selectedMatch && selectedMatch.status === 'live');
  const canStartSecondInnings = Boolean(
    selectedMatch &&
      selectedMatch.currentInnings === 1 &&
      selectedMatch.status === 'innings_break',
  );
  const canSimulateStep = Boolean(
    selectedMatch && (selectedMatch.status !== 'completed' || selectedMatch.isDemo),
  );

  return (
    <div className="kb-admin">
      {/* Header */}
      <header className="kb-admin__header">
        <div>
          <div className="kb-admin__eyebrow">
            <span className="kb-admin__dot" aria-hidden="true" />
            <span>Admin Match Control</span>
          </div>
          <h1 className="kb-admin__title">Match Control &amp; Scoring</h1>
          <p className="kb-admin__subtitle">
            Authoritative match creation, ball-by-ball scoring, innings transitions, and
            simulator step control.
          </p>
        </div>

        <div className="kb-admin__header-actions">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadMatches(selectedMatch?.id ?? null)}
            disabled={loadingMatches}
          >
            {loadingMatches ? 'Refreshing...' : 'Refresh Matches'}
          </Button>
          {selectedMatch ? (
            <Link
              to={selectedMatch.isDemo ? '/match/demo' : `/match/${selectedMatch.id}`}
              className="kb-btn kb-btn--ghost kb-btn--sm"
            >
              Open Match Room &rarr;
            </Link>
          ) : null}
        </div>
      </header>

      {/* Global Feedback Banners */}
      {actionSuccess ? (
        <div className="kb-admin-banner kb-admin-banner--success" role="status" aria-live="polite">
          <span>{actionSuccess}</span>
          <button
            type="button"
            className="kb-admin-banner__close"
            onClick={() => setActionSuccess(null)}
            aria-label="Dismiss notification"
          >
            &times;
          </button>
        </div>
      ) : null}

      {actionError ? (
        <div className="kb-admin-banner kb-admin-banner--error" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="kb-admin-banner__close"
            onClick={() => setActionError(null)}
            aria-label="Dismiss error"
          >
            &times;
          </button>
        </div>
      ) : null}

      <div className="kb-admin__grid">
        {/* Left Column: Match Selector + Live Snapshot + Create Match */}
        <div className="kb-admin__col">
          <Card padding="md" className="kb-admin-card">
            <div className="kb-admin-card__head">
              <h2 className="kb-admin-card__title">Available Matches</h2>
              <span className="kb-admin-count">{matches.length}</span>
            </div>

            {loadingMatches ? (
              <div className="kb-admin-state">
                <Spinner size="md" label="Loading matches" />
                <p className="kb-admin-state__copy">Loading matches from backend...</p>
              </div>
            ) : listError ? (
              <div className="kb-admin-state kb-admin-state--error" role="alert">
                <p className="kb-admin-state__copy">{listError}</p>
                <Button variant="primary" size="sm" onClick={() => void loadMatches()}>
                  Retry
                </Button>
              </div>
            ) : matches.length === 0 ? (
              <div className="kb-admin-state">
                <p className="kb-admin-state__copy">
                  No matches found. Create a match below to begin scoring.
                </p>
              </div>
            ) : (
              <ul className="kb-match-list" aria-label="Matches list">
                {matches.map((m) => {
                  const isSelected = selectedMatch?.id === m.id;
                  const mOvers = m.overs ?? `${m.currentOver ?? 0}.${m.ballInOver ?? 0}`;
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        className={[
                          'kb-match-item',
                          isSelected ? 'kb-match-item--selected' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        aria-pressed={isSelected}
                        onClick={() => void selectMatchById(m.id)}
                      >
                        <div className="kb-match-item__top">
                          <span className="kb-match-item__teams">
                            {m.teamA} vs {m.teamB}
                          </span>
                          <div className="kb-match-item__badges">
                            {m.isDemo ? <span className="kb-badge kb-badge--lime">DEMO</span> : null}
                            <span
                              className={[
                                'kb-badge',
                                m.status === 'live' ? 'kb-badge--live' : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                            >
                              {m.status}
                            </span>
                          </div>
                        </div>
                        <div className="kb-match-item__meta">
                          <span>
                            {m.battingTeam}: {m.totalRuns ?? 0}/{m.wickets ?? 0} ({mOvers} ov)
                          </span>
                          <span>Innings {m.currentInnings}/2</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {/* Selected Match Scoreboard */}
          {selectedMatch ? (
            <Card padding="md" className="kb-admin-card kb-admin-card--highlight">
              <div className="kb-admin-card__head">
                <h2 className="kb-admin-card__title">Selected Match Snapshot</h2>
                {loadingSelected ? <Spinner size="sm" label="Refreshing match" /> : null}
              </div>

              <div className="kb-snapshot__matchup">
                <div>
                  <p className="kb-snapshot__teams">
                    {selectedMatch.teamA} vs {selectedMatch.teamB}
                  </p>
                  <p className="kb-snapshot__sub">
                    Batting: <strong>{selectedMatch.battingTeam}</strong> &middot; Bowling:{' '}
                    <strong>{selectedMatch.bowlingTeam}</strong>
                  </p>
                </div>
                <div className="kb-snapshot__score">
                  <span className="kb-snapshot__runs">
                    {selectedMatch.totalRuns ?? 0}/{selectedMatch.wickets ?? 0}
                  </span>
                  <span className="kb-snapshot__overs">{oversDisplay} ov</span>
                </div>
              </div>

              <div className="kb-snapshot__stats">
                <div>
                  <span className="kb-snapshot__label">Status</span>
                  <span className="kb-snapshot__val">{selectedMatch.status}</span>
                </div>
                <div>
                  <span className="kb-snapshot__label">Innings</span>
                  <span className="kb-snapshot__val">{selectedMatch.currentInnings} / 2</span>
                </div>
                <div>
                  <span className="kb-snapshot__label">CRR</span>
                  <span className="kb-snapshot__val">{crr}</span>
                </div>
                <div>
                  <span className="kb-snapshot__label">Seq</span>
                  <span className="kb-snapshot__val">#{selectedMatch.lastSeq ?? 0}</span>
                </div>
              </div>

              <div className="kb-snapshot__crease">
                <span>
                  Striker: <strong>{selectedMatch.striker || '—'}</strong>
                </span>
                <span>
                  Non-Striker: <strong>{selectedMatch.nonStriker || '—'}</strong>
                </span>
                {typeof selectedMatch.target === 'number' ? (
                  <span className="kb-snapshot__target">Target: {selectedMatch.target}</span>
                ) : null}
              </div>

              {selectedMatch.firstInnings ? (
                <p className="kb-admin-state__copy">
                  1st Innings ({selectedMatch.firstInnings.battingTeam}):{' '}
                  <strong>
                    {selectedMatch.firstInnings.totalRuns}/{selectedMatch.firstInnings.wickets}
                  </strong>{' '}
                  ({Math.floor((selectedMatch.firstInnings.legalBalls ?? 0) / 6)}.
                  {(selectedMatch.firstInnings.legalBalls ?? 0) % 6} ov)
                </p>
              ) : null}

              {selectedMatch.result ? (
                <p className="kb-snapshot__result">{selectedMatch.result}</p>
              ) : null}
            </Card>
          ) : null}

          {/* Create Match Form */}
          <Card padding="md" className="kb-admin-card">
            <div className="kb-admin-card__head">
              <h2 className="kb-admin-card__title">Create New Match</h2>
            </div>

            <form className="kb-admin-form" onSubmit={handleCreateMatch} noValidate>
              <div className="kb-admin-form__row">
                <Input
                  label="Team A"
                  value={createForm.teamA}
                  onChange={(e) => setCreateForm((p) => ({ ...p, teamA: e.target.value }))}
                  placeholder="India"
                  disabled={creatingMatch}
                  required
                />
                <Input
                  label="Team B"
                  value={createForm.teamB}
                  onChange={(e) => setCreateForm((p) => ({ ...p, teamB: e.target.value }))}
                  placeholder="Australia"
                  disabled={creatingMatch}
                  required
                />
              </div>

              <div className="kb-admin-form__row">
                <Input
                  label="Batting Team (optional)"
                  value={createForm.battingTeam}
                  onChange={(e) => setCreateForm((p) => ({ ...p, battingTeam: e.target.value }))}
                  placeholder="Defaults to Team A"
                  disabled={creatingMatch}
                />
                <Input
                  label="Overs Limit"
                  type="number"
                  min="1"
                  max="50"
                  value={createForm.oversLimit}
                  onChange={(e) => setCreateForm((p) => ({ ...p, oversLimit: e.target.value }))}
                  disabled={creatingMatch}
                  required
                />
              </div>

              <div className="kb-admin-form__row">
                <Input
                  label="Opening Striker"
                  value={createForm.striker}
                  onChange={(e) => setCreateForm((p) => ({ ...p, striker: e.target.value }))}
                  placeholder="Rohit Sharma"
                  disabled={creatingMatch}
                  required
                />
                <Input
                  label="Opening Non-Striker"
                  value={createForm.nonStriker}
                  onChange={(e) => setCreateForm((p) => ({ ...p, nonStriker: e.target.value }))}
                  placeholder="Shubman Gill"
                  disabled={creatingMatch}
                  required
                />
              </div>

              {createError ? (
                <p className="kb-admin-error" role="alert">
                  {createError}
                </p>
              ) : null}

              <Button type="submit" variant="primary" disabled={creatingMatch}>
                {creatingMatch ? 'Creating Match...' : 'Create Match'}
              </Button>
            </form>
          </Card>
        </div>

        {/* Right Column: Manual Scoring + Innings Control + Simulator Control */}
        <div className="kb-admin__col">
          {/* Manual Scoring */}
          <Card padding="md" className="kb-admin-card">
            <div className="kb-admin-card__head">
              <h2 className="kb-admin-card__title">Manual Ball-by-Ball Scoring</h2>
              {selectedMatch ? (
                <span className="kb-badge">Seq #{selectedMatch.lastSeq ?? 0}</span>
              ) : null}
            </div>

            {!selectedMatch ? (
              <p className="kb-admin-state__copy">Select a match to record deliveries.</p>
            ) : !canScoreDelivery ? (
              <p className="kb-admin-state__copy">
                Scoring is disabled because match status is <strong>{selectedMatch.status}</strong>.
              </p>
            ) : null}

            <form className="kb-admin-form" onSubmit={handleRecordDelivery} noValidate>
              <div className="kb-admin-form__row">
                <Input
                  label="Bowler"
                  value={ballForm.bowler}
                  onChange={(e) => setBallForm((p) => ({ ...p, bowler: e.target.value }))}
                  placeholder="Pat Cummins"
                  disabled={!canScoreDelivery || submittingBall}
                  required
                />

                <div className="kb-field">
                  <label htmlFor="kb-delivery-type" className="kb-field__label">
                    Delivery Type
                  </label>
                  <select
                    id="kb-delivery-type"
                    className="kb-select"
                    value={ballForm.deliveryType}
                    onChange={(e) =>
                      setBallForm((p) => ({ ...p, deliveryType: e.target.value }))
                    }
                    disabled={!canScoreDelivery || submittingBall}
                  >
                    {DELIVERY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="kb-field">
                <span className="kb-field__label">Batter Runs</span>
                <div className="kb-runs-grid" role="group" aria-label="Quick batter runs">
                  {QUICK_RUNS.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={[
                        'kb-run-chip',
                        Number(ballForm.batterRuns) === r ? 'kb-run-chip--active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onClick={() => setBallForm((p) => ({ ...p, batterRuns: r }))}
                      disabled={!canScoreDelivery || submittingBall}
                    >
                      {r}
                    </button>
                  ))}
                </div>
              </div>

              <div className="kb-admin-form__row">
                <Input
                  label="Batter Runs (0–6)"
                  type="number"
                  min="0"
                  max="6"
                  value={ballForm.batterRuns}
                  onChange={(e) => setBallForm((p) => ({ ...p, batterRuns: e.target.value }))}
                  disabled={!canScoreDelivery || submittingBall}
                />
                <Input
                  label="Extra Runs (0–6)"
                  type="number"
                  min="0"
                  max="6"
                  value={ballForm.extraRuns}
                  onChange={(e) => setBallForm((p) => ({ ...p, extraRuns: e.target.value }))}
                  disabled={!canScoreDelivery || submittingBall}
                />
              </div>

              {ballForm.deliveryType === 'no_ball' ? (
                <div className="kb-field">
                  <label htmlFor="kb-noball-extra" className="kb-field__label">
                    No-Ball Extra Type (optional)
                  </label>
                  <select
                    id="kb-noball-extra"
                    className="kb-select"
                    value={ballForm.noBallExtraType}
                    onChange={(e) =>
                      setBallForm((p) => ({ ...p, noBallExtraType: e.target.value }))
                    }
                    disabled={!canScoreDelivery || submittingBall}
                  >
                    <option value="">None</option>
                    <option value="bye">Bye</option>
                    <option value="leg_bye">Leg Bye</option>
                  </select>
                </div>
              ) : null}

              <div className="kb-wicket-box">
                <label className="kb-checkbox">
                  <input
                    type="checkbox"
                    checked={ballForm.isWicket}
                    onChange={(e) => setBallForm((p) => ({ ...p, isWicket: e.target.checked }))}
                    disabled={!canScoreDelivery || submittingBall}
                  />
                  <span>Wicket fell on this delivery</span>
                </label>

                {ballForm.isWicket ? (
                  <div className="kb-wicket-fields">
                    <div className="kb-field">
                      <label htmlFor="kb-wicket-kind" className="kb-field__label">
                        Wicket Kind
                      </label>
                      <select
                        id="kb-wicket-kind"
                        className="kb-select"
                        value={ballForm.wicketKind}
                        onChange={(e) =>
                          setBallForm((p) => ({ ...p, wicketKind: e.target.value }))
                        }
                        disabled={!canScoreDelivery || submittingBall}
                      >
                        {WICKET_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="kb-admin-form__row">
                      <Input
                        label="Dismissed Batter (optional)"
                        value={ballForm.dismissedBatter}
                        onChange={(e) =>
                          setBallForm((p) => ({ ...p, dismissedBatter: e.target.value }))
                        }
                        placeholder={selectedMatch?.striker || 'Striker'}
                        disabled={!canScoreDelivery || submittingBall}
                      />
                      <Input
                        label="New Batter (optional)"
                        value={ballForm.newBatter}
                        onChange={(e) =>
                          setBallForm((p) => ({ ...p, newBatter: e.target.value }))
                        }
                        placeholder="Incoming batter"
                        disabled={!canScoreDelivery || submittingBall}
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              {ballError ? (
                <p className="kb-admin-error" role="alert">
                  {ballError}
                </p>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                disabled={!canScoreDelivery || submittingBall}
              >
                {submittingBall ? 'Recording Delivery...' : 'Record Delivery'}
              </Button>
            </form>
          </Card>

          {/* Innings Control */}
          <Card padding="md" className="kb-admin-card">
            <div className="kb-admin-card__head">
              <h2 className="kb-admin-card__title">Innings Control</h2>
              {selectedMatch ? (
                <span className="kb-badge">Innings {selectedMatch.currentInnings}</span>
              ) : null}
            </div>

            {selectedMatch && !canStartSecondInnings ? (
              <p className="kb-admin-state__copy">
                {selectedMatch.status === 'completed'
                  ? 'Match is completed. Second innings transition is unavailable.'
                  : selectedMatch.currentInnings === 2
                    ? 'Second innings is already in progress.'
                    : 'Second innings can only be started during innings break.'}
              </p>
            ) : null}

            <form className="kb-admin-form" onSubmit={handleRequestInningsConfirm} noValidate>
              <div className="kb-admin-form__row">
                <Input
                  label="2nd Innings Striker"
                  value={inningsForm.striker}
                  onChange={(e) => setInningsForm((p) => ({ ...p, striker: e.target.value }))}
                  placeholder="Travis Head"
                  disabled={!canStartSecondInnings || startingInnings}
                />
                <Input
                  label="2nd Innings Non-Striker"
                  value={inningsForm.nonStriker}
                  onChange={(e) =>
                    setInningsForm((p) => ({ ...p, nonStriker: e.target.value }))
                  }
                  placeholder="Mitchell Marsh"
                  disabled={!canStartSecondInnings || startingInnings}
                />
              </div>

              {inningsError ? (
                <p className="kb-admin-error" role="alert">
                  {inningsError}
                </p>
              ) : null}

              {confirmingInnings ? (
                <div className="kb-confirm-bar" role="region" aria-label="Confirm start second innings">
                  <p className="kb-confirm-bar__text">
                    Start 2nd innings with <strong>{inningsForm.striker.trim()}</strong> &amp;{' '}
                    <strong>{inningsForm.nonStriker.trim()}</strong>?
                  </p>
                  <div className="kb-confirm-bar__actions">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void handleConfirmSecondInnings()}
                      disabled={startingInnings}
                    >
                      {startingInnings ? 'Starting...' : 'Confirm Start 2nd Innings'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmingInnings(false)}
                      disabled={startingInnings}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={!canStartSecondInnings || startingInnings}
                >
                  Start 2nd Innings
                </Button>
              )}
            </form>
          </Card>

          {/* Simulator Control */}
          <Card padding="md" className="kb-admin-card">
            <div className="kb-admin-card__head">
              <h2 className="kb-admin-card__title">Simulator Control</h2>
              <span className="kb-badge kb-badge--ai">Single Step</span>
            </div>

            <p className="kb-admin-state__copy">
              Trigger one authoritative simulated delivery or lifecycle step for the selected match
              via <code>POST /api/matches/:id/simulate</code>.
            </p>

            {simulateError ? (
              <p className="kb-admin-error" role="alert">
                {simulateError}
              </p>
            ) : null}

            {confirmingSimulate ? (
              <div className="kb-confirm-bar" role="region" aria-label="Confirm simulator step">
                <p className="kb-confirm-bar__text">
                  Trigger one simulator step for{' '}
                  <strong>
                    {selectedMatch?.teamA} vs {selectedMatch?.teamB}
                  </strong>
                  ?
                </p>
                <div className="kb-confirm-bar__actions">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handleConfirmSimulateStep()}
                    disabled={!canSimulateStep || simulatingStep}
                  >
                    {simulatingStep ? 'Simulating...' : 'Confirm Simulate Step'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmingSimulate(false)}
                    disabled={simulatingStep}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="secondary"
                onClick={() => {
                  setSimulateError(null);
                  setConfirmingSimulate(true);
                }}
                disabled={!canSimulateStep || simulatingStep}
              >
                Simulate Next Delivery
              </Button>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
