import { useEffect, useState } from 'react';
import { openMessage, openSettings, openUsage, openWork, selectDiscussion, selectGroup, useStore, attempt } from '../store.ts';
import { ProjectSwitcher } from './Projects.tsx';
import { api } from '../api.ts';
import type { SearchResult } from '../types.ts';
import { Button, Icon, IconButton, Status } from '../ui/index.ts';
import { relativeDay } from '../lib.ts';

export function Sidebar({ onNewProject, onNewGroup, onProviders, onNewDiscussion, onProjectSettings, onQuickSwitch }: {
  onNewProject: () => void; onNewGroup: (projectId: string) => void; onProviders: () => void; onNewDiscussion: () => void;
  onProjectSettings: () => void; onQuickSwitch: () => void;
}) {
  const projectId = useStore(s => s.activeProjectId);
  const groups = useStore(s => (s.activeProjectId ? s.groupsByProject[s.activeProjectId] : undefined));
  const selectedGroupId = useStore(s => s.selectedGroupId);
  const selectedDiscussionId = useStore(s => s.selectedDiscussionId);
  const groupView = useStore(s => s.groupView);
  const providers = useStore(s => s.providers);
  const open = useStore(s => s.sidebarOpen);
  const appView = useStore(s => s.appView);
  const workMode = useStore(s => s.projects.find(p => p.id === s.activeProjectId)?.workMode === true);
  // Open CTO questions, as listed by the server for the Review inbox (explicit count).
  const ctoQuestions = useStore(s => s.review?.questions?.length ?? 0);
  const [showEnded, setShowEnded] = useState(false);

  // A4 (explicit rule): the Settings entry flags accounts only while a provider used by the open group (or any provider,
  // with no group open) reports not ready.
  const used = groupView ? new Set(groupView.participants.filter(p => p.active).map(p => p.provider)) : null;
  const notReady = providers.filter(p => !p.ready && (used ? used.has(p.provider) : p.provider !== 'fake')).length;
  const discussions = groupView?.discussions ?? [];
  const visible = showEnded ? discussions : discussions.filter(d => d.status !== 'ended' || d.id === selectedDiscussionId);
  const endedCount = discussions.filter(d => d.status === 'ended').length;

  return (
    <nav className={`sidebar${open ? ' open' : ''}`} aria-label="Project">
      <div className="sidebar-head">
        <ProjectSwitcher onNewProject={onNewProject} onSettings={onProjectSettings} onQuickSwitch={onQuickSwitch} />
        {projectId && <IconButton label="New group chat" icon="plus" onClick={() => onNewGroup(projectId)} />}
      </div>
      {/* Keyed by project so a query or its results never carry over to another project. */}
      {projectId && <HistorySearch key={projectId} projectId={projectId} />}
      <div className="sidebar-scroll">
        {!projectId && <p className="sidebar-empty">No projects yet.</p>}
        {projectId && (
          <ul className="group-list" aria-label="Group chats">
            {groups && groups.length === 0 && (
              <li><Button size="sm" onClick={() => onNewGroup(projectId)}>Create a group chat</Button></li>
            )}
            {(groups ?? []).map(g => (
              <li key={g.id}>
                <button type="button" className={`group-item${g.id === selectedGroupId ? ' active' : ''}`}
                  aria-current={g.id === selectedGroupId ? 'true' : undefined}
                  onClick={() => void attempt(() => selectGroup(g.id))}>
                  <span className="group-hash">#</span>
                  <span className="group-name">{g.name}</span>
                </button>
                {g.id === selectedGroupId && groupView && (
                  <ul className="disc-list" aria-label="Discussions">
                    {visible.map(d => (
                      <li key={d.id}>
                        <button type="button" className={`disc-item${d.id === selectedDiscussionId ? ' active' : ''}`}
                          aria-current={d.id === selectedDiscussionId ? 'true' : undefined}
                          onClick={() => void attempt(() => selectDiscussion(d.id))}>
                          <span className={`disc-dot ${d.status}`} data-tip={d.status === 'ended' ? 'Ended' : d.status === 'wrapping' ? 'Wrapping up' : 'Open'} aria-hidden="true" />
                          <span className="disc-topic" title={d.topic || 'Untitled discussion'}>{d.topic || 'Untitled discussion'}</span>
                          <span className="disc-date">{relativeDay(d.createdAt)}</span>
                        </button>
                      </li>
                    ))}
                    {endedCount > 0 && (
                      <li className="disc-more">
                        <Button variant="more" size="sm" aria-expanded={showEnded} onClick={() => setShowEnded(v => !v)}>
                          {showEnded ? 'Hide ended' : `Show ended (${endedCount})`}
                        </Button>
                      </li>
                    )}
                    <li>
                      <button type="button" className="disc-item disc-new" onClick={onNewDiscussion}>
                        <span className="disc-new-plus" aria-hidden="true">+</span>
                        <span className="disc-topic">New discussion</span>
                      </button>
                    </li>
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="sidebar-foot">
        {/* Work belongs to the open project: its org chart, tickets and CTO. */}
        {projectId && (
          <button type="button" className={`provider-btn${appView === 'work' ? ' active' : ''}`} onClick={() => openWork()} aria-current={appView === 'work' ? 'page' : undefined}>
            <Icon name="org" size={14} />
            <span>Work</span>
            <span className={`work-flag${workMode ? ' is-on' : ''}`}>{workMode ? 'on' : 'off'}</span>
            {ctoQuestions > 0 && <Status kind="review" dot tip="Open questions from the CTO">{ctoQuestions}</Status>}
          </button>
        )}
        {/* Usage is app-wide, so it lives here rather than in a project's menus. */}
        <button type="button" className={`provider-btn${appView === 'usage' ? ' active' : ''}`} onClick={openUsage} aria-current={appView === 'usage' ? 'page' : undefined}>
          <Icon name="gauge" size={14} />
          <span>Usage</span>
        </button>
        {/* App-wide settings (⌘,); when a provider needs attention it says so here and opens Accounts. */}
        <button type="button" className={`provider-btn${appView === 'settings' ? ' active' : ''}`} aria-current={appView === 'settings' ? 'page' : undefined}
          onClick={() => (notReady > 0 ? onProviders() : openSettings())}>
          <Icon name="settings" size={14} />
          <span>Settings</span>
          {notReady > 0 && <Status kind="review" dot tip="Open Settings → Accounts">{notReady} account{notReady === 1 ? '' : 's'} need{notReady === 1 ? 's' : ''} attention</Status>}
        </button>
      </div>
    </nav>
  );
}

/** Full-text search over every discussion in the current project. */
function HistorySearch({ projectId }: { projectId: string }) {
  const projectName = useStore(s => s.projects.find(p => p.id === projectId)?.name);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const query = q.trim();
    if (!query || !projectId) { setResults(null); return; }
    let live = true;
    const t = setTimeout(async () => {
      setBusy(true);
      try { const r = await api.search(projectId, query); if (live) setResults(r.results); }
      catch { if (live) setResults([]); }
      finally { if (live) setBusy(false); }
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, projectId]);
  return (
    <div className="search">
      <div className="search-box">
        <Icon name="search" size={14} />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={`Search ${projectName ?? 'history'}…`} aria-label="Search discussion history"
          onKeyDown={e => { if (e.key === 'Escape') setQ(''); }} />
        {q && <IconButton label="Clear search" icon="close" size="sm" onClick={() => setQ('')} />}
      </div>
      {results && (
        <ul className="search-results" aria-label="Search results" aria-busy={busy}>
          {results.length === 0 && !busy && <li className="hint">No matches.</li>}
          {results.map(r => (
            <li key={r.message.id}>
              <button type="button" className="search-hit" onClick={() => { void openMessage(r.message.id, r.message.discussionId); }}>
                <span className="search-where"><span>#{r.groupName}</span><span>{r.discussionTopic || 'Untitled'}</span></span>
                <span className="search-snippet">{renderSnippet(r.snippet)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** FTS snippets mark hits with [ ]; render them as <mark> without interpreting any other markup. */
function renderSnippet(s: string) {
  const parts = s.split(/(\[[^\]]*\])/g);
  return parts.map((p, i) => p.startsWith('[') && p.endsWith(']') ? <mark key={i}>{p.slice(1, -1)}</mark> : <span key={i}>{p}</span>);
}
