const MATCH_TABS = [
  { id: 'overview', label: 'Overview', enabled: true },
  { id: 'commentary', label: 'Commentary', enabled: true },
  { id: 'predictions', label: 'Predictions', enabled: true },
  { id: 'leaderboard', label: 'Leaderboard', enabled: true },
  { id: 'chat', label: 'Chat', enabled: true },
  { id: 'ask', label: 'Ask Match', enabled: true, ai: true },
];

export function MatchNavigation({ activeTab = 'overview', onSelectTab }) {
  return (
    <nav className="kb-match-tabs" aria-label="Match sections">
      {MATCH_TABS.map((tab) => {
        const isActive = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            type="button"
            disabled={!tab.enabled}
            aria-pressed={isActive}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => {
              if (tab.enabled && typeof onSelectTab === 'function') {
                onSelectTab(tab.id);
              }
            }}
            title={tab.enabled ? tab.label : `${tab.label} will be available in an upcoming phase`}
            className={[
              'kb-match-tab',
              isActive ? 'kb-match-tab--active' : '',
              tab.ai ? 'kb-match-tab--ai' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <span>{tab.label}</span>
            {!tab.enabled ? <span className="kb-match-tab__soon">Soon</span> : null}
          </button>
        );
      })}
    </nav>
  );
}
