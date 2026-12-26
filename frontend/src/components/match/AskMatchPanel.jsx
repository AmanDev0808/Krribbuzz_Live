import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { SUGGESTED_ASK_QUESTIONS } from '../../hooks/useMatchAskAndSummary';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

function getAnswerSourceMeta(source) {
  switch (source) {
    case 'deterministic_fallback':
      return {
        label: 'Match Data Fallback',
        className: 'kb-commentary-ai__tag kb-commentary-ai__tag--fallback',
      };
    case 'cache':
      return {
        label: 'Cached AI Answer',
        className: 'kb-commentary-ai__tag kb-commentary-ai__tag--cache',
      };
    case 'grounded_guard':
      return {
        label: 'Grounded Guard',
        className: 'kb-commentary-ai__tag kb-commentary-ai__tag--guard',
      };
    default:
      return {
        label: 'AI Answer',
        className: 'kb-commentary-ai__tag',
      };
  }
}

export function AskMatchPanel({
  isAuthenticated,
  userRole,
  qaHistory,
  asking,
  askError,
  lastFailedQuestion,
  onAsk,
  onRetryAsk,
  selectedInnings,
  onSelectInnings,
  summaryStatus,
  summaryData,
  summaryLoading,
  summaryError,
  onRefreshSummary,
}) {
  const location = useLocation();
  const [question, setQuestion] = useState('');
  const isFan = isAuthenticated && userRole === 'fan';

  async function handleSubmit(e) {
    e.preventDefault();
    if (!isFan || asking) return;
    const result = await onAsk(question);
    if (result?.ok) {
      setQuestion('');
    }
  }

  async function handleChipClick(chipQuestion) {
    if (!isFan || asking) return;
    setQuestion(chipQuestion);
    const result = await onAsk(chipQuestion);
    if (result?.ok) {
      setQuestion('');
    }
  }

  if (!isAuthenticated) {
    return (
      <Card padding="lg" className="kb-ask-card">
        <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-ai)' }}>
          AI Match Companion
        </p>
        <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
          Ask Match & AI Summary
        </h2>
        <div className="kb-pred-auth-banner" style={{ marginTop: '0.75rem' }}>
          <div>
            <strong>Sign in to ask grounded match questions</strong>
            <p className="kb-commentary-subtitle">
              Ask about live scores, run rates, wickets, targets, and view AI innings summaries.
            </p>
          </div>
          <div className="kb-pred-auth-actions">
            <Link
              to="/login"
              state={{ from: `${location.pathname}${location.search || ''}` }}
              className="kb-btn kb-btn--primary kb-btn--sm"
            >
              Sign in
            </Link>
            <Link
              to="/signup"
              state={{ from: `${location.pathname}${location.search || ''}` }}
              className="kb-btn kb-btn--secondary kb-btn--sm"
            >
              Create Account
            </Link>
          </div>
        </div>
      </Card>
    );
  }

  if (userRole !== 'fan') {
    return (
      <Card padding="lg" className="kb-ask-card">
        <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-ai)' }}>
          AI Match Companion
        </p>
        <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
          Ask Match & AI Summary
        </h2>
        <div className="kb-pred-notice" role="status">
          Ask Match and AI summaries are available for fan accounts only.
        </div>
      </Card>
    );
  }

  const highlights = Array.isArray(summaryData?.highlights) ? summaryData.highlights : [];

  return (
    <div className="kb-ask-stack">
      <Card padding="lg" className="kb-ask-card">
        <div className="kb-commentary-header">
          <div>
            <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-ai)' }}>
              Grounded AI Companion
            </p>
            <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
              Ask Match
            </h2>
            <p className="kb-commentary-subtitle">
              Answers are strictly grounded in authoritative match and ball records.
            </p>
          </div>
        </div>

        <div className="kb-ask-chips" aria-label="Suggested match questions">
          {SUGGESTED_ASK_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              className="kb-ask-chip"
              disabled={asking}
              onClick={() => void handleChipClick(q)}
            >
              {q}
            </button>
          ))}
        </div>

        <form className="kb-chat-form" onSubmit={handleSubmit}>
          <div className="kb-chat-input-wrap">
            <label htmlFor="kb-ask-input" className="kb-sr-only">
              Ask a question about the match
            </label>
            <input
              id="kb-ask-input"
              type="text"
              className="kb-input"
              placeholder="Ask about score, wickets, target, or current batters..."
              value={question}
              maxLength={400}
              disabled={asking}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              size="md"
              disabled={asking || question.trim().length < 3}
            >
              {asking ? 'Asking...' : 'Ask'}
            </Button>
          </div>
        </form>

        {asking ? (
          <div className="kb-match-loading" style={{ paddingBlock: '0.5rem' }}>
            <Spinner size="sm" label="Generating grounded answer" />
            <span className="kb-commentary-subtitle">Checking authoritative match facts...</span>
          </div>
        ) : null}

        {askError ? (
          <div className="kb-commentary-error" role="alert">
            <span>{askError}</span>
            {lastFailedQuestion ? (
              <Button variant="secondary" size="sm" onClick={() => void onRetryAsk()}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : null}

        {qaHistory.length === 0 && !asking ? (
          <p className="kb-empty-text">
            Pick a suggested question above or ask anything about the live match state.
          </p>
        ) : (
          <ul className="kb-qa-list" aria-label="Ask Match answers">
            {qaHistory.map((item) => {
              const sourceMeta = getAnswerSourceMeta(item.source);
              return (
                <li key={item.id} className="kb-qa-item">
                  <p className="kb-qa-item__q">{item.question}</p>
                  <div className="kb-qa-item__a">
                    <span className={sourceMeta.className}>{sourceMeta.label}</span>
                    <p>{item.answer}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card padding="lg" className="kb-summary-card">
        <div className="kb-commentary-header">
          <div>
            <p className="kb-placeholder__eyebrow" style={{ color: 'var(--accent-ai)' }}>
              Post-Innings Recap
            </p>
            <h3 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
              AI Innings Summary · Innings {selectedInnings}
            </h3>
          </div>

          <div className="kb-summary-controls">
            <div className="kb-innings-switch" role="group" aria-label="Select innings summary">
              {[1, 2].map((inn) => (
                <button
                  key={inn}
                  type="button"
                  aria-pressed={selectedInnings === inn}
                  onClick={() => onSelectInnings(inn)}
                  className={[
                    'kb-innings-pill',
                    selectedInnings === inn ? 'kb-innings-pill--active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  Inn {inn}
                </button>
              ))}
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => void onRefreshSummary(selectedInnings)}
              disabled={summaryLoading}
            >
              Refresh
            </Button>
          </div>
        </div>

        {summaryError ? (
          <div className="kb-commentary-error" role="alert">
            <span>{summaryError}</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void onRefreshSummary(selectedInnings)}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {summaryLoading && !summaryData ? (
          <div className="kb-match-loading" style={{ paddingBlock: '0.75rem' }}>
            <Spinner size="sm" label="Loading AI innings summary" />
            <span className="kb-commentary-subtitle">Loading innings {selectedInnings} summary...</span>
          </div>
        ) : summaryStatus === 'ready' && summaryData ? (
          <div className="kb-summary-body">
            <p className="kb-summary-overview">{summaryData.overview}</p>

            {highlights.length > 0 ? (
              <div className="kb-summary-highlights">
                <span className="kb-commentary-ai__tag">Key Highlights</span>
                <ul className="kb-summary-highlights__list">
                  {highlights.map((hl, idx) => (
                    <li key={`${idx}-${hl}`} className="kb-summary-highlight-item">
                      {hl}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : !summaryError ? (
          <p className="kb-empty-text">
            Innings {selectedInnings} summary is pending. It will be generated once the innings completes.
          </p>
        ) : null}
      </Card>
    </div>
  );
}
