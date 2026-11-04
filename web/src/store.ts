// Small external store (useSyncExternalStore) holding UI + server state, fed by REST and SSE.
//
// Projects are separate workspaces. Exactly one project is active; every project-scoped field below (groups, the open
// group and discussion, the side pane's documents / knowledge / review / sources) belongs to it. Switching projects
// saves the active project's slice into a per-project snapshot and restores the target's slice at once, then refreshes
// it in the background. Events carry `projectId`; events for other projects never touch the visible state.
import type { RoadmapProposal } from './roadmapProposals.ts';
import { useSyncExternalStore } from 'react';
import { ApiError, api, token } from './api.ts';
import type {
  ActivityEntry, Attachment, ActivityUpdate, AppEvent, Discussion, DiscussionView, DocDetail, DocumentSummary, Effort, Group, GroupView, KbItem, Message, Participant, Project,
  ProviderStatus, SectionNote, Repo, ReviewData, RoadmapEvent, RoadmapView, RoomView, Run, Source, UsageView, AgentNode, AgentsView, CtoView, Ticket, MergesView, AppSettingsView,
  AllInboxView, InboxView,
} from './types.ts';
import { connectAppearanceSaver, receiveAppearance, scrollMotion } from './theme.ts';
import { revealOutput } from './chatLayouts.ts';
import { stageLines, type StageLine, type StageSummary } from './stageStatus.ts';
import { parseSidebar, sidebarMode, type SidebarPref } from './layout.ts';
import { readPref, writePref } from './prefs.ts';
import type { ProjectColor, ProjectIcon } from './projectIcons.ts';
export { readPref, writePref };
import {
  BUILD_TABS, DEFINE_RE, STAGES, buildPath, designPath, designProjectFromPath, planFilterFromSearch, roadmapPath, roadmapProjectFromPath, stageOfPath, workFromPath,
  type PlanFilter, type PaneTab, stageTarget,
  stageOfDiscussionView, type BuildTab, type StageId,
  INBOX_RE, inboxFilterFromSearch, inboxPath, libraryFromPath, libraryPath, type InboxFilter, type LibraryTab,
  PLACE_RE, SETTINGS_RE, isKnownPath, projectOfPath,
} from './routes.ts';
export { BUILD_TABS, STAGES, buildPath, designPath, roadmapPath, stageOfPath, workFromPath, type BuildTab, type PlanFilter, type StageId, type InboxFilter, type LibraryTab };
/** The Inbox's scope (Usage's all-projects view, as a switch): the active project, or every project. */
export type InboxScope = 'project' | 'all';

export interface Optimistic { clientId: string; discussionId: string; text: string; targets: string[]; replyToId: string | null; error?: string;
  /** The attached sources (already uploaded), shown as chips while sending. */
  attachments?: Attachment[] }

/** Where an old pane tab's content lives now (setRightTab). */
export type RightTab = PaneTab;

/** The app-wide usage dashboard's route. */
export const USAGE_PATH = '/usage';
/** Settings (app-wide): /settings/<tab>. */
export type SettingsTab = 'appearance' | 'themes' | 'accounts' | 'defaults' | 'budgets' | 'shortcuts';
export const SETTINGS_TABS: SettingsTab[] = ['appearance', 'themes', 'accounts', 'defaults', 'budgets', 'shortcuts'];
export const settingsPath = (tab: SettingsTab) => `/settings/${tab}`;
/** The tab a /settings URL names (unknown or missing tab: Appearance), or undefined for other URLs. */
const settingsTabFromPath = (path: string): SettingsTab | undefined => {
  const m = SETTINGS_RE.exec(path);
  if (!m) return undefined;
  return SETTINGS_TABS.includes(m[1] as SettingsTab) ? m[1] as SettingsTab : 'appearance';
};
/** The active project's orchestrator data (server/http/api-orchestrator.ts, api-cto.ts); each part is null until loaded. */
export interface WorkData { agents: AgentsView | null; tickets: Ticket[] | null; cto: CtoView | null; merges?: MergesView | null }

export interface State {
  /** Non-archived projects, ordered by last activity (newest first). */
  projects: Project[];
  /** Loaded on demand for "Archived projects". */
  archivedProjects: Project[] | null;
  activeProjectId: string | null;
  groupsByProject: Record<string, Group[]>;
  selectedGroupId: string | null;
  selectedDiscussionId: string | null;
  groupView: GroupView | null;
  discussionView: DiscussionView | null;
  live: Record<string, string>;        // runId → streamed text
  /** runId → the reply's activity (live while it runs; loaded on demand for the disclosure). */
  activity: Record<string, ActivityEntry[]>;
  optimistic: Optimistic[];
  providers: ProviderStatus[];
  connection: 'connecting' | 'open' | 'down';
  sidebarOpen: boolean;
  /** The sidebar's width and collapsed state (layout.ts → SIDEBAR; remembered in localStorage `al.sidebar`). */
  sidebar: SidebarPref;
  /** Toasts on screen, oldest first (bottom-right, stacked; each leaves after TOAST_MS). */
  toasts: Toast[];
  loaded: boolean;
  /** D1: everything awaiting the owner's approval in the open project (server-computed). */
  review: ReviewData | null;
  sources: Source[];
  repos: Repo[];
  ghAvailable: boolean;
  docs: DocumentSummary[];
  selectedDocId: string | null;
  docDetail: DocDetail | null;
  kb: KbItem[];
  /** Always the active project once one is open (kept as its own field for the pane components). */
  paneProjectId: string | null;
  paneGroupId: string | null;
  /** When set, the documents tab shows this version's changes (opened from a message's document chip). */
  /** fromVersionId: a merged range from one reply ("v10 → v11"): the diff runs from that version's parent to versionId. */
  docFocus: { artifactId: string; versionId: string; fromVersionId?: string } | null;
  /** The open room's own document (explicit, groups.document_id; GET /projects/:id/documents?group=). */
  roomDocId: string | null;
  /**
   * Define's Spec view: scroll the spec to these sections (exact paths) and mark them briefly (a message's document chip).
   * `sections` absent: the versions' recorded sections from..to are used. `n` makes each request distinct.
   */
  specFocus: { artifactId: string; versionId: string; fromVersionId?: string; sections?: string[]; n: number } | null;
  /** A section link was opened (?doc=<id>#<anchor>): the document scrolls to that section once shown, then clears it. */
  sectionFocus: { documentId: string; slug: string } | null;
  /** The selected document's notes on sections (spec and technical design; B4), loaded with it. */
  sectionNotes: { documentId: string; notes: SectionNote[] } | null;
  /** The Notes panel beside a document is open (the owner's choice, remembered in this browser). */
  sectionNotesOpen: boolean;
  /** The section the Notes panel writes on (a section's Add note), or null. */
  noteTarget: { documentId: string; section: string } | null;
  /** When set, the Mockups tab opens this screen (and version) of this design document (from a message's mockup chip). */
  mockupFocus: { documentId: string; screen: string; version: number } | null;
  /** The window's width (CSS px): it decides how the sidebar sits (layout.ts). */
  windowW: number;
  /** Plan shows the "Changes since you last looked" list (the owner's toggle; the sidebar's change badge turns it on). */
  roadmapChangesOpen: boolean;
  /**
   * What fills the window. Project stages: 'main' = a room (Product, Design or Engineering, by its explicit stage),
   * 'roadmap' = Plan's Roadmap view (the full editor), 'work' = Build. App-wide: 'usage' (/usage) and 'settings'.
   */
  appView: 'main' | 'usage' | 'roadmap' | 'work' | 'settings' | 'inbox' | 'library' | 'notfound';
  /** Everything waiting for the owner in the active project, with per-stage counts (GET /projects/:id/inbox). */
  inbox: InboxView | null;
  /** The Inbox page's filter: a stage, or Snoozed (also in its URL). */
  inboxFilter: InboxFilter;
  /** The Inbox page's scope: this project, or every project (a remembered preference). */
  inboxScope: InboxScope;
  /** Every project's Inbox (GET /inbox), loaded while the Inbox shows All projects. */
  inboxAll: AllInboxView | null;
  /** The Library page's tab (also in its URL). */
  libraryTab: LibraryTab;
  /** The source open in the Library's Sources tab (openSource), or null for the list. */
  openSourceId: string | null;
  /** The explicit counts per stage (GET /projects/:id/stages); `stages` are its lines with the Inbox counts applied. */
  stageSummary: StageSummary | null;
  /** The Wrap up sheet is open for the room's current chapter (opened from the chapter menu or the palette). */
  wrapUpOpen: boolean;
  /** Plan's output view: the roadmap or the technical design. */
  planView: 'roadmap' | 'tech';
  /** Design's output view: Screens (the board and screens) or Document (the design document). */
  designView: 'screens' | 'document';
  /** The Approve design… sheet is open (from the Design header, the Inbox or the palette). */
  designApproveOpen: boolean;
  /** The active project's rooms (one per discussion stage) with their chapters (GET /projects/:id/rooms). */
  rooms: RoomView[] | null;
  /** Past chapters the owner unfolded in the room's scroll (their dividers are expanded). */
  chaptersOpen: string[];
  /** Messages of unfolded past chapters, loaded on demand. */
  chapterMessages: Record<string, Message[]>;
  /** A chapter to scroll to (the sidebar's chapter list or a search hit); `seq` makes each jump distinct. */
  chapterJump: { id: string; seq: number } | null;
  /** The open Build sub-tab (also in the URL). */
  buildTab: BuildTab;
  /** Build settings, open on this section (the ⋯ menu; an Inbox budget item opens Budget); null: closed. */
  buildSettings: BuildSettingsSection | null;
  /** The ticket whose details are open in Build › Tickets. */
  workTicket: string | null;
  /** The open sub-tab of Build › CTO. */
  ctoTab: 'chat' | 'questions' | 'decisions' | 'notes';
  /** The active project's stages with their one-line status (counts from GET /projects/:id/stages, formatted by stageStatus.ts). */
  stages: StageLine[] | null;
  /** The open Settings tab (also in the URL). */
  settingsTab: SettingsTab;
  /** App-wide settings (appearance and defaults), loaded at start and on settings.updated. */
  settings: AppSettingsView | null;
  /** The active project's roadmap (tree, Next up, changes since the owner last marked them seen). */
  roadmap: RoadmapView | null;
  /** Bumped on every artifact.updated event (documents and mockups); the Design stage refetches on it. */
  designTick: number;
  /** Text a starter chip put into the discussion composer (consumed once; `id` makes each pick distinct). */
  /** A starter chip's request to the room's message box: fill it with the text, or send the text (`send`). */
  composerPrefill: { id: number; text: string; send?: boolean } | null;
  /** Full roadmap history (newest last), loaded when an item's history or a message's changes are shown. */
  roadmapEvents: RoadmapEvent[] | null;
  /** Agents' pending roadmap proposals (loaded with the roadmap, refreshed on roadmap.updated). */
  roadmapProposals: RoadmapProposal[];
  /** When set, the roadmap highlights the changes one run made (opened from a message's roadmap chip). */
  roadmapFocus: { runId: string; count: number } | null;
  /** The roadmap's stage filter (Plan and the pane's Roadmap tab; remembered per project; a Plan URL's ?stage= sets it). */
  roadmapStage: PlanFilter;
  /** The roadmap item whose details are open. */
  roadmapSelected: string | null;
  /** When set, the knowledge tab scrolls to and opens this item (opened from a roadmap link). */
  kbFocus: string | null;
  /** The Work view's data for the active project (loaded when the view or the CTO's state is first needed). */
  work: WorkData | null;
  /** The agent whose transcript is open in the Work view (also in the URL). */
  workSelected: string | null;
  /** Names of participants in any group of the open project (roadmap actors span groups). */
  people: Record<string, { name: string; color: string }>;
  usage: UsageView | null;
  usageDays: 7 | 30;
  usageLoadedAt: number | null;
}

/** The fields that belong to one project and are swapped on a project switch. */
const SLICE_KEYS = ['selectedGroupId', 'selectedDiscussionId', 'groupView', 'discussionView', 'rooms', 'chaptersOpen', 'chapterMessages', 'chapterJump',
  'live', 'activity', 'review',
  'sources', 'repos', 'ghAvailable', 'docs', 'selectedDocId', 'docDetail', 'kb', 'paneGroupId', 'docFocus', 'mockupFocus',
  'roomDocId', 'specFocus', 'sectionFocus', 'sectionNotes', 'noteTarget', 'roadmap', 'roadmapEvents', 'roadmapProposals', 'roadmapFocus', 'roadmapSelected', 'roadmapStage', 'kbFocus', 'work', 'workSelected', 'workTicket', 'stages',
  'inbox', 'stageSummary'] as const;
type SliceKey = typeof SLICE_KEYS[number];
type Slice = Pick<State, SliceKey>;

const blankSlice = (projectId: string | null): Slice => ({
  selectedGroupId: null, selectedDiscussionId: null, groupView: null, discussionView: null, rooms: null, chaptersOpen: [], chapterMessages: {}, chapterJump: null,
  live: {}, activity: {},
  review: null, sources: [], repos: [], ghAvailable: false, docs: [], selectedDocId: null, docDetail: null, kb: [], paneGroupId: null, docFocus: null, mockupFocus: null,
  roomDocId: null, specFocus: null, sectionFocus: null, sectionNotes: null, noteTarget: null, roadmap: null, roadmapEvents: null, roadmapProposals: [], roadmapFocus: null, roadmapSelected: null,
  roadmapStage: projectId ? readPref<PlanFilter>(`roadmap.stage.${projectId}`, 'all') : 'all', kbFocus: null, work: null, workSelected: null,
  workTicket: null, stages: null, inbox: null, stageSummary: null,
});

let state: State = {
  projects: [], archivedProjects: null, activeProjectId: null, groupsByProject: {}, optimistic: [], providers: [], designTick: 0, composerPrefill: null,
  connection: 'connecting', sidebarOpen: false, sidebar: parseSidebar(readPref<unknown>('sidebar', null)), toasts: [], sectionNotesOpen: readPref<boolean>('doc.notes', false), loaded: false, paneProjectId: null, ...blankSlice(null),
  windowW: typeof window === 'undefined' ? 1440 : window.innerWidth,
  roadmapChangesOpen: false,
  appView: typeof location === 'undefined' ? 'main' : !isKnownPath(location.pathname) ? 'notfound' : location.pathname === USAGE_PATH ? 'usage'
    : settingsTabFromPath(location.pathname) ? 'settings'
    : INBOX_RE.test(location.pathname) ? 'inbox' : libraryFromPath(location.pathname) ? 'library'
    : roadmapProjectFromPath(location.pathname) ? 'roadmap' : workFromPath(location.pathname) ? 'work' : 'main',
  buildTab: (typeof location === 'undefined' ? undefined : workFromPath(location.pathname)?.tab) ?? 'tickets',
  ctoTab: 'chat',
  buildSettings: null,
  inboxFilter: typeof location === 'undefined' ? 'all' : inboxFilterFromSearch(location.search),
  inboxScope: readPref<string>('inbox.scope', 'project') === 'all' ? 'all' : 'project',
  inboxAll: null,
  libraryTab: (typeof location === 'undefined' ? undefined : libraryFromPath(location.pathname)?.tab) ?? 'knowledge',
  openSourceId: null,
  wrapUpOpen: false,
  // Output views (the conversation is no longer a view: it is one of the two panes). Values saved by earlier versions
  // ('chat') open the default output view.
  planView: readPref<string>('view.plan', 'roadmap') === 'tech' ? 'tech' : 'roadmap',
  designView: readPref<string>('view.design', 'screens') === 'document' ? 'document' : 'screens',
  designApproveOpen: false,
  settingsTab: (typeof location === 'undefined' ? undefined : settingsTabFromPath(location.pathname)) ?? 'appearance',
  settings: null,
  usage: null, usageDays: 7, usageLoadedAt: null, people: {},
};
const listeners = new Set<() => void>();

/** Saved slices of projects that are not active. */
const snapshots = new Map<string, Slice>();

// ---------------------------------------------------------------- preferences (localStorage, best effort)

// readPref / writePref live in prefs.ts (imported above), so the initial state's reads see saved values.

/** Resize (clamped to 240–400) or collapse the sidebar; remembered. */
export function setSidebar(p: Partial<SidebarPref>) {
  const next = parseSidebar({ ...state.sidebar, ...p });
  writePref('sidebar', next);
  setState({ sidebar: next });
}
/**
 * The sidebar's button and ⌘B: in a narrow window, open or close the overlay; otherwise collapse or show the sidebar
 * (remembered).
 */
export function toggleSidebar() {
  if (sidebarMode(state.windowW) === 'overlay') { setState({ sidebarOpen: !state.sidebarOpen }); return; }
  setSidebar({ collapsed: !state.sidebar.collapsed });
}

/** Where the owner was in a project: restored when switching back. */
interface Place { groupId?: string | null; discussionId?: string | null }
const placeFor = (projectId: string) => readPref<Place>(`place.${projectId}`, {});
const writePlace = (projectId: string, p: Place) => writePref(`place.${projectId}`, p);

export function getState() { return state; }

/** E1: the model and effort the owner last chose per provider (explicit memory, used to preselect; never guessed). */
export function lastModelFor(provider: string): { model: string; effort: Effort | null } | null {
  return readPref<{ model: string; effort: Effort | null } | null>(`lastModel.${provider}`, null);
}
export function rememberModel(provider: string, model: string, effort: Effort | null) {
  if (provider && model) writePref(`lastModel.${provider}`, { model, effort });
}
export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  for (const l of listeners) l();
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => sel(state));
}

export interface Toast { id: number; kind: 'error' | 'info'; text: string; /** An Undo button (toastUndo). */ undo?: () => void }
/** How long a toast stays, and how many stack at once (the oldest leaves first; Linear's and Vercel's stacks). */
const TOAST_MS = 5000;
const TOASTS_MAX = 3;
let toastSeq = 0;
export function toast(text: string, kind: 'error' | 'info' = 'error') {
  // The same message again while it is still shown restarts nothing and does not stack a copy.
  if (state.toasts.some(t => t.text === text && t.kind === kind)) return;
  const id = ++toastSeq;
  setState({ toasts: [...state.toasts, { id, kind, text }].slice(-TOASTS_MAX) });
  setTimeout(() => dismissToast(id), TOAST_MS);
}
/** How long a one-click action's toast offers Undo (Linear, Gmail); the server allows the same window (core/approvals.ts). */
export const UNDO_WINDOW_MS = 10_000;
/**
 * A done action's toast with Undo for UNDO_WINDOW_MS (docs/DESIGN.md → Undo): Undo dismisses the toast and runs `undo`
 * (its failure, e.g. the server's refusal with the reason, shows as an error toast).
 */
export function toastUndo(text: string, undo: () => Promise<unknown>) {
  const id = ++toastSeq;
  const run = () => { dismissToast(id); void attempt(undo); };
  setState({ toasts: [...state.toasts, { id, kind: 'info' as const, text, undo: run }].slice(-TOASTS_MAX) });
  setTimeout(() => dismissToast(id), UNDO_WINDOW_MS);
}
/** Approve a document version, then a toast with Undo for that one approval (a design document's has none: the server refuses it). */
export async function approveVersion(docId: string, versionId: string, number: number, opts: { undo?: boolean } = {}) {
  const v = await api.approveVersion(docId, versionId);
  const text = `Approved v${number}`;
  if (v.approvalId && opts.undo !== false) toastUndo(text, async () => { await api.undoApproval(docId, v.approvalId!); toast(`Approval of v${number} undone`, 'info'); });
  else toast(text, 'info');
  return v;
}
/** Confirm a chapter's proposed title, then a toast with Undo (it waits for confirmation again). */
export async function confirmChapterWithUndo(id: string, body: { title?: string; summary?: string; skip?: boolean } = {}) {
  const ok = await confirmChapter(id, body);
  if (ok) toastUndo('Chapter confirmed', async () => { await api.undoConfirmChapter(id); await loadRooms(); });
  return ok;
}
export function dismissToast(id: number) {
  if (state.toasts.some(t => t.id === id)) setState({ toasts: state.toasts.filter(t => t.id !== id) });
}
/** Run an action, surfacing failures as a toast. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn(); } catch (e) { toast((e as Error).message); return undefined; }
}

// ---------------------------------------------------------------- projects

/** Explicit order used by the switcher and the ⌃1–⌃9 shortcuts: last activity, newest first; ties by name. */
export function orderProjects(list: Project[]): Project[] {
  return [...list].sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt) || a.name.localeCompare(b.name));
}
export const activeProject = (s: State) => s.projects.find(p => p.id === s.activeProjectId) ?? null;

export async function refreshProjects() {
  const { projects } = await api.projects();
  setState({ projects: orderProjects(projects) });
  return projects;
}
let projectsTimer: ReturnType<typeof setTimeout> | undefined;
/** Debounced refresh of the project list (activity order and the "working" counts come from the server). */
function scheduleProjectsRefresh() {
  clearTimeout(projectsTimer);
  projectsTimer = setTimeout(() => void refreshProjects().catch(() => {}), 400);
}

export async function loadArchivedProjects() {
  const { projects } = await api.projects(true);
  setState({ archivedProjects: projects.filter(p => p.archivedAt) });
}

function sliceOf(s: State): Slice {
  const out = {} as Record<SliceKey, unknown>;
  for (const k of SLICE_KEYS) out[k] = s[k];
  return out as Slice;
}

/**
 * Make `projectId` the active project. The target's saved slice (or an empty one) renders immediately; its data is
 * then refreshed in the background. `place` opens a specific group/discussion (from a URL, a link or a search hit);
 * otherwise the project's remembered place is restored.
 */
export async function switchProject(projectId: string, place?: Place, opts: { history?: HistoryMode } = {}) {
  if (!state.projects.some(p => p.id === projectId)) await refreshProjects();
  if (!state.projects.some(p => p.id === projectId)) throw new Error('That project is not available (it may be archived).');
  const same = state.activeProjectId === projectId;
  if (!same) {
    if (state.activeProjectId) snapshots.set(state.activeProjectId, sliceOf(state));
    const saved = snapshots.get(projectId);
    setState({ activeProjectId: projectId, paneProjectId: projectId, sidebarOpen: false, ...(saved ?? blankSlice(projectId)) });
    writePref('project', projectId);
  }
  const wanted = place && (place.groupId || place.discussionId) ? place : null;
  const restored = !same && !wanted && snapshots.has(projectId) && state.selectedGroupId;
  await Promise.all([loadGroups(projectId), loadRooms(projectId)]);
  if (state.activeProjectId !== projectId) return;
  void loadRoadmap().catch(() => {});
  void loadStages().catch(() => {});
  void loadInbox().catch(() => {});
  if (state.work || state.appView === 'work') void loadWork().catch(() => {});
  if (restored) {
    // Instant view from the snapshot; bring it up to date quietly.
    syncUrl(opts.history ?? 'push');
    await refreshGroup();
    if (state.selectedDiscussionId) scheduleRefetch(0);
    if (state.paneGroupId) void loadPane(projectId, state.paneGroupId);
    return;
  }
  const groups = state.groupsByProject[projectId] ?? [];
  const remembered = placeFor(projectId);
  // A project opens in the room the owner was in (or the one a link names); otherwise in the Product room.
  const groupId = [wanted?.groupId, same ? state.selectedGroupId : null, remembered.groupId].find(g => g && groups.some(x => x.id === g))
    ?? state.rooms?.find(r => r.stage === 'define')?.group.id ?? groups[0]?.id;
  if (wanted?.groupId && groupId !== wanted.groupId) toast('That conversation is not in this project; showing one of its rooms instead.', 'info');
  const discussionId = groupId === wanted?.groupId ? wanted?.discussionId ?? undefined : undefined;
  if (groupId) await selectGroup(groupId, discussionId ?? undefined, { history: opts.history });
  else {
    setState({ ...blankSlice(projectId) });
    syncUrl(opts.history ?? 'push');
  }
}

// ---------------------------------------------------------------- URL routing: /p/<project>/g/<group>/d/<discussion>

type HistoryMode = 'push' | 'replace' | 'none';

export function pathFor(projectId: string | null, groupId?: string | null, discussionId?: string | null) {
  if (!projectId) return '/';
  return `/p/${encodeURIComponent(projectId)}${groupId ? `/g/${encodeURIComponent(groupId)}` : ''}${discussionId ? `/d/${encodeURIComponent(discussionId)}` : ''}`;
}
export function parsePath(path: string): { projectId?: string; groupId?: string; discussionId?: string } {
  const m = PLACE_RE.exec(path);
  if (!m) return {};
  const dec = (v?: string) => (v ? decodeURIComponent(v) : undefined);
  return { projectId: dec(m[1]), groupId: dec(m[2]), discussionId: dec(m[3]) };
}
function syncUrl(mode: HistoryMode = 'push') {
  if (mode === 'none' || typeof history === 'undefined') return;
  // Opening a project place (sidebar, link, search hit) leaves the usage dashboard and the full-width roadmap.
  if (state.appView !== 'main') setState({ appView: 'main' });
  const path = pathFor(state.activeProjectId, state.selectedGroupId, state.selectedDiscussionId);
  if (location.pathname === path) return;
  if (mode === 'replace') history.replaceState(null, '', path); else history.pushState(null, '', path);
}

/** Back / Forward: open what the URL names without adding history entries. */
async function onPopState() {
  if (!isKnownPath(location.pathname)) { setState({ appView: 'notfound' }); return; }
  if (location.pathname === USAGE_PATH) { setState({ appView: 'usage' }); void loadUsage(); return; }
  const tab = settingsTabFromPath(location.pathname);
  if (tab) { setState({ appView: 'settings', settingsTab: tab }); return; }
  const stage = await openStageFromUrl(location.pathname);
  if (stage) return;
  if (state.appView !== 'main') setState({ appView: 'main' });
  const target = parsePath(location.pathname);
  await attempt(async () => {
    if (!target.projectId) return;
    if (target.projectId === state.activeProjectId && target.groupId === state.selectedGroupId) {
      if (target.discussionId && target.discussionId !== state.selectedDiscussionId) await selectDiscussion(target.discussionId, { history: 'none' });
      return;
    }
    await switchProject(target.projectId, { groupId: target.groupId, discussionId: target.discussionId }, { history: 'none' });
    syncUrl('replace');
  });
}

// ---------------------------------------------------------------- loading

export async function loadInitial() {
  const [projects, prov] = await Promise.all([refreshProjects(), api.providers().catch(() => ({ providers: [] }))]);
  setState({ providers: prov.providers, loaded: true });
  window.addEventListener('popstate', () => void onPopState());
  connectAppearanceSaver(b => api.updateAppearance(b), e => toast(`Appearance not saved: ${e.message}`));
  void loadSettings();
  void loadUsage();
  startUsagePolling();
  if (state.appView === 'usage' || state.appView === 'settings' || state.appView === 'notfound') {
    // Opened at /usage, /settings or an unknown URL: load the remembered project (or the one the URL names) quietly behind
    // it; the URL stays.
    const ordered = orderProjects(projects);
    const named = state.appView === 'notfound' ? projectOfPath(location.pathname) : undefined;
    const id = named && ordered.some(p => p.id === named) ? named : readPref<string | null>('project', null);
    const projectId = id && ordered.some(p => p.id === id) ? id : ordered[0]?.id;
    if (projectId) await switchProject(projectId, undefined, { history: 'none' });
    return;
  }
  const ordered = orderProjects(projects);
  if (!ordered.length) { setState({ appView: 'main' }); syncUrl('replace'); return; }
  // Opened at a stage's URL (Design, Plan, Build — or the old /roadmap and /work): open the project quietly behind it.
  const stageProject = /^\/p\/([^/]+)\//.exec(location.pathname)?.[1];
  if (stageProject && ordered.some(p => p.id === decodeURIComponent(stageProject)) && await openStageFromUrl(location.pathname)) return;
  // A known kind of URL whose project is not here (deleted, archived, mistyped): the remembered project, with a toast.
  const urlProject = projectOfPath(location.pathname);
  if (urlProject && !ordered.some(p => p.id === urlProject)) toast(`There is no project “${urlProject}” here (it may be archived); showing your last project instead.`, 'info');
  if (state.appView !== 'main') setState({ appView: 'main' });
  const fromUrl = parsePath(location.pathname);
  const known = (id?: string | null) => (id && ordered.some(p => p.id === id) ? id : undefined);
  const projectId = known(fromUrl.projectId) ?? known(readPref<string | null>('project', null)) ?? ordered[0].id;
  const place = projectId === fromUrl.projectId ? { groupId: fromUrl.groupId, discussionId: fromUrl.discussionId } : undefined;
  await switchProject(projectId, place, { history: 'replace' });
}

export async function refreshProviders() {
  const prov = await api.providers().catch(() => ({ providers: [] as ProviderStatus[] }));
  setState({ providers: prov.providers });
}

export async function loadGroups(projectId: string) {
  const { groups } = await api.project(projectId);
  setState(s => ({ groupsByProject: { ...s.groupsByProject, [projectId]: groups } }));
}

export async function selectGroup(groupId: string, discussionId?: string, opts: { history?: HistoryMode } = {}) {
  const view = await api.group(groupId);
  // A group always opens inside its own project.
  if (view.group.projectId !== state.activeProjectId) {
    await switchProject(view.group.projectId, { groupId, discussionId }, opts);
    return;
  }
  // A room opens at its current chapter (a past chapter is unfolded in its scroll instead; see selectDiscussion).
  const current = roomOfGroup(groupId)?.current.id;
  const disc = view.discussions.find(d => d.id === discussionId) ?? view.discussions.find(d => d.id === current)
    ?? view.discussions.find(d => d.status !== 'ended') ?? view.discussions[0];
  setState({ selectedGroupId: groupId, groupView: view, sidebarOpen: false });
  void loadPane(view.group.projectId, groupId);
  if (disc) await selectDiscussion(disc.id, opts);
  else {
    setState({ selectedDiscussionId: null, discussionView: null });
    writePlace(view.group.projectId, { groupId, discussionId: null });
    syncUrl(opts.history ?? 'push');
  }
}

export async function refreshGroup() {
  const id = state.selectedGroupId;
  if (!id) return;
  const view = await api.group(id);
  if (state.selectedGroupId === id) setState({ groupView: view });
}

export async function selectDiscussion(id: string, opts: { history?: HistoryMode } = {}) {
  // A room shows its current chapter; a past one is unfolded in place and scrolled to.
  const room = state.rooms?.find(r => r.chapters.some(c => c.id === id));
  if (room && room.current.id !== id) { jumpToChapter(id); id = room.current.id; }
  if (state.selectedDiscussionId === id && state.discussionView?.discussion.id === id) { syncUrl(opts.history ?? 'push'); return; }
  setState({ selectedDiscussionId: id, docFocus: null });
  if (state.activeProjectId) writePlace(state.activeProjectId, { groupId: state.selectedGroupId, discussionId: id });
  syncUrl(opts.history ?? 'push');
  const view = await api.discussion(id);
  if (state.selectedDiscussionId !== id) return;
  const live: Record<string, string> = {};
  for (const r of view.runs) if (r.status === 'running') live[r.id] = state.live[r.id] ?? '';
  setState({ discussionView: view, live, activity: {} });
  // A reply already running when the discussion opens: catch up on its activity so far (live updates follow).
  for (const r of view.runs) if (r.status === 'running') void loadRunActivity(r.id);
  // Show this discussion's living document (Define's spec, Design's document) when it has one.
  if (view.document && state.selectedDocId !== view.document.id) void selectDoc(view.document.id).catch(() => {});
}

/** The window was resized (layout.ts: the sidebar's mode follows the width). */
export function setWindowWidth(w: number) {
  if (w !== state.windowW) setState({ windowW: w });
}

/** Items waiting for the owner, as counted by the server (GET /projects/:id/review). */
export function reviewCount(s: State): number {
  return s.review?.count ?? 0;
}

/**
 * A document version from a message's chip (or the Inbox). Define: the Spec view scrolls the spec to the sections that
 * version range changed (`sections`, else the versions' records) and marks them. Design: its Document view opens on
 * that version.
 */
export async function openDocVersion(artifactId: string, versionId: string, fromVersionId?: string, sections?: string[]) {
  if (state.appView === 'main' && currentStage() !== 'design' && currentStage() !== 'plan') {
    showSpec();
    setState(s => ({ docFocus: null, specFocus: { artifactId, versionId, ...(fromVersionId && fromVersionId !== versionId ? { fromVersionId } : {}),
      ...(sections ? { sections } : {}), n: (s.specFocus?.n ?? 0) + 1 } }));
    if (state.selectedDocId !== artifactId || !state.docDetail) await attempt(() => selectDoc(artifactId));
    return;
  }
  if (state.appView === 'main') showStageDocument();
  setState({ docFocus: { artifactId, versionId, ...(fromVersionId && fromVersionId !== versionId ? { fromVersionId } : {}) } });
  if (state.selectedDocId !== artifactId || !state.docDetail) await attempt(() => selectDoc(artifactId));
}
export function clearDocFocus() { setState({ docFocus: null }); }
export function clearSpecFocus() { setState({ specFocus: null }); }
/** Owner: make a document the open room's document (the one its agents edit and Define's Spec view opens on). */
export async function setRoomDocument(documentId: string) {
  const gid = state.paneGroupId;
  if (!gid) return;
  const res = await api.setRoomDocument(gid, documentId);
  if (state.paneGroupId === gid) setState({ roomDocId: res.roomDocumentId });
}

let refetchTimer: ReturnType<typeof setTimeout> | undefined;
/** Debounced refetch of the open discussion (keeps budgets and runs exact). */
export function scheduleRefetch(delay = 250) {
  clearTimeout(refetchTimer);
  refetchTimer = setTimeout(async () => {
    const id = state.selectedDiscussionId;
    if (!id) return;
    try {
      const view = await api.discussion(id);
      if (state.selectedDiscussionId !== id) return;
      setState(s => ({ discussionView: { ...view, messages: mergeMessages(s.discussionView?.discussion.id === id ? s.discussionView.messages : [], view.messages) } }));
    } catch { /* transient */ }
  }, delay);
}

function mergeMessages(a: Message[], b: Message[]) {
  const map = new Map(a.map(m => [m.id, m]));
  for (const m of b) map.set(m.id, m);
  return [...map.values()].sort((x, y) => x.seq - y.seq);
}

// ---------------------------------------------------------------- right pane: documents & knowledge

export async function loadPane(projectId: string, groupId: string) {
  if (projectId !== state.activeProjectId) return;
  const changed = state.paneProjectId !== projectId || state.paneGroupId !== groupId;
  setState(changed ? { paneProjectId: projectId, paneGroupId: groupId, docs: [], roomDocId: null, kb: [], review: null, selectedDocId: null, docDetail: null, sources: [], repos: [] } : {});
  await Promise.all([loadDocs(), loadKb(), loadReview(), loadSources(), loadRepos()]).catch(e => toast((e as Error).message));
}

export async function loadDocs() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const gid = state.paneGroupId;
  const { documents, roomDocumentId } = await api.documents(pid, gid ?? undefined);
  if (state.paneProjectId !== pid || state.paneGroupId !== gid) return;
  const lastDoc = readPref<string | null>(`doc.${gid}`, null);
  const roomDoc = roomDocumentId ?? null;
  let sel = state.selectedDocId;
  // Explicit order: the document last chosen in this room, else the room's document, else the newest.
  if (!sel || !documents.some(d => d.id === sel)) sel = documents.find(d => d.id === lastDoc)?.id ?? documents.find(d => d.id === roomDoc)?.id ?? documents[0]?.id ?? null;
  setState({ docs: documents, roomDocId: roomDoc });
  if (sel !== state.selectedDocId || (sel && !state.docDetail)) await selectDoc(sel);
}

export async function selectDoc(id: string | null) {
  const pid = state.paneProjectId;
  setState({ selectedDocId: id, docDetail: id && state.docDetail?.document.id === id ? state.docDetail : null });
  if (state.paneGroupId) writePref(`doc.${state.paneGroupId}`, id);
  if (!id) return;
  const detail = await api.document(id);
  if (state.selectedDocId === id && state.paneProjectId === pid) setState({ docDetail: detail });
  if (NOTE_KINDS.includes(detail.document.kind)) void loadSectionNotes(id).catch(() => {});
  else if (state.selectedDocId === id) setState({ sectionNotes: null });
}

/** The document kinds with notes on sections (server/core/sectionNotes.ts NOTE_DOC_KINDS). */
export const NOTE_KINDS: readonly string[] = ['spec', 'tech'];
export async function loadSectionNotes(documentId: string) {
  const { notes } = await api.sectionNotes(documentId);
  if (state.selectedDocId === documentId) setState({ sectionNotes: { documentId, notes } });
}
/** Show or hide the Notes panel beside the document. */
export function setSectionNotesOpen(open: boolean) { writePref('doc.notes', open); setState({ sectionNotesOpen: open }); }
/** A section's Add note: the panel opens with its box on that section. */
export function addNoteOn(documentId: string, section: string) { setSectionNotesOpen(true); setState({ noteTarget: { documentId, section } }); }
export function clearSectionFocus() { setState({ sectionFocus: null }); }
/**
 * A section's link (B4): the stage's page with the document and the section's anchor —
 * /p/<project>/<stage>?doc=<document>#<anchor>. Opening it opens the document scrolled to that section.
 */
export function sectionLink(stage: 'define' | 'design' | 'plan', documentId: string, slug: string) {
  const pid = state.activeProjectId ?? '';
  return `${location.origin}/p/${encodeURIComponent(pid)}/${stage}?doc=${encodeURIComponent(documentId)}#${encodeURIComponent(slug)}`;
}

export async function loadKb() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { items } = await api.knowledge(pid);
  if (state.paneProjectId === pid) setState({ kb: items });
}

export async function loadReview() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const review = await api.review(pid);
  if (state.paneProjectId === pid) setState({ review });
}

/** Bring Define's spec on screen (it is the output pane; shown without swapping). */
export function showSpec() { revealOutput(state.activeProjectId, 'define'); }
/** Plan's output view (remembered in this browser); shows the output pane without swapping. */
export function setPlanView(v: 'roadmap' | 'tech') { writePref('view.plan', v); setState({ planView: v }); revealOutput(state.activeProjectId, 'plan'); }
/** Design's output view (remembered in this browser); shows the output pane without swapping. */
export function setDesignView(v: 'screens' | 'document') { writePref('view.design', v); setState({ designView: v }); revealOutput(state.activeProjectId, 'design'); }
/** The open stage's document: Design's Document view, Plan's Technical design, else Define's spec. */
function showStageDocument() {
  const stage = currentStage();
  if (stage === 'design') setDesignView('document'); else if (stage === 'plan') setPlanView('tech'); else showSpec();
}
/** Open the Approve design… sheet in the Design stage (from the Inbox, the palette or a notice). */
export async function openDesignApproval() {
  if (currentStage() !== 'design' || state.appView !== 'main') await goToStage('design');
  setState({ designApproveOpen: true });
}
export function closeDesignApproval() { setState({ designApproveOpen: false }); }

/** Open where a former side-pane tab's content lives now (explicit, one place per tab). */
export function setRightTab(tab: RightTab) {
  if (tab === 'review') openInbox();
  else if (tab === 'knowledge' || tab === 'sources') openLibrary(tab);
  else if (tab === 'roadmap') openRoadmapView();
  else showStageDocument();
}

/**
 * Open one screen and version of a design document in the Design stage's Screens view (from a message's chip, an
 * Activity row, the palette or the Inbox); the Design room opens first when another page is showing.
 */
export function openMockup(documentId: string, screen: string, version: number) {
  const focus = () => { setDesignView('screens'); setState({ mockupFocus: { documentId, screen, version } }); };
  if (currentStage() === 'design' && state.appView === 'main') { focus(); return; }
  void goToStage('design').then(focus);
}
export function clearMockupFocus() { setState({ mockupFocus: null }); }

let docTimer: ReturnType<typeof setTimeout> | undefined;
let kbTimer: ReturnType<typeof setTimeout> | undefined;
let reviewTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleReview() {
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => void loadReview().catch(() => {}), 150);
}
function onArtifactUpdated(artifactId: string) {
  setState(s => ({ designTick: s.designTick + 1 }));
  clearTimeout(docTimer);
  docTimer = setTimeout(() => {
    void loadDocs().catch(() => {});
    if (state.selectedDocId && (!artifactId || artifactId === state.selectedDocId)) void selectDoc(state.selectedDocId).catch(() => {});
  }, 150);
  scheduleReview();
}
let sourcesTimer: ReturnType<typeof setTimeout> | undefined;
function onSourcesUpdated() {
  clearTimeout(sourcesTimer);
  sourcesTimer = setTimeout(() => { void loadSources().catch(() => {}); void loadRepos().catch(() => {}); }, 150);
}
function onKbUpdated() {
  clearTimeout(kbTimer);
  kbTimer = setTimeout(() => void loadKb().catch(() => {}), 150);
  scheduleReview();
}

/** Navigate to any message: scroll if it is on screen, otherwise switch project/group/discussion first. */
export async function openMessage(messageId: string, discussionHint?: string) {
  const scroll = () => {
    const el = document.getElementById(`m-${messageId}`);
    if (!el) return false;
    el.scrollIntoView({ behavior: scrollMotion(), block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1400);
    return true;
  };
  if (scroll()) return;
  await attempt(async () => {
    let discussionId = discussionHint;
    let groupId: string | undefined;
    let projectId: string | undefined;
    if (!discussionId || !state.groupView?.discussions.some(d => d.id === discussionId)) {
      const info = await api.message(messageId);
      discussionId = info.discussion.id;
      groupId = info.groupId;
      projectId = info.projectId;
    }
    if (projectId && projectId !== state.activeProjectId) await switchProject(projectId, { groupId, discussionId });
    else if (groupId && groupId !== state.selectedGroupId) await selectGroup(groupId, discussionId);
    else if (discussionId !== state.selectedDiscussionId) await selectDiscussion(discussionId!);
    for (let i = 0; i < 25 && !scroll(); i++) await new Promise(r => setTimeout(r, 80));
  });
}

// ---------------------------------------------------------------- roadmap (project-scoped; docs/ORCHESTRATOR.md §2)

/** Fetch the active project's roadmap; the full history too when it is already loaded (it is shown somewhere). */
export async function loadRoadmap() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const [roadmap, events, proposals] = await Promise.all([api.roadmap(pid), state.roadmapEvents ? api.roadmapEvents(pid) : Promise.resolve(null),
    api.roadmapProposals(pid).catch(() => ({ proposals: [] as RoadmapProposal[] }))]);
  if (state.activeProjectId !== pid) return;
  setState({ roadmap, roadmapProposals: proposals.proposals, ...(events ? { roadmapEvents: events.events } : {}) });
  void loadPeople(pid, [...roadmap.unseen.map(e => e.actor), ...(events?.events ?? []).map(e => e.actor), ...proposals.proposals.map(p => p.participantId)]);
}
export async function loadRoadmapEvents() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const { events } = await api.roadmapEvents(pid);
  if (state.activeProjectId !== pid) return;
  setState({ roadmapEvents: events });
  void loadPeople(pid, events.map(e => e.actor));
}
let roadmapTimer: ReturnType<typeof setTimeout> | undefined;
/** `roadmap.updated` arrives once per change; a model's burst of tool calls becomes one refetch. */
function scheduleRoadmap() {
  clearTimeout(roadmapTimer);
  roadmapTimer = setTimeout(() => void loadRoadmap().catch(() => {}), 200);
}

/** Participant names for roadmap actors: loaded from every group of the project when an unknown id appears. */
async function loadPeople(projectId: string, actors: string[]) {
  const unknown = actors.some(a => a !== 'owner' && !a.startsWith('orchestrator:') && !state.people[a]);
  if (!unknown) return;
  const groups = state.groupsByProject[projectId] ?? [];
  const views = await Promise.all(groups.map(g => api.group(g.id).catch(() => null)));
  const people = { ...state.people };
  for (const v of views) for (const p of v?.participants ?? []) people[p.id] = { name: p.name, color: p.color };
  setState({ people });
}
/** Who made a roadmap change, in words: You, Orchestrator, or the participant's name. */
export function actorName(actor: string, people: State['people']): string {
  if (actor === 'owner') return 'You';
  if (actor.startsWith('orchestrator:')) return 'Orchestrator';
  return people[actor]?.name ?? 'An agent';
}

/** Open the roadmap in the side pane (optionally with one item's details open). */
export function openRoadmapTab(itemId?: string) {
  // An item's details live in Plan (the full editor); the discussion's tab lists this discussion's changes and items.
  if (itemId) { openRoadmapItem(itemId); return; }
  if (state.appView === 'roadmap') return;
  setRightTab('roadmap');
  if (!state.roadmap) void loadRoadmap().catch(() => {});
}
/** From a message's roadmap chip: the Roadmap tab with that reply's changes highlighted. */
export function openRoadmapChanges(runId: string, count: number) {
  if (state.appView !== 'roadmap') setRightTab('roadmap');
  setState({ roadmapFocus: { runId, count }, roadmapSelected: null });
  void loadRoadmapEvents().catch(e => toast((e as Error).message));
  if (!state.roadmap) void loadRoadmap().catch(() => {});
}
export function clearRoadmapFocus() { setState({ roadmapFocus: null }); }
export function selectRoadmapItem(id: string | null) { setState({ roadmapSelected: id }); }
/** Open Plan's Roadmap view (the full editor) with one item's details in its side pane. */
export function openRoadmapItem(id: string) { openRoadmapView(); setState({ roadmapSelected: id }); }
/** Open Plan's Roadmap view with "Changes since you last looked" shown (from the sidebar's change badge). */
export function openRoadmapChangesInPlan() { openRoadmapView(); setState({ roadmapChangesOpen: true }); }
export function setRoadmapChangesOpen(open: boolean) { setState({ roadmapChangesOpen: open }); }
/** Explicit only (the owner pressed "Mark all seen"): changes up to the latest are no longer highlighted. */
export async function markRoadmapSeen() {
  const pid = state.activeProjectId;
  const last = state.roadmap?.lastSeq;
  if (!pid || last == null) return;
  await api.roadmapSeen(pid, last);
  await loadRoadmap();
}

/** Plan's Room view: the Engineering room. */
export function closeRoadmapFull() { openStage('plan'); }

/** Open a knowledge item from a roadmap link. */
export function openKnowledgeItem(id: string) {
  if (state.appView === 'roadmap') closeRoadmapFull();
  setRightTab('knowledge');
  setState({ kbFocus: id });
}
export function clearKbFocus() { setState({ kbFocus: null }); }
/** Open a spec link: the document in the pane, scrolled to the linked section (matched by its heading path, as the server does). */
export async function openSpecLink(artifactId: string, section?: string) {
  if (state.appView === 'roadmap') closeRoadmapFull();
  setRightTab('docs');
  if (state.selectedDocId !== artifactId || !state.docDetail) await attempt(() => selectDoc(artifactId));
  if (!section) return;
  const want = section.split('>').map(x => x.trim().toLowerCase()).filter(Boolean).at(-1) ?? '';
  for (let i = 0; i < 25; i++) {
    const h = [...document.querySelectorAll<HTMLElement>('.doc-content :is(h1,h2,h3,h4,h5,h6)')]
      .find(e => e.textContent?.trim().toLowerCase().replace(/\s+/g, ' ') === want);
    if (h) { h.scrollIntoView({ behavior: scrollMotion(), block: 'start' }); h.classList.add('flash'); setTimeout(() => h.classList.remove('flash'), 1400); return; }
    await new Promise(r => setTimeout(r, 80));
  }
  toast(`Section “${section}” is not in the current version of this document.`, 'info');
}

// ---------------------------------------------------------------- Work: the org chart, tickets and the CTO (docs/ORCHESTRATOR.md §3–4)

/** Fetch the active project's agents, tickets and CTO state. */
export async function loadWork() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const [agents, tickets, cto, merges] = await Promise.all([api.agents(pid), api.tickets(pid), api.cto(pid), api.merges(pid).catch(() => null)]);
  if (state.activeProjectId !== pid) return;
  setState(s => ({
    work: { agents, tickets: tickets.tickets, cto, merges },
    projects: s.projects.map(p => p.id === pid ? { ...p, workMode: agents.workMode } : p),
  }));
}
/**
 * A Build URL that names a ticket or an agent this project does not have (a known kind of page, a missing object): the
 * nearest valid page — the view without it — with a toast that says so, the URL replaced. Exact ids only.
 */
function checkOpenWorkObject() {
  const w = state.work;
  if (!w || state.appView !== 'work') return;
  if (state.buildTab === 'tickets' && state.workTicket && w.tickets && !w.tickets.some(t => t.id === state.workTicket)) {
    toast(`There is no ticket “${state.workTicket}” in this project; showing Tickets.`, 'info');
    openTicket(null, { replace: true });
  } else if (state.buildTab === 'agents' && state.workSelected && w.agents && !w.agents.nodes.some(n => n.id === state.workSelected)) {
    toast(`There is no agent “${state.workSelected}” in this project; showing Agents.`, 'info');
    openBuild('agents', null, { replace: true });
  }
}
async function loadCto() {
  const pid = state.activeProjectId;
  if (!pid || !state.work) return;
  const cto = await api.cto(pid);
  if (state.activeProjectId === pid && state.work) setState(s => ({ work: { ...s.work!, cto } }));
}
async function loadTickets() {
  const pid = state.activeProjectId;
  if (!pid || !state.work) return;
  const [{ tickets }, merges] = await Promise.all([api.tickets(pid), api.merges(pid).catch(() => null)]);
  if (state.activeProjectId === pid && state.work) setState(s => ({ work: { ...s.work!, tickets, merges } }));
}
/** Re-read tickets and merges after an owner merge action (their events also arrive). */
export async function refreshTickets() { await loadTickets(); }
let ctoTimer: ReturnType<typeof setTimeout> | undefined;
let ticketsTimer: ReturnType<typeof setTimeout> | undefined;
/** `cto.updated` / `ticket.updated` arrive once per change; a burst becomes one refetch. */
function scheduleCto() { clearTimeout(ctoTimer); ctoTimer = setTimeout(() => void loadCto().catch(() => {}), 150); }
function scheduleTickets() { clearTimeout(ticketsTimer); ticketsTimer = setTimeout(() => void loadTickets().catch(() => {}), 150); }
/** `agent.updated` carries the changed nodes themselves (exact reducer output): replace them by id. */
function mergeNodes(nodes: AgentNode[]) {
  setState(s => {
    if (!s.work?.agents) return {};
    const byId = new Map(s.work.agents.nodes.map(n => [n.id, n]));
    for (const n of nodes) byId.set(n.id, n);
    return { work: { ...s.work, agents: { ...s.work.agents, nodes: [...byId.values()] } } };
  });
  // Whether a root process is alive comes from the server's own list (GET /agents → running).
  if (nodes.some(n => n.parentId === null)) scheduleAgents();
}
let agentsTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleAgents() {
  clearTimeout(agentsTimer);
  agentsTimer = setTimeout(() => void (async () => {
    const pid = state.activeProjectId;
    if (!pid || !state.work) return;
    const agents = await api.agents(pid);
    if (state.activeProjectId === pid && state.work) setState(s => ({ work: { ...s.work!, agents } }));
  })().catch(() => {}), 300);
}

/**
 * Build (/p/<project>/build/<view>): open a view; Tickets keeps its open ticket, Agents its open transcript (both in the
 * URL). Each change is a history entry.
 */
export function openBuild(tab: BuildTab = state.buildTab, id: string | null = tab === 'agents' ? state.workSelected : tab === 'tickets' ? state.workTicket : null, opts: { replace?: boolean } = {}) {
  const pid = state.activeProjectId;
  if (!pid) return;
  const first = state.appView !== 'work';
  setState({ appView: 'work', sidebarOpen: false, buildTab: tab, ...(tab === 'agents' ? { workSelected: id } : tab === 'tickets' ? { workTicket: id } : {}) });
  const path = buildPath(pid, tab, id);
  if (location.pathname !== path) { if (opts.replace) history.replaceState(null, '', path); else history.pushState(null, '', path); }
  if (first || !state.work) void loadWork().catch(e => toast((e as Error).message));
}
/** For links elsewhere in the app (Review, a CTO reply, the composer): Build › Tickets, or Agents with one agent open. */
export function openWork(nodeId: string | null = null) { if (nodeId) selectWorkNode(nodeId); else openBuild('tickets'); }
export function selectBuildTab(tab: BuildTab) { openBuild(tab); }
export type BuildSettingsSection = 'reviews' | 'budget' | 'cto';
/** A project's Build settings › Budget, from anywhere (the Usage page's Edit budget): switches to the project first. */
export async function openProjectBudget(projectId: string) {
  if (state.activeProjectId !== projectId) await switchProject(projectId);
  openBuild('tickets');
  setState({ buildSettings: 'budget' });
}
/** Opens Build with its settings on one section (null closes them). */
export function openBuildSettings(section: BuildSettingsSection | null) {
  if (section && state.appView !== 'work') openBuild(state.buildTab);
  setState({ buildSettings: section });
}
/**
 * One destination per kind of link: an agent's id opens its transcript in Build › Agents (null closes it); `ticket:<id>`
 * opens that ticket in Build › Tickets; `cto` opens the CTO view. `replace` updates the URL without a new history entry
 * (the transcript following arrow-key moves).
 */
export function selectWorkNode(nodeId: string | null, opts: { replace?: boolean } = {}) {
  if (nodeId === 'cto') { openBuild('cto'); return; }
  if (nodeId?.startsWith('ticket:')) { openTicket(nodeId.slice('ticket:'.length)); return; }
  if (state.appView === 'work' && state.buildTab === 'agents' && state.workSelected === nodeId) return;
  openBuild('agents', nodeId, opts);
}
/** Build › Tickets with one ticket open (null: none, the Needs you list shows). */
export function openTicket(ticketId: string | null, opts: { replace?: boolean } = {}) {
  if (state.appView === 'work' && state.buildTab === 'tickets' && state.workTicket === ticketId) return;
  openBuild('tickets', ticketId, opts);
}
/** Leaving Build from its header goes to Define (the discussion). */
export function closeWork() { openStage('define'); }

/**
 * Switch to a stage of the active project (a history entry; Back returns to the previous stage): Define, Design and Plan
 * open their room at its current chapter (routes.ts stageTarget); Build opens Build. A plan filter opens Plan's Roadmap
 * view with that filter (the stage status links).
 */
export function openStage(stage: StageId, opts: { planFilter?: PlanFilter } = {}) {
  const pid = state.activeProjectId;
  if (!pid) return;
  if (opts.planFilter) { openRoadmapView(opts.planFilter); return; }
  if (stage === 'build') { openBuild(); return; }
  void attempt(() => openRoom(pid, stage, 'push'));
}

/** openStage, awaitable: resolves once the stage's room (or Build) is open — for actions that continue inside it. */
export async function goToStage(stage: StageId) {
  const pid = state.activeProjectId;
  if (!pid) return;
  if (stage === 'build') { openBuild(); return; }
  await attempt(() => openRoom(pid, stage, 'push'));
}

/**
 * Plan's Roadmap view: the Engineering room's page with the roadmap as its main surface (PLAN — Plan is one page; its URL
 * is the room's chapter URL, like Define), optionally with a stage filter.
 */
export function openRoadmapView(planFilter?: PlanFilter) {
  const pid = state.activeProjectId;
  if (!pid) return;
  if (planFilter) setRoadmapStage(planFilter);
  setPlanView('roadmap');
  if (state.appView !== 'main' || currentStage() !== 'plan') void attempt(() => openRoom(pid, 'plan', 'push'));
  void loadRoadmap().catch(() => {});
}

/** Open a stage's room at its current chapter (the rooms load first when they are not known yet). */
async function openRoom(pid: string, stage: StageId, mode: HistoryMode) {
  let target = stageTarget(stage, state.rooms);
  if (target.kind === 'loading') { await loadRooms(pid); target = stageTarget(stage, state.rooms); }
  if (target.kind === 'build') { openBuild(); return; }
  if (target.kind !== 'room') return;
  setState({ appView: 'main', sidebarOpen: false });
  if (state.selectedGroupId === target.groupId && state.discussionView) { syncUrl(mode); return; }
  await selectGroup(target.groupId, target.discussionId, { history: mode });
}

// ---------------------------------------------------------------- rooms and chapters (docs/ARCHITECTURE.md §6.7)

/** The active project's rooms (created on first use by the server). */
export async function loadRooms(projectId = state.activeProjectId) {
  if (!projectId) return;
  const { rooms } = await api.rooms(projectId);
  if (state.activeProjectId !== projectId) return;
  const people = { ...state.people };
  for (const r of rooms) for (const p of r.participants) people[p.id] = { name: p.name, color: p.color };
  setState({ rooms, people });
  // The open room's current chapter changed (closed elsewhere): show the new one.
  const open = rooms.find(r => r.group.id === state.selectedGroupId);
  const shown = state.selectedDiscussionId;
  if (open && shown && shown !== open.current.id && open.chapters.some(c => c.id === shown)) void selectDiscussion(open.current.id, { history: 'replace' });
}
let roomsTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRooms() { clearTimeout(roomsTimer); roomsTimer = setTimeout(() => void loadRooms().catch(() => {}), 150); }

/** The room a group is (undefined for any other group). */
export const roomOfGroup = (groupId: string | null | undefined, s: Pick<State, 'rooms'> = state) => s.rooms?.find(r => r.group.id === groupId);
/** The open room, when the window shows one. */
export const openRoomView = (s: Pick<State, 'rooms' | 'selectedGroupId'> = state) => roomOfGroup(s.selectedGroupId, s);

/**
 * Every participant of the project's rooms (guests answer in other rooms by @mention), plus the open group's own: message
 * authors, and the composer's @suggestions for guests.
 */
export function roomPeople(s: Pick<State, 'rooms' | 'groupView'> = state): Participant[] {
  const all = new Map<string, Participant>();
  for (const r of s.rooms ?? []) for (const p of r.participants) all.set(p.id, p);
  for (const p of s.groupView?.participants ?? []) all.set(p.id, p);
  return [...all.values()];
}

/** Unfold (or fold) a past chapter's divider; its messages load the first time. */
export function toggleChapter(id: string, open = !state.chaptersOpen.includes(id)) {
  setState(s => ({ chaptersOpen: open ? [...new Set([...s.chaptersOpen, id])] : s.chaptersOpen.filter(x => x !== id) }));
  if (open && !state.chapterMessages[id]) void loadChapterMessages(id);
}
async function loadChapterMessages(id: string) {
  const view = await attempt(() => api.discussion(id));
  if (view) setState(s => ({ chapterMessages: { ...s.chapterMessages, [id]: view.messages } }));
}
/** Scroll the room to a past chapter (from the sidebar or a search hit): it unfolds and the divider comes into view. */
export function jumpToChapter(id: string) {
  toggleChapter(id, true);
  setState(s => ({ chapterJump: { id, seq: (s.chapterJump?.seq ?? 0) + 1 } }));
}
/** Open a chapter from the sidebar: its room (if another is open), then scroll to it. */
export async function openChapter(groupId: string, chapterId: string) {
  const room = roomOfGroup(groupId);
  if (!room) return;
  if (state.appView !== 'main' || state.selectedGroupId !== groupId) await attempt(() => openRoom(room.group.projectId, room.stage, 'push'));
  jumpToChapter(chapterId);
}

/** New topic (explicit owner action): files the current chapter if it has messages and opens the next one. */
export async function newTopic() {
  const room = openRoomView();
  if (!room) return;
  const res = await attempt(() => api.newTopic(room.group.id));
  if (!res) return;
  if (!res.closed) { toast('This chapter is still empty — it already is a new topic.', 'info'); return; }
  await afterBoundary(res.current.id);
}
/** Close chapter (explicit owner action): files it — its lead proposes a title — and opens the next one. */
export async function closeChapter() {
  const id = state.selectedDiscussionId;
  if (!id) return;
  const res = await attempt(() => api.closeChapter(id));
  if (res) await afterBoundary(res.current.id);
}
async function afterBoundary(currentId: string) {
  await Promise.all([loadRooms(), refreshGroup()]);
  await selectDiscussion(currentId);
}
/** The owner confirms (or edits) the lead's proposal, or skips it ("Chapter n · <date>"). */
export async function confirmChapter(id: string, body: { title?: string; summary?: string; skip?: boolean }) {
  const res = await attempt(() => api.confirmChapter(id, body));
  if (res) await loadRooms();
  return !!res;
}

/** The roadmap's stage filter (explicit owner choice, or a Plan URL's ?stage=); remembered per project. */
export function setRoadmapStage(v: PlanFilter) {
  if (state.activeProjectId) writePref(`roadmap.stage.${state.activeProjectId}`, v);
  setState({ roadmapStage: v });
}

/**
 * The stage the window shows now (undefined for app-wide pages): a room's explicit stage; Plan's Roadmap view is Plan.
 */
export function currentStage(s: Pick<State, 'appView'> & Partial<Pick<State, 'groupView'>> = state): StageId | undefined {
  if (s.appView === 'main') return stageOfDiscussionView(s.groupView?.group.stage);
  return s.appView === 'roadmap' ? 'plan' : s.appView === 'work' ? 'build' : undefined;
}

/**
 * Open what a stage URL names (switching project quietly if needed, without a history entry): Design, Plan or Build,
 * and the URLs from before the stages (/roadmap → /plan, /work → /build, /define → the discussion), which are replaced.
 * Returns false when the URL is not a stage URL.
 */
/** The open stage shows the linked document, and its view scrolls to the section with that anchor (sectionFocus). */
async function openSectionLink(documentId: string, slug: string) {
  showStageDocument();
  setState({ docFocus: null, sectionFocus: slug ? { documentId, slug } : null });
  await selectDoc(documentId);
}
async function openStageFromUrl(path: string): Promise<boolean> {
  const inbox = INBOX_RE.exec(path);
  const library = libraryFromPath(path);
  if (inbox || library) {
    const projectId = inbox ? decodeURIComponent(inbox[1]) : library!.projectId;
    await attempt(async () => {
      if (projectId !== state.activeProjectId) await switchProject(projectId, undefined, { history: 'none' });
      if (inbox) setState({ appView: 'inbox', inboxFilter: inboxFilterFromSearch(location.search) });
      else setState({ appView: 'library', libraryTab: library!.tab });
      if (inbox) void loadInbox().catch(() => {});
    });
    return true;
  }
  const define = DEFINE_RE.exec(path);
  const work = workFromPath(path);
  const plan = roadmapProjectFromPath(path);
  const design = designProjectFromPath(path);
  const projectId = define ? decodeURIComponent(define[1]) : work?.projectId ?? plan ?? design;
  if (!projectId) return false;
  // A section link (sectionLink): ?doc=<document>#<anchor> on a room stage's URL — read before the URL is replaced.
  const linkDoc = (define || design || plan) ? new URLSearchParams(location.search).get('doc') : null;
  const linkSlug = linkDoc ? decodeURIComponent(location.hash.slice(1)) : '';
  await attempt(async () => {
    if (projectId !== state.activeProjectId) await switchProject(projectId, undefined, { history: 'none' });
    // /define and /design open that stage's room (the URL becomes the room's current chapter).
    if (define) { await openRoom(projectId, 'define', 'replace'); if (linkDoc) await openSectionLink(linkDoc, linkSlug); return; }
    if (design) { await openRoom(projectId, 'design', 'replace'); if (linkDoc) await openSectionLink(linkDoc, linkSlug); return; }
    if (work) {
      setState({ appView: 'work', buildTab: work.tab, ...(work.tab === 'agents' ? { workSelected: work.nodeId } : work.tab === 'tickets' ? { workTicket: work.ticketId } : {}) });
      if (work.legacy) history.replaceState(null, '', buildPath(projectId, work.tab, work.tab === 'agents' ? work.nodeId : work.ticketId));
      void loadWork().then(checkOpenWorkObject).catch(e => toast((e as Error).message));
      return;
    }
    if (plan) {
      // PLAN: /plan (and the old /roadmap) open the Engineering room's page on the Roadmap view.
      const filter = planFilterFromSearch(location.search);
      if (filter) setRoadmapStage(filter);
      setPlanView(linkDoc ? 'tech' : 'roadmap');
      await openRoom(projectId, 'plan', 'replace');
      if (linkDoc) await openSectionLink(linkDoc, linkSlug);
      void loadRoadmap().catch(() => {});
    }
  });
  return true;
}

// ---------------------------------------------------------------- stage status lines (explicit facts, server-formatted)

export async function loadStages() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const summary = await api.stages(pid);
  if (state.activeProjectId === pid) setState(s => ({ stageSummary: summary, stages: stageLines(summary, s.inbox?.counts) }));
}
/** The setup checklist's ×: gone for good in this project (server-side). */
export async function dismissSetup() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const summary = await api.dismissSetup(pid);
  if (state.activeProjectId === pid) setState({ stageSummary: summary });
}

// ---------------------------------------------------------------- the Inbox (server/http/api-inbox.ts)

/** Everything waiting for the owner in the active project; the stage lines take their "n to you" from its counts. */
export async function loadInbox() {
  const pid = state.activeProjectId;
  if (!pid) return;
  const [inbox] = await Promise.all([api.inbox(pid), state.appView === 'inbox' && state.inboxScope === 'all' ? loadInboxAll() : null]);
  if (state.activeProjectId !== pid) return;
  setInbox(inbox);
}
/** The active project's Inbox as returned by a load or a snooze / dismiss. */
export function setInbox(inbox: InboxView) {
  setState(s => ({ inbox, stages: s.stageSummary ? stageLines(s.stageSummary, inbox.counts) : s.stages }));
  wakeAtSnooze();
}
/** Every project's Inbox (the All projects scope). */
export async function loadInboxAll() {
  const inboxAll = await api.inboxAll();
  setState({ inboxAll });
  wakeAtSnooze();
}
let inboxTimer: ReturnType<typeof setTimeout> | undefined;
/** Events that create or clear an Inbox item refetch it once per burst. */
function scheduleInbox() { clearTimeout(inboxTimer); inboxTimer = setTimeout(() => void loadInbox().catch(() => {}), 250); }
let snoozeTimer: ReturnType<typeof setTimeout> | undefined;
/** A snoozed item returns at its time: refetch then (the earliest one shown; setTimeout's longest wait is ~24.8 days). */
function wakeAtSnooze() {
  clearTimeout(snoozeTimer);
  const times = [...(state.inbox?.snoozed ?? []), ...(state.inboxAll?.snoozed ?? [])].map(i => Date.parse(i.snoozedUntil ?? '')).filter(Number.isFinite);
  if (!times.length) return;
  snoozeTimer = setTimeout(() => void loadInbox().catch(() => {}), Math.min(2 ** 31 - 1, Math.max(0, Math.min(...times) - Date.now()) + 1000));
}
/** Items waiting for the owner in the active project (0 until loaded). */
export const inboxCount = (s: Pick<State, 'inbox'> = state) => s.inbox?.counts.total ?? 0;

/** The Inbox page (⌥0), optionally filtered to one stage or to Snoozed (a history entry). */
export function openInbox(filter: InboxFilter = 'all') {
  const pid = state.activeProjectId;
  if (!pid) return;
  setState({ appView: 'inbox', inboxFilter: filter, sidebarOpen: false });
  const path = inboxPath(pid, filter);
  if (location.pathname + location.search !== path) history.pushState(null, '', path);
  void loadInbox().catch(e => toast((e as Error).message));
}
/** The Inbox's scope: this project or all projects (remembered). */
export function setInboxScope(scope: InboxScope) {
  writePref('inbox.scope', scope);
  setState({ inboxScope: scope });
  if (scope === 'all') void loadInboxAll().catch(e => toast((e as Error).message));
}
/** Snooze, unsnooze or dismiss an item of any project; the Inbox shown refetches (the event does the same for other windows). */
export async function markInbox(projectId: string, itemId: string, mark: { snooze: string } | 'unsnooze' | 'dismiss') {
  const view = mark === 'dismiss' ? await api.dismissInbox(projectId, itemId)
    : mark === 'unsnooze' ? await api.unsnoozeInbox(projectId, itemId) : await api.snoozeInbox(projectId, itemId, mark.snooze);
  if (projectId === state.activeProjectId) setInbox(view);
  if (state.inboxScope === 'all') await loadInboxAll();
}
/** The Library page (knowledge, documents, sources); each tab is a history entry. */
export function openLibrary(tab: LibraryTab = state.appView === 'library' ? state.libraryTab : 'knowledge') {
  const pid = state.activeProjectId;
  if (!pid) return;
  setState({ appView: 'library', libraryTab: tab, sidebarOpen: false, openSourceId: null });
  const path = libraryPath(pid, tab);
  if (location.pathname !== path) history.pushState(null, '', path);
}
/** Open one source in the Library's Sources tab (a message's attachment chip). */
export function openSource(id: string) {
  openLibrary('sources');
  setState({ openSourceId: id });
}
/**
 * Open a document where it is worked on: its room's stage, showing the document (Define's Spec view, Design's Document
 * view); a document outside the rooms opens in the Library.
 */
export async function openDocument(id: string, groupId: string | null) {
  const room = roomOfGroup(groupId);
  if (!room) { openLibrary('documents'); return; }
  await attempt(() => openRoom(room.group.projectId, room.stage, 'push'));
  showStageDocument();
  setState({ docFocus: null });
  await attempt(() => selectDoc(id));
}

/** Wrap up (the room's chapter menu or the palette): the sheet summarises the chapter so far; the chapter stays open. */
export function openWrapUp() { if (openRoomView() || state.discussionView) setState({ wrapUpOpen: true }); }
export function closeWrapUp() { setState({ wrapUpOpen: false }); }
let stagesTimer: ReturnType<typeof setTimeout> | undefined;
/** Events that can change a stage's line (documents, roadmap, agents, tickets, the CTO, discussions) refetch it once per burst. */
function scheduleStages() { clearTimeout(stagesTimer); stagesTimer = setTimeout(() => void loadStages().catch(() => {}), 400); }

/** Explicit owner action. Turning it off stops the project's running agents (the server records them as stopped). */
export async function setWorkMode(on: boolean) {
  const pid = state.activeProjectId;
  if (!pid) return;
  const res = await api.setWorkMode(pid, on);
  setState(s => ({
    projects: s.projects.map(p => p.id === pid ? { ...p, workMode: res.workMode } : p),
    work: s.work?.agents ? { ...s.work, agents: { ...s.work.agents, workMode: res.workMode } } : s.work,
  }));
  return res;
}
/** Re-read the CTO after an owner action (its own event also arrives; this makes the change visible at once). */
export async function refreshCto() { await loadCto(); }

// ---------------------------------------------------------------- sources & repositories

let sourcePoll: ReturnType<typeof setTimeout> | undefined;
export async function loadSources() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { sources } = await api.sources(pid, state.paneGroupId ?? undefined);
  if (state.paneProjectId !== pid) return;
  setState({ sources });
  clearTimeout(sourcePoll);
  // Kept as a fallback: sources left 'pending' by an app restart are re-processed at server startup, which emits no
  // sources.updated event. Uploads, renames and deletes all emit one, so this only runs while something is pending.
  if (sources.some(s => s.status === 'pending')) sourcePoll = setTimeout(() => void loadSources().catch(() => {}), 1500);
}

export async function loadRepos() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { repos, github } = await api.repos(pid);
  if (state.paneProjectId !== pid) return;
  setState({ repos, ghAvailable: github.ghAvailable });
  // No polling: the server emits sources.updated when a clone or sync starts and again when it finishes.
  // Keep the discussion's repo chip current (e.g. new SHA after a sync).
  const view = state.discussionView;
  if (view?.repoId) {
    const r = repos.find(x => x.id === view.repoId) ?? null;
    if (r && (r.syncedSha !== view.repo?.syncedSha || r.status !== view.repo?.status)) setState({ discussionView: { ...view, repo: r } });
  }
}

export async function setDiscussionRepo(repoId: string | null) {
  const view = state.discussionView;
  if (!view) return;
  const res = await attempt(() => api.updateDiscussion(view.discussion.id, { repoId }));
  if (!res) return;
  setState(s => s.discussionView && s.discussionView.discussion.id === view.discussion.id
    ? { discussionView: { ...s.discussionView, repoId: res.repoId ?? null, repo: res.repo ?? null } } : {});
}

/** The server clears wrapError and enters 'wrapping' synchronously when it accepts a wrap-up; mirror that at once. */
export function markWrapAccepted(discussionId: string) {
  setState(s => s.discussionView && s.discussionView.discussion.id === discussionId
    ? { discussionView: { ...s.discussionView, discussion: { ...s.discussionView.discussion, wrapError: null,
        status: s.discussionView.discussion.status === 'ended' ? 'ended' : 'wrapping' } } } : {});
}


// ---------------------------------------------------------------- events

/** The project an event belongs to (every event except provider.status carries it). */
const eventProject = (e: AppEvent): string | undefined => (e as { projectId?: string }).projectId;

/**
 * An event for a project that is not active only updates that project's saved snapshot where it is exact to do so
 * (streamed text of its open discussion's runs); everything else is refetched when the owner switches back.
 */
function applyToSnapshot(projectId: string, e: AppEvent) {
  const snap = snapshots.get(projectId);
  if (!snap) return;
  if (e.type === 'run.delta' && snap.selectedDiscussionId === e.discussionId) {
    snap.live = { ...snap.live, [e.runId]: (snap.live[e.runId] ?? '') + e.delta };
  } else if (e.type === 'run.activity' && e.update.kind === 'narration' && snap.selectedDiscussionId === e.discussionId) {
    snap.live = { ...snap.live, [e.runId]: '' };
  } else if (e.type === 'run.updated' && !['queued', 'awaiting_approval', 'running'].includes(e.run.status) && snap.live[e.run.id] != null) {
    const live = { ...snap.live };
    delete live[e.run.id];
    snap.live = live;
  }
}

/**
 * Events that are not about a discussion and that a page keeps in its own state (the Run panel, the budget settings)
 * reach it through these listeners: product_run.updated / product_run.log / run_config.updated / budget.updated.
 */
type SideEvent = Extract<AppEvent, { type: 'product_run.updated' | 'product_run.log' | 'run_config.updated' | 'budget.updated' }>;
const sideListeners = new Set<(e: SideEvent) => void>();
export function onSideEvent(fn: (e: SideEvent) => void): () => void { sideListeners.add(fn); return () => { sideListeners.delete(fn); }; }

function applyEvent(e: AppEvent) {
  if (e.type === 'product_run.updated' || e.type === 'product_run.log' || e.type === 'run_config.updated' || e.type === 'budget.updated') {
    for (const l of sideListeners) l(e);
    // A budget pause is an Inbox item (kind budget); a change can create or clear it.
    if (e.type === 'budget.updated') scheduleInbox();
    return;
  }
  if (e.type === 'usage.updated' || e.type === 'consumption.updated') { scheduleUsageRefetch(250); return; }
  if (e.type === 'settings.updated') { void loadSettings(); return; }
  if (e.type === 'run.updated') {
    scheduleProjectsRefresh();
    // Consumption only changes when a run finishes; refetch it (debounced) while the dashboard is open.
    if (state.appView === 'usage' && !['queued', 'awaiting_approval', 'running'].includes(e.run.status)) scheduleUsageRefetch(3000);
  }
  if (e.type === 'work_mode.updated') {
    setState(s => ({
      projects: s.projects.map(p => p.id === e.projectId ? { ...p, workMode: e.on } : p),
      work: e.projectId === s.activeProjectId && s.work?.agents ? { ...s.work, agents: { ...s.work.agents, workMode: e.on } } : s.work,
    }));
    if (e.projectId === state.activeProjectId && state.work) scheduleCto();
    if (e.projectId === state.activeProjectId) scheduleStages();
    return;
  }
  const pid = eventProject(e);
  // Each of these can create or clear an Inbox item (server/http/api-inbox.ts lists which event clears which kind); the
  // All projects Inbox refetches for any project's.
  const inboxEvent = ['artifact.updated', 'kb.updated', 'room.updated', 'agent.updated', 'ticket.updated', 'cto.updated', 'decision.updated', 'inbox.updated'].includes(e.type);
  if (inboxEvent && pid && pid !== state.activeProjectId && state.appView === 'inbox' && state.inboxScope === 'all') scheduleInbox();
  if (pid && pid !== state.activeProjectId) { if (e.type !== 'inbox.updated') applyToSnapshot(pid, e); return; }
  if (['artifact.updated', 'roadmap.updated', 'agent.updated', 'ticket.updated', 'cto.updated', 'discussion.updated'].includes(e.type)) scheduleStages();
  if (inboxEvent) scheduleInbox();
  if (e.type === 'decision.updated' || e.type === 'inbox.updated') return;
  if (e.type === 'artifact.updated') { onArtifactUpdated(e.artifactId); return; }
  if (e.type === 'kb.updated') { onKbUpdated(); return; }
  if (e.type === 'sources.updated') { onSourcesUpdated(); return; }
  if (e.type === 'roadmap.updated') { scheduleRoadmap(); return; }
  if (e.type === 'room.updated') { scheduleRooms(); scheduleStages(); if (e.groupId === state.selectedGroupId) void refreshGroup().catch(() => {}); return; }
  if (e.type === 'agent.updated') { mergeNodes(e.nodes); return; }
  if (e.type === 'ticket.updated') { scheduleTickets(); scheduleReview(); return; }
  if (e.type === 'cto.updated') { scheduleCto(); if (e.what === 'questions' || e.what === 'merges') scheduleReview(); if (e.what === 'merges') scheduleTickets(); return; }
  const view = state.discussionView;
  if (e.type === 'discussion.updated') {
    setState(s => ({
      discussionView: s.discussionView && s.discussionView.discussion.id === e.discussionId
        ? { ...s.discussionView, discussion: e.discussion } : s.discussionView,
      groupView: s.groupView && s.groupView.group.id === e.discussion.groupId
        ? { ...s.groupView, discussions: upsertDiscussion(s.groupView.discussions, e.discussion) } : s.groupView,
    }));
    return;
  }
  if (e.type === 'run.delta' || e.type === 'run.activity') { pendingDeltas.push(e); if (!frame) frame = requestAnimationFrame(flush); return; }
  if (!view || view.discussion.id !== e.discussionId) return;
  switch (e.type) {
    case 'message.created':
    case 'message.updated': {
      const m = e.message;
      setState(s => {
        const live = { ...s.live };
        if (m.runId) delete live[m.runId];
        // The reply's activity count, from what was streamed live (the server's count arrives with the next refetch).
        const shown = m.runId ? s.activity[m.runId]?.filter(a => a.kind !== 'truncated').length : undefined;
        const counts = m.runId && shown ? { ...s.discussionView!.activity, [m.runId]: shown } : s.discussionView!.activity;
        return {
          discussionView: { ...s.discussionView!, messages: mergeMessages(s.discussionView!.messages, [m]), activity: counts },
          optimistic: m.clientId ? s.optimistic.filter(o => o.clientId !== m.clientId) : s.optimistic,
          live,
        };
      });
      scheduleRefetch();
      break;
    }
    case 'run.updated': {
      const r = e.run;
      setState(s => {
        const active = ['queued', 'awaiting_approval', 'running'].includes(r.status);
        const runs = s.discussionView!.runs.filter(x => x.id !== r.id);
        if (active) runs.push(r);
        runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const live = { ...s.live };
        if (r.status === 'running' && live[r.id] == null) live[r.id] = '';
        if (!active) delete live[r.id];
        return { discussionView: { ...s.discussionView!, runs }, live };
      });
      scheduleRefetch();
      break;
    }
  }
}

/** Applies one live update: a new entry (by seq), or more text for the open reasoning entry. */
export function applyActivity(list: ActivityEntry[], u: ActivityUpdate): ActivityEntry[] {
  const i = list.findIndex(a => a.seq === u.seq);
  const { append, ...entry } = u;
  if (i < 0) return [...list, append ? { ...entry } : entry].sort((a, b) => a.seq - b.seq);
  const copy = list.slice();
  copy[i] = append ? { ...copy[i], text: (copy[i].text ?? '') + (u.text ?? '') } : { ...copy[i], ...entry };
  return copy;
}

/** Loads a reply's stored activity (the disclosure, or catching up on a reply that is already running). */
export async function loadRunActivity(runId: string) {
  const { entries } = await api.runActivity(runId);
  setState(s => {
    // Live updates that arrived meanwhile win (they are newer); stored entries fill the rest.
    const cur = s.activity[runId] ?? [];
    const bySeq = new Map(entries.map(e => [e.seq, e]));
    for (const e of cur) {
      const stored = bySeq.get(e.seq);
      bySeq.set(e.seq, stored && e.kind === 'reasoning' && (stored.text ?? '').length > (e.text ?? '').length ? stored : { ...stored, ...e });
    }
    return { activity: { ...s.activity, [runId]: [...bySeq.values()].sort((a, b) => a.seq - b.seq) } };
  });
}

function upsertDiscussion(list: Discussion[], d: Discussion) {
  const i = list.findIndex(x => x.id === d.id);
  if (i < 0) return [d, ...list];
  const copy = list.slice();
  copy[i] = d;
  return copy;
}

// Batch high-frequency deltas for the active project into one render per animation frame.
let pendingDeltas: AppEvent[] = [];
let frame = 0;
function enqueue(e: AppEvent) {
  if (e.type !== 'run.delta' && e.type !== 'run.activity') flush();
  applyEvent(e);
}
function flush() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  const batch = pendingDeltas;
  pendingDeltas = [];
  if (!batch.length) return;
  // In stream order: text adds to the reply's live text; a narration entry (text written before a tool call, now kept in
  // the activity) starts the live text afresh, as the stored message body holds only the text after the last call.
  const steps: [runId: string, text: string | null][] = [];
  for (const e of batch) {
    if (e.type === 'run.delta' && e.discussionId === state.selectedDiscussionId) steps.push([e.runId, e.delta]);
    else if (e.type === 'run.activity' && e.discussionId === state.selectedDiscussionId && e.update.kind === 'narration') steps.push([e.runId, null]);
  }
  const updates = batch.filter((e): e is Extract<AppEvent, { type: 'run.activity' }> => e.type === 'run.activity' && e.discussionId === state.selectedDiscussionId);
  setState(s => {
    const live = { ...s.live };
    for (const [k, v] of steps) live[k] = v === null ? '' : (live[k] ?? '') + v;
    if (!updates.length) return { live };
    const activity = { ...s.activity };
    for (const e of updates) activity[e.runId] = applyActivity(activity[e.runId] ?? [], e.update);
    return { live, activity };
  });
}

let source: EventSource | null = null;
export function connectEvents() {
  source?.close();
  // EventSource resends Last-Event-ID automatically on reconnect; the server replays missed events.
  source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  setState({ connection: 'connecting' });
  source.addEventListener('hello', () => {
    const wasDown = state.connection === 'down';
    setState({ connection: 'open' });
    if (wasDown) { void resyncAll(); }
  });
  source.addEventListener('resync', () => { void resyncAll(); });
  // Provider sign-in/limit changes: refresh the status shown in the banner and the Providers dialog.
  source.addEventListener('provider.status', () => { void refreshProviders(); scheduleInbox(); });
  for (const t of ['message.created', 'message.updated', 'run.updated', 'run.delta', 'run.activity', 'discussion.updated', 'artifact.updated', 'kb.updated', 'sources.updated',
    'usage.updated', 'consumption.updated', 'roadmap.updated', 'agent.updated', 'ticket.updated', 'work_mode.updated', 'cto.updated', 'settings.updated', 'room.updated',
    'decision.updated', 'inbox.updated', 'product_run.updated', 'product_run.log', 'run_config.updated', 'budget.updated']) {
    source.addEventListener(t, ev => {
      try { enqueue(JSON.parse((ev as MessageEvent).data) as AppEvent); } catch { /* ignore malformed */ }
    });
  }
  source.onerror = () => { setState({ connection: 'down' }); };
}

async function resyncAll() {
  // Saved snapshots may have missed events while disconnected; they are refreshed when switched back to anyway.
  await attempt(async () => {
    await refreshProjects();
    if (state.activeProjectId) await Promise.all([loadGroups(state.activeProjectId), loadRooms(state.activeProjectId)]);
    if (state.selectedGroupId) await refreshGroup();
    if (state.selectedDiscussionId) await selectDiscussion(state.selectedDiscussionId, { history: 'none' });
    await Promise.all([loadDocs(), loadKb(), loadReview(), loadSources(), loadRepos(), loadRoadmap(), loadInbox(), loadStages(), state.work ? loadWork() : Promise.resolve()]);
  });
}

// ---------------------------------------------------------------- usage dashboard (app-wide)

/** Fetch limits + consumption. The server serves cached limits and refreshes stale ones (> 60 s) in the background. */
export async function loadUsage(days = state.usageDays) {
  try {
    const usage = await api.usage(days);
    setState({ usage, usageDays: days, usageLoadedAt: Date.now() });
  } catch { /* the meter simply stays hidden; the dashboard shows its own error */ }
}
let usageTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleUsageRefetch(delay: number) {
  clearTimeout(usageTimer);
  usageTimer = setTimeout(() => void loadUsage(), delay);
}
/** Explicit refresh (the owner pressed Refresh): asks the server to re-read the provider now. */
export async function refreshUsageNow(provider?: 'claude' | 'chatgpt' | 'openrouter') {
  await api.refreshUsage(provider);
  await loadUsage();
}
/**
 * Background re-reads (explicit intervals): every 60 s while the dashboard is open, every 5 min otherwise (for the header
 * meter). Each GET lets the server refresh snapshots older than 60 s; live updates also arrive as `usage.updated` events.
 */
const USAGE_POLL_OPEN_MS = 60_000;
const USAGE_POLL_CLOSED_MS = 5 * 60_000;
let usagePoll: ReturnType<typeof setTimeout> | undefined;
function startUsagePolling() {
  clearTimeout(usagePoll);
  const tick = () => {
    void loadUsage();
    usagePoll = setTimeout(tick, state.appView === 'usage' ? USAGE_POLL_OPEN_MS : USAGE_POLL_CLOSED_MS);
  };
  usagePoll = setTimeout(tick, state.appView === 'usage' ? USAGE_POLL_OPEN_MS : USAGE_POLL_CLOSED_MS);
}
export function openUsage() {
  if (state.appView === 'usage') return;
  setState({ appView: 'usage', sidebarOpen: false });
  if (location.pathname !== USAGE_PATH) history.pushState({ usage: true }, '', USAGE_PATH);
  void loadUsage();
  startUsagePolling();
}
/** Back to where the owner was: the previous history entry when the dashboard was opened from inside the app. */
export function closeUsage() {
  if ((history.state as { usage?: boolean } | null)?.usage) { history.back(); return; }
  setState({ appView: 'main' });
  history.replaceState(null, '', pathFor(state.activeProjectId, state.selectedGroupId, state.selectedDiscussionId));
  startUsagePolling();
}
/** App-wide settings; the appearance part is applied at once (the server copy wins over the local mirror). */
export async function loadSettings() {
  const s = await api.settings().catch(() => null);
  if (!s) return;
  receiveAppearance(s.appearance);
  setState({ settings: s });
}
/** Settings at /settings/<tab>, in place of the current view; Back (or Escape) returns. */
export function openSettings(tab: SettingsTab = state.appView === 'settings' ? state.settingsTab : 'appearance') {
  if (state.appView === 'settings') { selectSettingsTab(tab); return; }
  setState({ appView: 'settings', settingsTab: tab, sidebarOpen: false });
  if (location.pathname !== settingsPath(tab)) history.pushState({ settings: true, settingsDepth: 0 }, '', settingsPath(tab));
  void loadSettings();
}
export function selectSettingsTab(tab: SettingsTab) {
  if (state.settingsTab === tab && location.pathname === settingsPath(tab)) return;
  setState({ settingsTab: tab });
  const prev = history.state as { settings?: boolean; settingsDepth?: number } | null;
  if (location.pathname !== settingsPath(tab)) history.pushState({ settings: !!prev?.settings, settingsDepth: (prev?.settingsDepth ?? 0) + 1 }, '', settingsPath(tab));
}
/** Leave Settings: back past every tab change to where Settings was opened from, or to the discussion. */
export function closeSettings() {
  const prev = history.state as { settings?: boolean; settingsDepth?: number } | null;
  if (prev?.settings) { history.go(-(prev.settingsDepth ?? 0) - 1); return; }
  setState({ appView: 'main' });
  history.replaceState(null, '', pathFor(state.activeProjectId, state.selectedGroupId, state.selectedDiscussionId));
}
export function setUsageDays(days: 7 | 30) { setState({ usageDays: days }); void loadUsage(days); }

// ---------------------------------------------------------------- actions

export async function sendMessage(text: string, opts: { targets?: string[]; replyToId?: string | null; inlineErrors?: boolean; attachments?: Attachment[] }): Promise<{ error: string } | undefined> {
  const id = state.selectedDiscussionId;
  if (!id) return undefined;
  const clientId = crypto.randomUUID();
  const attachments = opts.attachments?.length ? opts.attachments : undefined;
  const o: Optimistic = { clientId, discussionId: id, text, targets: opts.targets ?? [], replyToId: opts.replyToId ?? null, attachments };
  setState(s => ({ optimistic: [...s.optimistic, o] }));
  try {
    const res = await api.send(id, { text, clientId, replyToId: opts.replyToId ?? undefined, targets: opts.targets, sourceIds: attachments?.map(a => a.sourceId) });
    setState(s => ({
      optimistic: s.optimistic.filter(x => x.clientId !== clientId),
      discussionView: s.discussionView && s.discussionView.discussion.id === id
        ? { ...s.discussionView, messages: mergeMessages(s.discussionView.messages, [res.message]) } : s.discussionView,
    }));
    scheduleRefetch(50);
    scheduleProjectsRefresh();
  } catch (e) {
    // Refused before it was stored (e.g. @CTO while Work mode is off, 409): the composer shows it inline and restores the text.
    if (opts.inlineErrors && e instanceof ApiError && e.status === 409) {
      setState(s => ({ optimistic: s.optimistic.filter(x => x.clientId !== clientId) }));
      return { error: e.message };
    }
    setState(s => ({ optimistic: s.optimistic.map(x => x.clientId === clientId ? { ...x, error: (e as Error).message } : x) }));
  }
  return undefined;
}

export async function retryOptimistic(clientId: string) {
  const o = state.optimistic.find(x => x.clientId === clientId);
  if (!o) return;
  setState(s => ({ optimistic: s.optimistic.filter(x => x.clientId !== clientId) }));
  await sendMessage(o.text, { targets: o.targets.length ? o.targets : undefined, replyToId: o.replyToId, attachments: o.attachments });
}

export function dismissOptimistic(clientId: string) {
  setState(s => ({ optimistic: s.optimistic.filter(x => x.clientId !== clientId) }));
}

/** Create a project and make it the active one. */
export async function createProject(b: { name: string; description?: string; icon?: ProjectIcon; color?: ProjectColor }) {
  const p = await api.createProject(b);
  await refreshProjects();
  await switchProject(p.id);
  if (p.defaultsNotes?.length) toast(p.defaultsNotes.join(' '), 'info');
  return p;
}

/** Save project settings (name, description, instructions, icon and its colour). */
export async function updateProject(id: string, b: { name?: string; description?: string; instructions?: string; icon?: ProjectIcon; color?: ProjectColor }) {
  await api.updateProject(id, b);
  await refreshProjects();
}

/** Archive a project; the next project in switcher order becomes active (or none). */
export async function archiveProject(id: string) {
  await api.updateProject(id, { archived: true });
  snapshots.delete(id);
  const remaining = orderProjects((await refreshProjects()).filter(p => p.id !== id));
  setState({ archivedProjects: null });
  if (state.activeProjectId !== id) return;
  if (remaining[0]) await switchProject(remaining[0].id);
  else {
    setState({ activeProjectId: null, paneProjectId: null, ...blankSlice(null) });
    syncUrl('push');
  }
}

export async function unarchiveProject(id: string) {
  await api.updateProject(id, { archived: false });
  await refreshProjects();
  setState({ archivedProjects: null });
  await switchProject(id);
}

export function participantsById(): Map<string, Participant> {
  return new Map(roomPeople().map(p => [p.id, p]));
}

export type { Run };

/** Put a fixed prompt into the discussion composer (a starter template, "Ask the Tech Lead"): the owner edits and sends it. */
let prefillSeq = 0;
export function prefillComposer(text: string) { setState({ composerPrefill: { id: ++prefillSeq, text } }); }
/** A starter chip's complete prompt: the room's message box sends it as it is, to its To: line's recipients. */
export function sendStarter(text: string) { setState({ composerPrefill: { id: ++prefillSeq, text, send: true } }); }
