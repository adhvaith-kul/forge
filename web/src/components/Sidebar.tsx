import { useEffect, useState } from 'react';
import { STAGES, currentStage, openMessage, openSettings, openStage, openUsage, selectDiscussion, selectGroup, useStore, attempt, type StageId } from '../store.ts';
import { ProjectSwitcher } from './Projects.tsx';
import { api } from '../api.ts';
import type { Group, SearchResult } from '../types.ts';
import { Button, Icon, IconButton, LinkButton, RowButton, Status, cx } from '../ui/index.ts';
import { digitKeys } from '../shortcuts.ts';
import { groupsInStage } from '../routes.ts';
import type { StageLine } from '../stageStatus.ts';
import { relativeDay } from '../lib.ts';
import { RoadmapOutline } from './RoadmapOutline.tsx';

export function Sidebar({ onNewProject, onNewGroup, onNewDesign, onProviders, onNewDiscussion, onProjectSettings, onQuickSwitch }: {
  onNewProject: () => void; onNewGroup: (projectId: string) => void; onNewDesign: () => void; onProviders: () => void; onNewDiscussion: () => void;
  onProjectSettings: () => void; onQuickSwitch: () => void;
}) {
  const projectId = useStore(s => s.activeProjectId);
  const groups = useStore(s => (s.activeProjectId ? s.groupsByProject[s.activeProjectId] : undefined));
  const groupView = useStore(s => s.groupView);
  const providers = useStore(s => s.providers);
  const open = useStore(s => s.sidebarOpen);
  const appView = useStore(s => s.appView);
  const stage = useStore(s => currentStage(s));
  const stages = useStore(s => s.stages);
  const selectedGroupId = useStore(s => s.selectedGroupId);

  // A4 (explicit rule): the Settings entry flags accounts only while a provider used by the open group (or any provider,
  // with no group open) reports not ready.
  const used = groupView ? new Set(groupView.participants.filter(p => p.active).map(p => p.provider)) : null;
  // OpenRouter is optional: with no group open it never needs attention (only when a participant uses it).
  const notReady = providers.filter(p => !p.ready && (used ? used.has(p.provider) : p.provider !== 'fake' && p.provider !== 'openrouter')).length;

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
          <ol className="stage-list" aria-label="Stages">
            {STAGES.map((id, i) => {
              const tree = id === 'define' || id === 'design' ? groupsInStage(groups ?? [], id) : [];
              // Selection (explicit): only the deepest selected row is highlighted; the rows above it carry a marker.
              const holdsGroup = stage === id && tree.some(g => g.id === selectedGroupId);
              return (
                <li key={id} className={cx('stage', `stage-${id}`)}>
                  <StageRow id={id} n={i + 1} current={stage === id && !holdsGroup} trail={holdsGroup} status={stages?.find(x => x.id === id)} />
                  {id === 'plan' && <RoadmapOutline projectId={projectId} />}
                  {(id === 'define' || id === 'design') && (
                    <GroupTree stage={id} groups={tree} active={stage === id}
                      onNewGroup={id === 'define' ? () => onNewGroup(projectId) : onNewDesign} onNewDiscussion={onNewDiscussion} />
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
      <div className="sidebar-foot">
        {/* Usage is app-wide, so it lives here rather than in a project's menus. */}
        <RowButton className="provider-btn" selected={appView === 'usage'} onClick={openUsage} aria-current={appView === 'usage' ? 'page' : undefined}>
          <Icon name="gauge" size={14} />
          <span>Usage</span>
        </RowButton>
        {/* App-wide settings (⌘,); when a provider needs attention it says so here and opens Accounts. */}
        <RowButton className="provider-btn" selected={appView === 'settings'} aria-current={appView === 'settings' ? 'page' : undefined}
          onClick={() => (notReady > 0 ? onProviders() : openSettings())}>
          <Icon name="settings" size={14} />
          <span>Settings</span>
          {notReady > 0 && <Status kind="review" dot tip={`${notReady} account${notReady === 1 ? '' : 's'} need${notReady === 1 ? 's' : ''} attention · Settings → Accounts`}>{notReady}</Status>}
        </RowButton>
      </div>
    </nav>
  );
}

/**
 * One stage's group chats (Define: requirements and specs; Design: the designer's discussions), the open one expanded with
 * its discussions. The same component for both stages.
 */
function GroupTree({ stage, groups, active, onNewGroup, onNewDiscussion }: {
  stage: 'define' | 'design'; groups: Group[]; active: boolean; onNewGroup: () => void; onNewDiscussion: () => void;
}) {
  const selectedGroupId = useStore(s => s.selectedGroupId);
  const selectedDiscussionId = useStore(s => s.selectedDiscussionId);
  const groupView = useStore(s => s.groupView);
  const [showEnded, setShowEnded] = useState(false);
  const discussions = groupView?.discussions ?? [];
  const visible = showEnded ? discussions : discussions.filter(d => d.status !== 'ended' || d.id === selectedDiscussionId);
  const endedCount = discussions.filter(d => d.status === 'ended').length;
  // Rows are selected only in the stage being shown; the deepest one is highlighted, the group above it is marked.
  const discSelected = active && visible.some(d => d.id === selectedDiscussionId);
  return (
    <ul className="group-list" aria-label={stage === 'define' ? 'Group chats' : 'Design discussions'}>
      {groups.map(g => (
        <li key={g.id}>
          <RowButton className={cx('group-item', active && g.id === selectedGroupId && discSelected && 'is-trail')} current={active && g.id === selectedGroupId && !discSelected}
            onClick={() => void attempt(() => selectGroup(g.id))}>
            <span className="group-hash">#</span>
            <span className="group-name">{g.name}</span>
          </RowButton>
          {g.id === selectedGroupId && groupView && (
            <ul className="disc-list" aria-label="Discussions">
              {visible.map(d => (
                <li key={d.id}>
                  <RowButton className="disc-item" current={active && d.id === selectedDiscussionId}
                    onClick={() => void attempt(() => selectDiscussion(d.id))}>
                    <span className={`disc-dot ${d.status}`} data-tip={d.status === 'ended' ? 'Ended' : d.status === 'wrapping' ? 'Wrapping up' : 'Open'} aria-hidden="true" />
                    <span className="disc-topic" title={d.topic || 'Untitled discussion'}>{d.topic || 'Untitled discussion'}</span>
                    <span className="disc-date">{relativeDay(d.createdAt)}</span>
                  </RowButton>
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
                <RowButton className="disc-item disc-new" onClick={onNewDiscussion}>
                  <span className="disc-new-plus" aria-hidden="true">+</span>
                  <span className="disc-topic">New discussion</span>
                </RowButton>
              </li>
            </ul>
          )}
        </li>
      ))}
      {/* Every stage tree ends with the same "+ New …" row at group level. */}
      <li>
        <RowButton className="disc-item disc-new group-new" onClick={onNewGroup}>
          <span className="disc-new-plus" aria-hidden="true">+</span>
          <span className="disc-topic">{stage === 'define' ? 'New group chat' : 'New design discussion'}</span>
        </RowButton>
      </li>
    </ul>
  );
}

const STAGE_NAME: Record<StageId, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build' };
const STAGE_HINT: Record<StageId, string> = {
  define: 'Requirements and specs: your discussions with the product manager and tech lead',
  design: 'The UI/UX designer: flows, screens and mockups',
  plan: 'The roadmap: phases, features and steps',
  build: 'The CTO and its team: tickets, workers, reviews and merges',
};

/** One stage of the assembly line: its number, name and one-line status (explicit, server-formatted). */
function StageRow({ id, n, current, trail, status }: { id: StageId; n: number; current: boolean; trail: boolean; status?: StageLine }) {
  return (
    <RowButton className={cx('stage-row', trail && 'is-trail')} current={current} aria-current={current ? 'page' : undefined} onClick={() => openStage(id)}
      data-tip={`${STAGE_HINT[id]} · ${digitKeys('app.stage', n)}`}>
      <span className="stage-num" aria-hidden="true">{n}</span>
      <span className="stage-name">{STAGE_NAME[id]}</span>
      {status && (status.planFilter
        // The status names roadmap items: it opens Plan with that stage filter (an explicit link, not the row's action).
        ? <LinkButton wrap size="sm" className={cx('stage-status', `tone-${status.tone}`)} data-tip={`${status.detail} · open Plan filtered to ${STAGE_NAME[status.planFilter]}`}
            onClick={e => { e.stopPropagation(); openStage('plan', { planFilter: status.planFilter }); }}>{status.status}</LinkButton>
        : <span className={cx('stage-status', `tone-${status.tone}`)} data-tip={status.detail}>{status.status}</span>)}
    </RowButton>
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
              <RowButton className="search-hit" onClick={() => { void openMessage(r.message.id, r.message.discussionId); }}>
                <span className="search-where"><span>#{r.groupName}</span><span>{r.discussionTopic || 'Untitled'}</span></span>
                <span className="search-snippet">{renderSnippet(r.snippet)}</span>
              </RowButton>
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
