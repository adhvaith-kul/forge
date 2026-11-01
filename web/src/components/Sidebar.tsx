// The sidebar is navigation only (docs/DESIGN.md → Sidebar), laid out like Conductor's: the project switcher; Inbox,
// Search (opens the command palette) and Library as icon rows; a "Stages" section with the four stages and one status
// each; the current stage's past chapters; and a foot with Usage (the live limit as its status) and Settings. Nothing
// else lives here: no roadmap outline, no other stages' chapter trees, no search results.
import { useState } from 'react';
import { STAGES, currentStage, inboxCount, openChapter, openInbox, openLibrary, openSettings, openStage, openUsage, readPref, useStore, writePref, type StageId } from '../store.ts';
import { ProjectSwitcher } from './Projects.tsx';
import type { RoomView } from '../types.ts';
import { Button, Icon, IconButton, RowButton, Status, Twisty, cx } from '../ui/index.ts';
import { digitKeys, keysOf } from '../shortcuts.ts';
import type { StageLine } from '../stageStatus.ts';
import { chapterTitle, dividerParts, pastChapters } from '../chapters.ts';
import { STAGE_NAME } from '../routes.ts';
import { UsageStatus } from './Usage.tsx';

export function Sidebar({ onNewProject, onProjectSettings, onPalette }: {
  onNewProject: () => void; onProjectSettings: () => void; onPalette: () => void;
}) {
  const projectId = useStore(s => s.activeProjectId);
  const rooms = useStore(s => s.rooms);
  const open = useStore(s => s.sidebarOpen);
  const appView = useStore(s => s.appView);
  const stage = useStore(s => currentStage(s));
  const stages = useStore(s => s.stages);
  const waiting = useStore(s => inboxCount(s));
  const room = stage && stage !== 'build' ? rooms?.find(r => r.stage === stage) : undefined;

  return (
    <nav className={`sidebar${open ? ' open' : ''}`} aria-label="Project">
      <div className="sidebar-head">
        <ProjectSwitcher onNewProject={onNewProject} onSettings={onProjectSettings} onPalette={onPalette} />
      </div>
      <div className="sidebar-scroll">
        {!projectId && <p className="sidebar-empty">No projects yet.</p>}
        {projectId && <>
          <div className="nav-top">
            <RowButton className="nav-row" current={appView === 'inbox'} aria-current={appView === 'inbox' ? 'page' : undefined} onClick={() => openInbox()}
              data-tip={`Everything that waits for you · ${keysOf('app.inbox')}`}>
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
              <li key={id} className={cx('stage', `stage-${id}`)}>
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
    </nav>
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
 * One stage: its number, name and one status (stageStatus.ts): amber "n to you" when anything in the stage waits for
 * the owner — that count opens the Inbox filtered to the stage — otherwise one neutral fact. The row opens the stage.
 */
function StageRow({ id, n, current, status }: { id: StageId; n: number; current: boolean; status?: StageLine }) {
  return (
    <div className="stage-line">
      <RowButton className={cx('stage-row', status && status.toYou > 0 && 'has-toyou')} current={current} aria-current={current ? 'page' : undefined} onClick={() => openStage(id)}
        data-tip={`${STAGE_HINT[id]} · ${digitKeys('app.stage', n)}${status ? `\n${status.detail}` : ''}`}>
        <span className="stage-num" aria-hidden="true">{n}</span>
        <span className="stage-name">{STAGE_NAME[id]}</span>
        {status && !status.toYou && <span className={cx('stage-status', `tone-${status.tone}`)}>{status.status}</span>}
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
