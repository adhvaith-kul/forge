// The command palette (⌘K): go to a stage, chapter, document, screen, roadmap item, ticket, setting or project, and run
// commands. Matching is a case-insensitive substring of each entry's explicit name — no fuzzy matching or ranking: the
// sections keep a fixed order and entries keep their own order. Typing three or more characters also lists messages that
// contain the words (the server's full-text search over chat messages).
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import {
  BUILD_TABS, STAGES, attempt, closeChapter, getState, newTopic, openBuild, openChapter, openDocument, openInbox, openLibrary, openDesignApproval, openMessage, openMockup,
  openRoadmapItem, openRoadmapView, openRoomView, openSettings, openStage, openTicket, openUsage, openWrapUp, orderProjects, setWorkMode, switchProject,
  useStore, type BuildTab,
} from '../store.ts';
import type { DocumentSummary, MockupScreen, RoadmapNode, SearchResult, Ticket } from '../types.ts';
import { Dialog, FileIcon, Icon, ListboxView, ProjectMark, type ListOption } from '../ui/index.ts';
import { docKind, roadmapKind, ticketKind, type FileIconKind } from '../fileIcons.ts';
import { STAGE_NAME, STAGE_NUMBER, type LibraryTab } from '../routes.ts';
import { chapterTitle, pastChapters } from '../chapters.ts';
import { setAppearance } from '../theme.ts';
import { digitKeys, is, keysOf } from '../shortcuts.ts';
import { ProjectName } from './Projects.tsx';

/** One palette entry: an explicit name (what is matched), its section, and what choosing it does. */
/** `icon` is a product icon role; `file` a file icon kind (the project's things: chapters, documents, screens, roadmap items, tickets). */
export interface PaletteEntry { id: string; section: string; name: string; hint?: string; icon?: string; file?: FileIconKind; run: () => void }

/** Case-insensitive substring over the entry's name; the empty query keeps every entry. Order is preserved. */
export function filterEntries<T extends { name: string }>(entries: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? entries.filter(e => e.name.toLowerCase().includes(q)) : entries;
}

/** Sections in their fixed order; the ones marked `typed` appear only once something is typed (they are long). */
const SECTIONS: { name: string; typed?: boolean }[] = [
  { name: 'Go to' }, { name: 'Commands' }, { name: 'Chapters', typed: true }, { name: 'Documents', typed: true }, { name: 'Screens', typed: true },
  { name: 'Roadmap', typed: true }, { name: 'Tickets', typed: true }, { name: 'Settings', typed: true }, { name: 'Projects' },
];
/** At most this many entries per section (a section says how many more match). */
const PER_SECTION = 8;

const BUILD_TAB_NAME: Record<BuildTab, string> = { tickets: 'Tickets', agents: 'Agents', cto: 'CTO' };
const LIBRARY_TAB_NAME: Record<LibraryTab, string> = { knowledge: 'Knowledge', documents: 'Documents', sources: 'Sources' };

export function CommandPalette({ onClose, onNewProject, onProjectSettings }: { onClose: () => void; onNewProject: () => void; onProjectSettings: () => void }) {
  const projectId = useStore(s => s.activeProjectId);
  const projects = useStore(s => s.projects);
  const rooms = useStore(s => s.rooms);
  const roadmap = useStore(s => s.roadmap);
  const workTickets = useStore(s => s.work?.tickets ?? null);
  const room = useStore(s => openRoomView(s));
  const chapterOpen = useStore(s => !!s.discussionView && s.discussionView.discussion.status !== 'ended');
  const workMode = useStore(s => s.projects.find(p => p.id === s.activeProjectId)?.workMode ?? false);
  const [q, setQ] = useState('');
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [screens, setScreens] = useState<(MockupScreen & { docTitle: string })[]>([]);
  const [tickets, setTickets] = useState<Ticket[] | null>(workTickets);
  const [messages, setMessages] = useState<SearchResult[]>([]);

  // What the palette lists beyond the store: every document, the design documents' screens, and the tickets.
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    void api.documents(projectId).then(async r => {
      if (!live) return;
      setDocs(r.documents);
      const design = r.documents.filter(d => d.kind === 'design');
      const views = await Promise.all(design.map(d => api.mockups(d.id).then(v => v.screens.map(x => ({ ...x, docTitle: d.title }))).catch(() => [])));
      if (live) setScreens(views.flat());
    }).catch(() => {});
    if (!workTickets) void api.tickets(projectId).then(r => { if (live) setTickets(r.tickets); }).catch(() => {});
    return () => { live = false; };
  }, [projectId]);
  // Messages: the server's full-text search, from three characters (debounced).
  useEffect(() => {
    const query = q.trim();
    if (!projectId || query.length < 3) { setMessages([]); return; }
    let live = true;
    const t = setTimeout(() => void api.search(projectId, query).then(r => { if (live) setMessages(r.results.slice(0, PER_SECTION)); }).catch(() => {}), 200);
    return () => { live = false; clearTimeout(t); };
  }, [q, projectId]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = [];
    const add = (section: string, id: string, name: string, run: () => void, hint?: string, icon?: string, file?: FileIconKind) => out.push({ id: `${section}:${id}`, section, name, run, hint, icon, file });
    if (projectId) {
      add('Go to', 'inbox', 'Inbox', () => openInbox(), keysOf('app.inbox'), 'inbox');
      for (const st of STAGES) {
        const n = STAGE_NUMBER[st];
        if (st === 'plan') {
          add('Go to', 'plan-roadmap', `${n} Plan · Roadmap`, () => openRoadmapView(), digitKeys('app.stage', n));
          add('Go to', 'plan-chat', `${n} Plan · Chat`, () => openStage('plan'));
        } else if (st === 'build') {
          for (const t of BUILD_TABS) add('Go to', `build-${t}`, `${n} Build · ${BUILD_TAB_NAME[t]}`, () => openBuild(t), t === 'tickets' ? digitKeys('app.stage', n) : undefined);
        } else add('Go to', st, `${n} ${STAGE_NAME[st]}`, () => openStage(st), digitKeys('app.stage', n));
      }
      for (const t of ['knowledge', 'documents', 'sources'] as LibraryTab[]) add('Go to', `library-${t}`, `Library · ${LIBRARY_TAB_NAME[t]}`, () => openLibrary(t), undefined, 'library');
    }
    add('Go to', 'usage', 'Usage', openUsage, undefined, 'gauge');
    add('Go to', 'settings', 'Settings', () => openSettings('appearance'), keysOf('app.settings'), 'settings');

    // Commands: explicit actions (the current room's only while one is open).
    if (room && chapterOpen) {
      add('Commands', 'wrap', 'Wrap up this chapter', openWrapUp);
      add('Commands', 'close', 'Close chapter', () => void closeChapter(), keysOf('room.newTopic'));
    } else if (room) add('Commands', 'next', 'Start the next chapter', () => void newTopic());
    add('Commands', 'new-project', 'New project…', onNewProject);
    if (projectId) {
      add('Commands', 'project-settings', 'Project settings…', onProjectSettings);
      add('Commands', 'work-mode', workMode ? 'Turn Work mode off' : 'Turn Work mode on', () => void attempt(() => setWorkMode(!workMode)));
    }
    if (docs.some(d => d.kind === 'design')) add('Commands', 'approve-design', 'Approve design…', () => void openDesignApproval());
    add('Commands', 'light', 'Appearance: light', () => setAppearance({ mode: 'light' }));
    add('Commands', 'dark', 'Appearance: dark', () => setAppearance({ mode: 'dark' }));
    add('Commands', 'system', 'Appearance: follow the system', () => setAppearance({ mode: 'system' }));

    for (const r of rooms ?? []) {
      for (const c of pastChapters(r.chapters).slice().reverse()) add('Chapters', c.id, `${STAGE_NAME[r.stage]} › ${chapterTitle(c)}`, () => void openChapter(r.group.id, c.id), undefined, undefined, 'chapter');
    }
    for (const d of docs) add('Documents', d.id, d.title, () => void openDocument(d.id, d.groupId), d.headNumber ? `v${d.headNumber}` : undefined, undefined, docKind(d.kind));
    for (const sc of screens) add('Screens', `${sc.documentId}:${sc.screen}`, `${sc.title} (${sc.docTitle})`, () => openMockup(sc.documentId, sc.screen, sc.version), `v${sc.version}`, undefined, 'screen');
    const walk = (nodes: RoadmapNode[]) => { for (const n of nodes) { add('Roadmap', n.id, n.title, () => openRoadmapItem(n.id), n.level, undefined, roadmapKind(n, false)); walk(n.children); } };
    walk(roadmap?.tree ?? []);
    for (const t of tickets ?? []) add('Tickets', t.id, t.title, () => openTicket(t.id), t.state.phase.replace('_', ' '), undefined, ticketKind(t.kind));
    for (const [tab, name] of [['appearance', 'Appearance'], ['themes', 'Themes'], ['accounts', 'Accounts'], ['defaults', 'Defaults'], ['budgets', 'Budgets'], ['shortcuts', 'Shortcuts and data']] as const) {
      add('Settings', tab, `Settings · ${name}`, () => openSettings(tab), undefined, 'settings');
    }
    for (const [i, p] of orderProjects(projects).entries()) add('Projects', p.id, p.name, () => void attempt(() => switchProject(p.id)), i < 9 ? digitKeys('app.project', i + 1) : undefined);
    return out;
  }, [projectId, rooms, room, chapterOpen, workMode, docs, screens, roadmap, tickets, projects, onNewProject, onProjectSettings]);

  const typed = q.trim().length > 0;
  const shown = useMemo(() => {
    const matched = filterEntries(entries, q);
    const rows: (PaletteEntry & { more?: number })[] = [];
    for (const sec of SECTIONS) {
      if (sec.typed && !typed) continue;
      const inSec = matched.filter(e => e.section === sec.name);
      rows.push(...inSec.slice(0, PER_SECTION));
      if (inSec.length > PER_SECTION) rows.push({ id: `${sec.name}:more`, section: sec.name, name: `${inSec.length - PER_SECTION} more — keep typing to narrow`, run: () => {}, more: 1 });
    }
    for (const m of messages) {
      rows.push({ id: `msg:${m.message.id}`, section: 'Messages', name: `${m.groupName} · ${m.discussionTopic || 'Current chapter'}: ${plainSnippet(m.snippet)}`,
        icon: 'replies', run: () => void openMessage(m.message.id, m.message.discussionId) });
    }
    return rows;
  }, [entries, q, typed, messages]);

  const [active, setActive] = useState(0);
  useEffect(() => { setActive(shown.findIndex(r => !r.more)); }, [q, shown.length]);
  const id = useId();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { document.getElementById(`${id}-o${active}`)?.scrollIntoView({ block: 'nearest' }); }, [active, id]);
  const options: ListOption[] = shown.map(r => {
    // A project row: its icon in the leading slot, the working marker after its name.
    const project = r.section === 'Projects' && !r.more ? projects.find(p => p.id === r.id.slice(9)) : undefined;
    return {
      value: r.id, label: project ? <ProjectName p={project} /> : r.name, text: r.name, group: r.section, disabled: !!r.more,
      secondary: r.hint, leading: project ? <ProjectMark p={project} />
        // Every row has the 16px leading slot (an empty one where the entry has no icon), so the names form one column.
        : r.file ? <FileIcon kind={r.file} /> : <Icon name={r.icon ?? ''} />,
    };
  });
  const pick = (i: number) => {
    const r = shown[i];
    if (!r || r.more) return;
    onClose();
    r.run();
  };
  const move = (dir: 1 | -1) => {
    if (!shown.length) return;
    let i = active;
    for (let k = 0; k < shown.length; k++) { i = (i + dir + shown.length) % shown.length; if (!shown[i].more) break; }
    setActive(i);
  };
  return (
    <Dialog size="md" bare className="palette" title="Search and commands" onClose={onClose}>
      <div className="palette-search">
        <Icon name="search" />
        <input data-autofocus className="palette-input" value={q} onChange={e => setQ(e.target.value)}
          placeholder="Go to a project, stage, chapter, document, roadmap item, ticket or setting…" aria-label="Search and commands"
          role="combobox" aria-expanded aria-controls={`${id}-list`} aria-activedescendant={active >= 0 ? `${id}-o${active}` : undefined}
          onKeyDown={e => {
            if (is('tree.down', e)) { e.preventDefault(); move(1); }
            else if (is('tree.up', e)) { e.preventDefault(); move(-1); }
            else if (is('composer.send', e)) { e.preventDefault(); pick(active); }
          }} />
      </div>
      <div id={`${id}-list`} role="listbox" aria-label="Results" className="palette-list" ref={listRef}>
        <ListboxView id={id} options={options} active={active} isSelected={() => false} checks={false} onHover={setActive} onPick={pick} label="Matches" />
      </div>
      <p className="palette-foot">↑ ↓ to move · Enter to open · Esc to close{getState().activeProjectId ? ' · chat messages match from three characters' : ''}</p>
    </Dialog>
  );
}

/** The server marks hits with [ ]; the palette shows plain text. */
const plainSnippet = (s: string) => s.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
