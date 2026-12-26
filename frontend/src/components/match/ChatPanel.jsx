import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CHAT_MAX_LENGTH } from '../../hooks/useMatchChat';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Spinner } from '../ui/Spinner';

function formatMessageTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ChatPanel({
  isAuthenticated,
  userId,
  userRole,
  messages,
  hasMore,
  loading,
  loadingMore,
  historyError,
  sending,
  sendError,
  onSend,
  onRetryHistory,
  onLoadMore,
  onClearSendError,
}) {
  const location = useLocation();
  const [draft, setDraft] = useState('');
  const isFan = isAuthenticated && userRole === 'fan';

  async function handleSubmit(e) {
    e.preventDefault();
    if (!isFan || sending) return;

    const result = await onSend(draft);
    if (result?.ok) {
      setDraft('');
    }
  }

  return (
    <Card padding="lg" className="kb-chat-card">
      <div className="kb-commentary-header">
        <div>
          <p className="kb-placeholder__eyebrow">Live Community</p>
          <h2 className="kb-section-title" style={{ marginTop: '0.25rem' }}>
            Match Chat
          </h2>
          <p className="kb-commentary-subtitle">
            Moderated fan room · Max 5 messages per 10 seconds
          </p>
        </div>

        {isFan ? (
          <Button variant="ghost" size="sm" onClick={onRetryHistory} disabled={loading}>
            Refresh
          </Button>
        ) : null}
      </div>

      {!isAuthenticated ? (
        <div className="kb-pred-auth-banner">
          <div>
            <strong>Sign in to join the live match chat</strong>
            <p className="kb-commentary-subtitle">
              Authenticated fans can read and send live messages during the match.
            </p>
          </div>
          <div className="kb-pred-auth-actions">
            <Link
              to="/login"
              state={{ from: `${location.pathname}${location.search || ''}` }}
              className="kb-btn kb-btn--primary kb-btn--sm"
            >
              Sign in to Chat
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
      ) : userRole !== 'fan' ? (
        <div className="kb-pred-notice" role="status">
          Match chat is available for fan accounts only.
        </div>
      ) : (
        <>
          {historyError ? (
            <div className="kb-commentary-error" role="alert">
              <span>{historyError}</span>
              <Button variant="secondary" size="sm" onClick={onRetryHistory}>
                Retry
              </Button>
            </div>
          ) : null}

          {hasMore ? (
            <div className="kb-chat-load-more">
              <Button
                variant="secondary"
                size="sm"
                onClick={onLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? 'Loading...' : 'Load newer messages'}
              </Button>
            </div>
          ) : null}

          <div className="kb-chat-timeline" role="log" aria-label="Match chat messages">
            {loading && messages.length === 0 ? (
              <div className="kb-match-loading" style={{ paddingBlock: '1rem' }}>
                <Spinner size="sm" label="Loading chat history" />
                <span className="kb-commentary-subtitle">Loading match chat...</span>
              </div>
            ) : messages.length === 0 && !historyError ? (
              <p className="kb-empty-text">
                No messages yet. Start the conversation!
              </p>
            ) : (
              <ul className="kb-chat-list">
                {messages.map((msg) => {
                  const isSelf = Boolean(userId && msg.user?.id === userId);
                  return (
                    <li
                      key={msg.messageId || msg.id}
                      className={[
                        'kb-chat-msg',
                        isSelf ? 'kb-chat-msg--self' : 'kb-chat-msg--other',
                      ].join(' ')}
                    >
                      <div className="kb-chat-msg__meta">
                        <strong className="kb-chat-msg__author">
                          {msg.user?.name || 'Fan'}
                          {isSelf ? ' (You)' : ''}
                        </strong>
                        <span className="kb-chat-msg__time">
                          {formatMessageTime(msg.createdAt)}
                        </span>
                      </div>
                      <p className="kb-chat-msg__text">{msg.text}</p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {sendError ? (
            <div
              className={
                sendError.type === 'unavailable'
                  ? 'kb-commentary-error kb-chat-error--unavailable'
                  : 'kb-commentary-error'
              }
              data-error-type={sendError.type}
              role="alert"
            >
              <span>
                {sendError.type === 'unavailable'
                  ? `${sendError.message} Your draft has been kept so you can retry.`
                  : sendError.message}
              </span>
            </div>
          ) : null}

          <form className="kb-chat-form" onSubmit={handleSubmit}>
            <div className="kb-chat-input-wrap">
              <label htmlFor="kb-chat-input" className="kb-sr-only">
                Chat message
              </label>
              <input
                id="kb-chat-input"
                type="text"
                className="kb-input"
                placeholder="Share your reaction to the over..."
                value={draft}
                maxLength={CHAT_MAX_LENGTH}
                disabled={sending}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (sendError) onClearSendError?.();
                }}
              />
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={sending || !draft.trim()}
              >
                {sending ? 'Sending...' : 'Send'}
              </Button>
            </div>
            <div className="kb-chat-form__footer">
              <span>{draft.length}/{CHAT_MAX_LENGTH}</span>
            </div>
          </form>
        </>
      )}
    </Card>
  );
}
