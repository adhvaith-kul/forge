import { useEffect, useState } from 'react';
import { STAGES, currentStage, openChapter, openMessage, openSettings, openStage, openUsage, readPref, useStore, writePref, type StageId } from '../store.ts';
import { ProjectSwitcher } from './Projects.tsx';
import { api } from '../api.ts';
import type { RoomView, SearchResult } from '../types.ts';
import { Button, Icon, IconButton, LinkButton, RowButton, Status, Twisty, cx } from '../ui/index.ts';
import { digitKeys } from '../shortcuts.ts';
import type { StageLine } from '../stageStatus.ts';
import { chapterListOpen, chapterTitle, dividerParts, pastChapters, pendingChapter } from '../chapters.ts';
import { RoadmapOutline } from './RoadmapOutline.tsx';

export function Sidebar({ onNewProject, onProviders, onProjectSettings, onQuickSwitch }: {
  onNewProject: () => void; onProviders: () => void; onProjectSettings: () => void; onQuickSwitch: () => void;
}) {
  const projectId = useStore(s => s.activeProjectId);
  const rooms = useStore(s => s.rooms);
  const groupView = useStore(s => s.groupView);
  const providers = useStore(s => s.providers);
  const open = useStore(s => s.sidebarOpen);
  const appView = useStore(s => s.appView);
  const stage = useStore(s => currentStage(s));
  const stages = useStore(s => s.stages);

  // A4 (explicit rule): the Settings entry flags accounts only while a provider used by the open group (or any provider,
  // with no group open) reports not ready.
  const used = groupView ? new Set(groupView.participants.filter(p => p.active).map(p => p.provider)) : null;
  // OpenRouter and Gemini are optional: with no group open they never need attention (only when a participant uses them).
  const notReady = providers.filter(p => !p.ready && (used ? used.has(p.provider) : p.provider !== 'fake' && p.provider !== 'openrouter' && p.provider !== 'gemini')).length;

  return (
    <nav className={`sidebar${open ? ' open' : ''}`} aria-label="Project">
      <div className="sidebar-head">
        <ProjectSwitcher onNewProject={onNewProject} onSettings={onProjectSettings} onQuickSwitch={onQuickSwitch} />
      </div>
      {/* Keyed by project so a query or its results never carry over to another project. */}
      {projectId && <HistorySearch key={projectId} projectId={projectId} />}
      <div className="sidebar-scroll">
        {!projectId && <p className="sidebar-empty">No projects yet.</p>}
        {projectId && (
          <ol className="stage-list" aria-label="Stages">
            {STAGES.map((id, i) => {
              // Define, Design and Plan each have a room; its past chapters hang under the stage (Build is the CTO).
              const room = id === 'build' ? undefined : rooms?.find(r => r.stage === id);
              return (
                <li key={id} className={cx('stage', `stage-${id}`)}>
                  <StageRow id={id} n={i + 1} current={stage === id} room={room?.name} status={stages?.find(x => x.id === id)} />
                  {room && <ChapterList room={room} current={stage === id} projectId={projectId} />}
                  {id === 'plan' && <RoadmapOutline projectId={projectId} />}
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

/** How many past chapters a stage lists before "Show all". */
const CHAPTERS_SHOWN = 8;

/**
 * A room's past chapters under its stage, newest first (docs/DESIGN.md → Rooms and chapters). The list folds behind a
 * twisty row that says how many there are: open for the stage being shown, closed for the others, unless the owner
 * toggled it (remembered per project) — and always open while a chapter waits for the owner (chapters.ts chapterListOpen).
 * A row scrolls the room to that chapter; a chapter waiting for the owner to confirm its title says so (amber: it needs you).
 */
function ChapterList({ room, current, projectId }: { room: RoomView; current: boolean; projectId: string }) {
  const past = pastChapters(room.chapters).slice().reverse();
  // The owner's toggles, per project and stage (absent = the default: open only for the stage being shown).
  const key = `chapters.open.${projectId}`;
  const [toggles, setToggles] = useState<Record<string, boolean>>(() => readPref<Record<string, boolean>>(key, {}));
  const [all, setAll] = useState(false);
  if (!past.length) return null;
  const pending = !!pendingChapter(room.chapters);
  const open = chapterListOpen({ current, pending, toggled: toggles[room.stage] });
  const shown = all ? past : past.slice(0, CHAPTERS_SHOWN);
  const toggle = () => { const next = { ...toggles, [room.stage]: !open }; setToggles(next); writePref(key, next); };
  return (
    <div className="chapter-tree">
      <RowButton className="chapter-fold" aria-expanded={open} onClick={toggle} disabled={pending}
        data-tip={pending ? 'Stays open while a chapter waits for you to confirm its title' : undefined}
        aria-label={`${open ? 'Hide' : 'Show'} the ${room.name} room's past chapters`}>
        <Twisty open={open} />
        <span className="disc-topic">{past.length} past chapter{past.length === 1 ? '' : 's'}</span>
      </RowButton>
      {open && (
        <ul className="disc-list" aria-label={`${room.name} chapters`}>
          {shown.map(c => {
            const pending = c.state === 'closing' || c.state === 'proposed';
            return (
              <li key={c.id}>
                <RowButton className="disc-item chapter-item" onClick={() => void openChapter(room.group.id, c.id)}
                  data-tip={pending ? 'Closed · waiting for you to confirm its title' : `${dividerParts(c).join(' · ')}${c.summary ? `\n${c.summary}` : ''}`}>
                  <span className="disc-topic">{chapterTitle(c)}</span>
                  {pending && <Status kind="review" dot>confirm</Status>}
                </RowButton>
              </li>
            );
          })}
          {past.length > CHAPTERS_SHOWN && (
            <li className="disc-more">
              <Button variant="more" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
                {all ? 'Show fewer' : `Show all (${past.length})`}
              </Button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

const STAGE_NAME: Record<StageId, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build' };
const STAGE_HINT: Record<StageId, string> = {
  define: 'The Product room: requirements and the spec, with the product manager and tech lead',
  design: 'The Design room: flows, screens and mockups, with the designer and product manager',
  plan: 'The Engineering room: the technical design and the roadmap, with the tech lead and product manager',
  build: 'The CTO and its team: tickets, workers, reviews and merges',
};

/** One stage of the assembly line: its number, name and one-line status (explicit, server-formatted). */
function StageRow({ id, n, current, room, status }: { id: StageId; n: number; current: boolean; room?: string; status?: StageLine }) {
  return (
    <RowButton className="stage-row" current={current} aria-current={current ? 'page' : undefined} onClick={() => openStage(id)}
      aria-label={room ? `${n} ${STAGE_NAME[id]}: the ${room} room` : undefined}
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
                <span className="search-where"><span>{r.groupName}</span><span>{r.discussionTopic || 'Current chapter'}</span></span>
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
