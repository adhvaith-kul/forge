// The command palette (⌘K): go to a stage, chapter, document, screen, roadmap item, ticket, setting or project, and run
// commands. Matching is a case-insensitive substring of each entry's explicit name — no fuzzy matching or ranking: the
// sections keep a fixed order and entries keep their own order. Typing three or more characters also lists messages that
// contain the words (the server's full-text search over chat messages).
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import {
  BUILD_TABS, STAGES, attempt, closeChapter, newTopic, openBuild, openChapter, openDocument, openInbox, openLibrary, openDesignApproval, openMessage, openMockup,
  openRoadmapItem, openRoadmapView, openRoomView, openSettings, openStage, openTicket, openUsage, openWrapUp, orderProjects, setWorkMode, switchProject,
  useStore, type BuildTab,
} from '../store.ts';
import type { DocumentSummary, MockupScreen, RoadmapNode, SearchResult, Ticket } from '../types.ts';
import { Dialog, EmptyState, FileIcon, Icon, ListboxView, ProjectMark, Segmented, type ListOption } from '../ui/index.ts';
import { docKind, roadmapKind, ticketKind, type FileIconKind } from '../fileIcons.ts';
import { STAGE_NAME, STAGE_NUMBER, type LibraryTab } from '../routes.ts';
import { chapterTitle, pastChapters } from '../chapters.ts';
import { setAppearance } from '../theme.ts';
import { digitKeys, is, keysOf } from '../shortcuts.ts';
import { ProjectName } from './Projects.tsx';
import { KINDS, MESSAGE_MIN_CHARS, MESSAGES_SHORT, PER_SECTION, filterEntries, messagesTooShort, paletteRows, plainSnippet, stepKind, type PaletteKind } from '../paletteModel.ts';

/** One palette entry: an explicit name (what is matched), its section, and what choosing it does. */
/** `icon` is a product icon role; `file` a file icon kind (the project's things: chapters, documents, screens, roadmap items, tickets). */
export interface PaletteEntry { id: string; section: string; name: string; hint?: string; icon?: string; file?: FileIconKind; run: () => void }
export { filterEntries };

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
    if (!projectId || query.length < MESSAGE_MIN_CHARS) { setMessages([]); return; }
    let live = true;
    const t = setTimeout(() => void api.search(projectId, query).then(r => { if (live) setMessages(r.results); }).catch(() => {}), 200);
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


  // The kind pills (Linear's search filters): All, or one kind's section only (Tab / ⇧Tab in the input step through them).
  const [kind, setKind] = useState<PaletteKind>('All');
  // Sections the owner expanded with "Show all n" (under All).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const messageRows = useMemo<PaletteEntry[]>(() => (kind === 'All' ? messages.slice(0, PER_SECTION) : messages).map(m => ({
    id: `msg:${m.message.id}`, section: 'Messages', name: `${m.groupName} · ${m.discussionTopic || 'Current chapter'}: ${plainSnippet(m.snippet)}`,
    icon: 'replies', run: () => void openMessage(m.message.id, m.message.discussionId),
  })), [messages, kind]);
  const shown = useMemo(() => paletteRows(entries, messageRows, q, kind, expanded), [entries, messageRows, q, kind, expanded]);
  const isMore = (r: (typeof shown)[number]): r is Extract<(typeof shown)[number], { more: number }> => 'more' in r;

  const [active, setActive] = useState(0);
  useEffect(() => { setActive(shown.length ? 0 : -1); }, [q, kind]);
  useEffect(() => { if (active >= shown.length) setActive(shown.length - 1); }, [shown.length, active]);
  const id = useId();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { document.getElementById(`${id}-o${active}`)?.scrollIntoView({ block: 'nearest' }); }, [active, id]);
  const options: ListOption[] = shown.map(r => {
    if (isMore(r)) return { value: r.id, label: r.name, text: r.name, group: r.section, leading: <Icon name="" /> };
    // A project row: its icon in the leading slot, the working marker after its name.
    const project = r.section === 'Projects' ? projects.find(p => p.id === r.id.slice(9)) : undefined;
    return {
      value: r.id, label: project ? <ProjectName p={project} /> : r.name, text: r.name, group: kind === 'All' ? r.section : undefined,
      secondary: r.hint, leading: project ? <ProjectMark p={project} />
        // Every row has the 16px leading slot (an empty one where the entry has no icon), so the names form one column.
        : r.file ? <FileIcon kind={r.file} /> : <Icon name={r.icon ?? ''} />,
    };
  });
  const pick = (i: number) => {
    const r = shown[i];
    if (!r) return;
    // "Show all n" expands its section in place; the active row stays on the first newly shown entry.
    if (isMore(r)) { setExpanded(s => new Set(s).add(r.section)); return; }
    onClose();
    r.run();
  };
  const move = (dir: 1 | -1) => {
    if (!shown.length) return;
    setActive(i => (i + dir + shown.length) % shown.length);
  };
  const typedChars = q.trim().length;
  // Too short a query for messages: the Messages section's one line (under All, after the other sections), else its empty state.
  const short = !!projectId && messagesTooShort(q, kind);
  if (short && kind === 'All') options.push({ value: 'Messages:short', label: MESSAGES_SHORT, text: MESSAGES_SHORT, group: 'Messages', disabled: true, leading: <Icon name="replies" /> });
  const empty = options.length ? null
    : kind === 'Messages' && short ? `${MESSAGES_SHORT}.`
    : typedChars ? `Nothing ${kind === 'All' ? '' : `in ${kind} `}matches “${q.trim()}”.` : `No ${kind.toLowerCase()} yet.`;
  return (
    <Dialog size="md" bare className="palette" title="Search and commands" onClose={onClose}>
      <div className="palette-search">
        <Icon name="search" />
        <input data-autofocus className="palette-input" value={q} onChange={e => setQ(e.target.value)}
          placeholder="Go to a project, stage, chapter, document, roadmap item, ticket or setting…" aria-label="Search and commands"
          aria-description="Tab and Shift+Tab change the kind filter"
          role="combobox" aria-expanded aria-controls={`${id}-list`} aria-activedescendant={active >= 0 ? `${id}-o${active}` : undefined}
          onKeyDown={e => {
            if (is('tree.down', e)) { e.preventDefault(); move(1); }
            else if (is('tree.up', e)) { e.preventDefault(); move(-1); }
            else if (is('composer.send', e)) { e.preventDefault(); pick(active); }
            else if (is('palette.kind', e)) { e.preventDefault(); setKind(k => stepKind(k, e.shiftKey ? -1 : 1)); }
          }} />
      </div>
      <div className="palette-kinds">
        <Segmented label="Search in" value={kind} onChange={setKind} options={KINDS.map(k => ({ value: k, label: k }))} />
      </div>
      <div id={`${id}-list`} role="listbox" aria-label="Results" className="palette-list" ref={listRef}>
        {empty ? <EmptyState inline title={empty} /> : (
          <ListboxView id={id} options={options} active={active} isSelected={() => false} checks={false} onHover={setActive} onPick={pick} label="Matches" />
        )}
      </div>
    </Dialog>
  );
}
