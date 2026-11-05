// The sidebar is navigation only (docs/DESIGN.md → Sidebar), with Claude Code's dimensions (288px, drag 240–400,
// collapsible; 32px rows, radius 8, 8px inset, 14px text, 16px icons) and Conductor's section order: a quiet 45px app row
// (◆ Assembly Line, ⌘K search, collapse) whose hairline lines up with the top bar's; Inbox, Search (the command palette)
// and Library as icon rows; a "Stages" section with the four stages and one fact each; the current stage's past
// chapters; and a foot with Usage (the live limit as its status) and Settings. The project switcher is the top bar's
// first breadcrumb segment (PageHeader). Nothing else lives here.
import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  STAGES, attempt, currentStage, dismissSetup, inboxCount, openBuild, openChapter, openInbox, openLibrary, openRoadmapView, openSettings, openStage, openUsage, readPref,
  setSidebar, setState, toggleSidebar,
  useStore, writePref, type StageId,
} from '../store.ts';
import type { RoomView } from '../types.ts';
import { Button, FileIcon, Icon, IconButton, RowButton, Status, Twisty, WidthHandle, cx } from '../ui/index.ts';
import { digitKeys, keysOf } from '../shortcuts.ts';
import type { StageLine } from '../stageStatus.ts';
import { chapterTitle, dividerParts, pastChapters } from '../chapters.ts';
import { STAGE_NAME } from '../routes.ts';
import { SIDEBAR } from '../layout.ts';
import { FOCUSABLE, isTopLayer, pushLayer } from '../ui/overlay/layers.ts';
import { UsageStatus } from './Usage.tsx';

export function Sidebar({ onPalette }: { onPalette: () => void }) {
  const projectId = useStore(s => s.activeProjectId);
  const rooms = useStore(s => s.rooms);
  const open = useStore(s => s.sidebarOpen);
  const appView = useStore(s => s.appView);
  const stage = useStore(s => currentStage(s));
  const stages = useStore(s => s.stages);
  const waiting = useStore(s => inboxCount(s));
  const room = stage && stage !== 'build' ? rooms?.find(r => r.stage === stage) : undefined;
  const nav = useRef<HTMLElement>(null);
  useOverlayFocus(open, nav);

  return (
    <nav ref={nav} className={`sidebar${open ? ' open' : ''}`} aria-label="Project">
      <div className="sidebar-head">
        <span className="app-name"><span className="brand-mark" aria-hidden="true" /><span className="app-name-text">Assembly Line</span></span>
        <IconButton icon="search" className="sidebar-head-btn" label={`Search and commands (${keysOf('app.palette')})`} onClick={onPalette} />
        <IconButton icon="sidebar" className="sidebar-head-btn" label={`Collapse the sidebar (${keysOf('app.sidebar')})`} onClick={toggleSidebar} />
      </div>
      <div className="sidebar-scroll">
        {!projectId && <p className="sidebar-empty">No projects yet.</p>}
        {projectId && <>
          <SetupCard />
          <div className="nav-top">
            <RowButton className="nav-row" current={appView === 'inbox'} aria-current={appView === 'inbox' ? 'page' : undefined} onClick={() => openInbox()}
              data-tip={`Everything that waits for you${waiting ? ` · ${waiting} to you` : ''} · ${keysOf('app.inbox')}`}>
              <Icon name="inbox" size={16} />
              <span className="nav-label">Inbox</span>
              {waiting > 0 && <span className="nav-count" aria-label={`${waiting} to you`}>{waiting}</span>}
            </RowButton>
            <RowButton className="nav-row nav-search" onClick={onPalette} aria-label={`Search and commands (${keysOf('app.palette')})`}>
              <Icon name="search" size={16} />
              <span className="nav-label">Search</span>
              <kbd className="kbd-quiet">{keysOf('app.palette')}</kbd>
            </RowButton>
            <RowButton className="nav-row" current={appView === 'library'} aria-current={appView === 'library' ? 'page' : undefined} onClick={() => openLibrary()}
              data-tip="Knowledge, every document with its versions, and sources">
              <Icon name="library" size={16} />
              <span className="nav-label">Library</span>
            </RowButton>
          </div>
          <h2 className="nav-section" id="nav-stages">Stages</h2>
          <ol className="stage-list" aria-labelledby="nav-stages">
            {STAGES.map((id, i) => (
              <li key={id}>
                <StageRow id={id} n={i + 1} current={stage === id} status={stages?.find(x => x.id === id)} />
              </li>
            ))}
          </ol>
          {room && <ChapterList key={room.group.id} room={room} projectId={projectId} />}
        </>}
      </div>
      <div className="sidebar-foot sidebar-foot-row">
        {/* Usage is app-wide; its status is the highest live plan limit. */}
        <RowButton className="nav-row" current={appView === 'usage'} onClick={openUsage} aria-current={appView === 'usage' ? 'page' : undefined}>
          <Icon name="gauge" size={16} />
          <span className="nav-label">Usage</span>
          <UsageStatus />
        </RowButton>
        <IconButton icon="settings" label={`Settings (${keysOf('app.settings')})`} pressed={appView === 'settings'} onClick={() => openSettings()} />
      </div>
      <SidebarHandle />
    </nav>
  );
}

/**
 * The overlay sidebar (narrow windows) is modal while open, like a dialog: focus moves to its first nav row, Tab stays
 * inside it, and Escape closes it (only when no menu of its own is on top) and returns focus to the header's Show
 * sidebar button.
 */
function useOverlayFocus(open: boolean, nav: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const box = nav.current;
    if (!open || !box) return;
    const layer = Symbol('sidebar');
    const leave = pushLayer(layer);
    box.querySelector<HTMLElement>('.nav-row')?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(layer)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setState({ sidebarOpen: false });
        document.querySelector<HTMLElement>('.page-head-sidebar')?.focus({ preventScroll: true });
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      const inside = box.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { leave(); document.removeEventListener('keydown', onKey); };
  }, [open, nav]);
}

/** The setup checklist's steps, in order: each one's done state is an explicit server field (SetupState), each row opens its page. */
const SETUP_STEPS: { key: 'spec' | 'design' | 'ready' | 'work'; label: string; open: () => void }[] = [
  { key: 'spec', label: 'Approve the spec', open: () => openStage('define') },
  { key: 'design', label: 'Approve the design', open: () => openStage('design') },
  { key: 'ready', label: 'Mark steps Ready', open: () => openRoadmapView() },
  { key: 'work', label: 'Turn on Work mode', open: () => openBuild('tickets') },
];

/**
 * The setup checklist (docs/DESIGN.md → Sidebar → Setup): a one-time section at the top of the sidebar, four rows on the
 * sidebar's own grid (32px rows, 8px from its edges, a 16px mark 12px into the row) — a check when the step is done (from
 * GET /projects/:id/stages `setup`), a ring when not. × dismisses it for this project (server-side); once all four are done
 * the server records that and it never returns. The rail (900–1179px) leaves it out.
 */
function SetupCard() {
  const setup = useStore(s => s.stageSummary?.setup);
  if (!setup || setup.dismissed) return null;
  const done = SETUP_STEPS.filter(s => setup[s.key]).length;
  return (
    <section className="setup" aria-labelledby="nav-setup">
      <div className="setup-head">
        <h2 className="nav-section" id="nav-setup">Set up this project<span className="setup-progress">{done} of 4</span></h2>
        <IconButton icon="close" size="sm" label="Dismiss the setup checklist" onClick={() => void attempt(dismissSetup)} />
      </div>
      <ol className="setup-list">
        {SETUP_STEPS.map(s => (
          <li key={s.key}>
            <RowButton className={cx('nav-row', 'setup-row', setup[s.key] && 'is-done')} onClick={s.open} aria-label={`${s.label}${setup[s.key] ? ', done' : ''}`}>
              <span className="setup-mark" aria-hidden="true">{setup[s.key] && <Icon name="check" size={12} />}</span>
              <span className="nav-label">{s.label}</span>
            </RowButton>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The sidebar's right edge (full mode only): drag to resize within 240–400px (WidthHandle: keyboard and double-click
 * too). While dragging, the width is set on the app's grid directly, so the page is not re-rendered per pointer move;
 * the store keeps (and remembers) the final width.
 */
function SidebarHandle() {
  const w = useStore(s => s.sidebar.w);
  const app = () => document.querySelector<HTMLElement>('.app');
  return (
    <WidthHandle className="sidebar-handle" label="Resize the sidebar" value={w} min={SIDEBAR.min} max={SIDEBAR.max} initial={SIDEBAR.initial}
      onDrag={next => app()?.style.setProperty('--sidebar-w', `${next}px`)}
      onDragState={on => app()?.classList.toggle('is-resizing', on)}
      onChange={next => setSidebar({ w: next })} />
  );
}

/** How many past chapters the list shows before "Show all". */
const CHAPTERS_SHOWN = 8;

/**
 * The current stage's past chapters, newest first (docs/DESIGN.md → Rooms and chapters), folded behind a row that says
 * how many there are (open by default; the owner's toggle is remembered per project and stage). A row scrolls the room
 * to that chapter; a chapter waiting for the owner to confirm its title says so.
 */
function ChapterList({ room, projectId }: { room: RoomView; projectId: string }) {
  const past = pastChapters(room.chapters).slice().reverse();
  const key = `chapters.open.${projectId}`;
  const [toggles, setToggles] = useState<Record<string, boolean>>(() => readPref<Record<string, boolean>>(key, {}));
  const [all, setAll] = useState(false);
  if (!past.length) return null;
  const open = toggles[room.stage] ?? true;
  const shown = all ? past : past.slice(0, CHAPTERS_SHOWN);
  const toggle = () => { const next = { ...toggles, [room.stage]: !open }; setToggles(next); writePref(key, next); };
  return (
    <section className="chapter-tree" aria-label={`${STAGE_NAME[room.stage]} chapters`}>
      <RowButton className="chapter-fold" aria-expanded={open} onClick={toggle}>
        <span className="disc-topic">Past chapters</span>
        <span className="nav-status">{past.length}</span>
        <Twisty open={open} />
      </RowButton>
      {open && (
        <ul className="disc-list">
          {shown.map(c => {
            const pending = c.state === 'closing' || c.state === 'proposed';
            return (
              <li key={c.id}>
                <RowButton className="disc-item chapter-item" onClick={() => void openChapter(room.group.id, c.id)}
                  data-tip={pending ? 'Closed · waiting for you to confirm its title' : `${dividerParts(c).join(' · ')}${c.summary ? `\n${c.summary}` : ''}`}>
                  <FileIcon kind="chapter" />
                  <span className="disc-topic">{chapterTitle(c)}</span>
                  {pending && <Status kind="review" dot>to confirm</Status>}
                </RowButton>
              </li>
            );
          })}
          {past.length > CHAPTERS_SHOWN && (
            <li className="disc-more">
              <Button variant="more" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
                {all ? 'Show fewer' : `Show all ${past.length}`}
              </Button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

const STAGE_HINT: Record<StageId, string> = {
  define: 'Product: requirements and the spec, with the PM and Tech Lead',
  design: 'Design: flows, screens and mockups, with the Designer and PM',
  plan: 'Plan: the roadmap and the technical design, with the Tech Lead and PM',
  build: 'Build: the CTO and its agents — tickets, workers, reviews and merges',
};

/**
 * One stage: its number, name and one status (stageStatus.ts), in one of two forms (G13): an amber count when anything in
 * the stage waits for the owner — the Inbox's count; it opens the Inbox filtered to the stage — otherwise one neutral
 * fact in ink-3 (never coloured: in the sidebar, colour means "waits for you"). The row opens the stage.
 */
function StageRow({ id, n, current, status }: { id: StageId; n: number; current: boolean; status?: StageLine }) {
  return (
    <div className="stage-line">
      <RowButton className={cx('stage-row', status && status.toYou > 0 && 'has-toyou')} current={current} aria-current={current ? 'page' : undefined} onClick={() => openStage(id)}
        data-tip={`${STAGE_HINT[id]} · ${digitKeys('app.stage', n)}${status ? `\n${status.detail}` : ''}`}>
        <span className="stage-num" aria-hidden="true">{n}</span>
        <span className="stage-name">{STAGE_NAME[id]}</span>
        {status && !status.toYou && <span className="stage-status">{status.status}</span>}
      </RowButton>
      {status && status.toYou > 0 && (
        <RowButton className="stage-toyou" onClick={() => openInbox(id)} aria-label={`${status.status} in ${STAGE_NAME[id]}: open the Inbox for this stage`}
          data-tip={`${status.detail}\nOpen the Inbox filtered to ${STAGE_NAME[id]}`}>
          <span className="stage-toyou-n">{status.toYou}</span>
        </RowButton>
      )}
    </div>
  );
}
