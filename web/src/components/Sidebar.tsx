import { useEffect, useState } from 'react';
import { getState, loadGroups, openMessage, selectDiscussion, selectGroup, setState, useStore, attempt } from '../store.ts';
import { api } from '../api.ts';
import type { SearchResult } from '../types.ts';
import { Icon } from './ui.tsx';
import { relativeDay } from '../lib.ts';

export function Sidebar({ onNewProject, onNewGroup, onProviders, onNewDiscussion }: {
  onNewProject: () => void; onNewGroup: (projectId: string) => void; onProviders: () => void; onNewDiscussion: () => void;
}) {
  const projects = useStore(s => s.projects);
  const groupsByProject = useStore(s => s.groupsByProject);
  const expanded = useStore(s => s.expanded);
  const selectedGroupId = useStore(s => s.selectedGroupId);
  const selectedDiscussionId = useStore(s => s.selectedDiscussionId);
  const groupView = useStore(s => s.groupView);
  const providers = useStore(s => s.providers);
  const open = useStore(s => s.sidebarOpen);
  const [showEnded, setShowEnded] = useState(false);

  const toggle = (id: string) => {
    const next = !getState().expanded[id];
    setState(s => ({ expanded: { ...s.expanded, [id]: next } }));
    if (next && !getState().groupsByProject[id]) void attempt(() => loadGroups(id));
  };
  // A4 (explicit rule): the footer shows only while a provider used by the open group (or any provider, with no group
  // open) reports not ready. Providers stays reachable from the ⋯ menu.
  const used = groupView ? new Set(groupView.participants.filter(p => p.active).map(p => p.provider)) : null;
  const notReady = providers.filter(p => !p.ready && (used ? used.has(p.provider) : p.provider !== 'fake')).length;
  const discussions = groupView?.discussions ?? [];
  const visible = showEnded ? discussions : discussions.filter(d => d.status !== 'ended' || d.id === selectedDiscussionId);
  const endedCount = discussions.filter(d => d.status === 'ended').length;

  return (
    <nav className={`sidebar${open ? ' open' : ''}`} aria-label="Projects and groups">
      <div className="sidebar-head">
        <span className="brand"><span className="brand-mark" aria-hidden="true" />Founders Office</span>
        <button type="button" className="icon-btn" onClick={onNewProject} title="New project" aria-label="New project"><Icon name="plus" /></button>
      </div>
      <HistorySearch />
      <div className="sidebar-scroll">
        {projects.length === 0 && <p className="sidebar-empty">No projects yet.</p>}
        {projects.map(p => (
          <section key={p.id} className="proj">
            <div className="proj-row">
              <button type="button" className={`proj-toggle${expanded[p.id] ? ' expanded' : ''}`} onClick={() => toggle(p.id)}
                aria-expanded={!!expanded[p.id]}>
                <Icon name="chevron" size={14} />
                <span className="proj-name">{p.name}</span>
              </button>
              <button type="button" className="icon-btn subtle" onClick={() => onNewGroup(p.id)} title="New group chat" aria-label={`New group in ${p.name}`}>
                <Icon name="plus" size={14} />
              </button>
            </div>
            {expanded[p.id] && (
              <ul className="group-list">
                {(groupsByProject[p.id] ?? []).length === 0 && (
                  <li><button type="button" className="link-btn small" onClick={() => onNewGroup(p.id)}>Create a group chat</button></li>
                )}
                {(groupsByProject[p.id] ?? []).map(g => (
                  <li key={g.id}>
                    <button type="button" className={`group-item${g.id === selectedGroupId ? ' active' : ''}`}
                      onClick={() => void attempt(() => selectGroup(g.id))}>
                      <span className="group-hash">#</span>
                      <span className="group-name">{g.name}</span>
                    </button>
                    {g.id === selectedGroupId && groupView && (
                      <ul className="disc-list" aria-label="Discussions">
                        {visible.map(d => (
                          <li key={d.id}>
                            <button type="button" className={`disc-item${d.id === selectedDiscussionId ? ' active' : ''}`}
                              onClick={() => void attempt(() => selectDiscussion(d.id))}>
                              <span className={`disc-dot ${d.status}`} aria-hidden="true" />
                              <span className="disc-topic">{d.topic || 'Untitled discussion'}</span>
                              <span className="disc-date">{relativeDay(d.createdAt)}</span>
                            </button>
                          </li>
                        ))}
                        <li className="disc-actions">
                          <button type="button" className="link-btn small" onClick={onNewDiscussion}>+ New discussion</button>
                          {endedCount > 0 && (
                            <button type="button" className="link-btn small muted" onClick={() => setShowEnded(v => !v)}>
                              {showEnded ? 'Hide ended' : `Show ended (${endedCount})`}
                            </button>
                          )}
                        </li>
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
      {notReady > 0 && (
        <div className="sidebar-foot">
          <button type="button" className="provider-btn" onClick={onProviders}>
            <Icon name="plug" size={14} />
            <span>Providers</span>
            <span className="badge warn">{notReady} need{notReady === 1 ? 's' : ''} attention</span>
          </button>
        </div>
      )}
    </nav>
  );
}

/** Full-text search over every discussion in the current project. */
function HistorySearch() {
  const projectId = useStore(s => s.paneProjectId ?? s.projects[0]?.id ?? null);
  const projectName = useStore(s => s.projects.find(p => p.id === (s.paneProjectId ?? s.projects[0]?.id))?.name);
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
  if (!projectId) return null;
  return (
    <div className="search">
      <div className="search-box">
        <Icon name="search" size={14} />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={`Search ${projectName ?? 'history'}…`} aria-label="Search discussion history"
          onKeyDown={e => { if (e.key === 'Escape') setQ(''); }} />
        {q && <button type="button" className="icon-btn subtle" onClick={() => setQ('')} aria-label="Clear search"><Icon name="close" size={12} /></button>}
      </div>
      {results && (
        <ul className="search-results" aria-label="Search results" aria-busy={busy}>
          {results.length === 0 && !busy && <li className="muted small">No matches.</li>}
          {results.map(r => (
            <li key={r.message.id}>
              <button type="button" className="search-hit" onClick={() => { void openMessage(r.message.id, r.message.discussionId); }}>
                <span className="search-where">#{r.groupName} · {r.discussionTopic || 'Untitled'} · #{r.message.seq}</span>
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
