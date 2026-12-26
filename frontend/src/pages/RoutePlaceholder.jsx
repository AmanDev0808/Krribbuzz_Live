import { useParams } from 'react-router-dom';
import { Card } from '../components/ui/Card';
import { getApiBaseUrl } from '../services/api/client';
import '../components/layout/layout.css';

export function RoutePlaceholder({ eyebrow, title, description, accent = 'default' }) {
  const params = useParams();
  const matchId = params.matchId;

  return (
    <div className="kb-placeholder">
      <header>
        <p
          className={[
            'kb-placeholder__eyebrow',
            accent === 'ai' ? 'kb-placeholder__eyebrow--ai' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {eyebrow}
        </p>
        <h1 className="kb-placeholder__title">{title}</h1>
      </header>

      <p className="kb-placeholder__copy">{description}</p>

      <div className="kb-placeholder__meta">
        <Card padding="sm">
          <p className="kb-token-label">Design System</p>
          <p className="kb-token-value">Monsoon After Dark</p>
        </Card>

        <Card padding="sm" tone={accent === 'ai' ? 'ai' : 'default'}>
          <p className="kb-token-label">
            {matchId ? 'Route Parameter (matchId)' : 'Backend Base URL'}
          </p>
          <p className="kb-token-value">{matchId || getApiBaseUrl()}</p>
        </Card>
      </div>
    </div>
  );
}
