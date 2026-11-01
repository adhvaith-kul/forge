// URL routes for a project's stages (the assembly line). Pure: no DOM, no store — tested in test/stages.test.ts.
// Define (the Product room) › Design (the Design room) › Plan (the Engineering room, and the roadmap) › Build (the CTO and
// its team). A room is the discussion URL itself (/p/<project>/g/<room>/d/<chapter>); /p/<project>/define and /design
// open those rooms; /p/<project>/plan is the full roadmap (Plan's "Roadmap" view; its "Room" view is the Engineering room).
export type StageId = 'define' | 'design' | 'plan' | 'build';
export const STAGES: StageId[] = ['define', 'design', 'plan', 'build'];
/** Stage names everywhere (the sidebar, page headers, the palette): never the room's name. */
export const STAGE_NAME: Record<StageId, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build' };
export const STAGE_NUMBER: Record<StageId, number> = { define: 1, design: 2, plan: 3, build: 4 };
/**
 * Build's sub-tabs (/p/<project>/build/<tab>). Team's side pane shows the selected box: an agent's transcript
 * (/build/team/a/<agent>), a ticket (/build/team/t/<ticket>) or the CTO (/build/team/cto). The selection key is the
 * agent's node id, `ticket:<id>` or `cto` (teamModel.parseSelection).
 */
export type BuildTab = 'overview' | 'team' | 'tickets' | 'merges' | 'cto';
export const BUILD_TABS: BuildTab[] = ['overview', 'team', 'tickets', 'merges', 'cto'];
const enc = encodeURIComponent;
/** The roadmap's stage filter (Plan and the right pane's Roadmap tab share it per project). */
export type PlanFilter = 'all' | 'define' | 'design' | 'plan' | 'build' | 'done';
export const PLAN_FILTERS: PlanFilter[] = ['all', 'define', 'design', 'plan', 'build', 'done'];
/** Plan: the full-width roadmap; `?stage=<filter>` opens it with that stage filter applied (e.g. from the Design status line). */
export const roadmapPath = (projectId: string, filter?: PlanFilter) =>
  `/p/${enc(projectId)}/plan${filter && filter !== 'all' ? `?stage=${filter}` : ''}`;
/** The stage filter a Plan URL's query names (undefined when absent or not a known filter). */
export const planFilterFromSearch = (search: string): PlanFilter | undefined => {
  const v = new URLSearchParams(search).get('stage');
  return v && (PLAN_FILTERS as string[]).includes(v) ? v as PlanFilter : undefined;
};
export const designPath = (projectId: string) => `/p/${enc(projectId)}/design`;
const teamSuffix = (sel: string) => (sel === 'cto' ? '/cto' : sel.startsWith('ticket:') ? `/t/${enc(sel.slice(7))}` : `/a/${enc(sel)}`);
export const buildPath = (projectId: string, tab: BuildTab = 'overview', nodeId?: string | null) =>
  `/p/${enc(projectId)}/build/${tab}${tab === 'team' && nodeId ? teamSuffix(nodeId) : ''}`;
/** Plan's URL; /p/<id>/roadmap (before the stages) still opens it and is replaced by /plan. */
export const ROADMAP_RE = /^\/p\/([^/]+)\/(plan|roadmap)\/?$/;
export const roadmapProjectFromPath = (path: string) => { const m = ROADMAP_RE.exec(path); return m ? decodeURIComponent(m[1]) : undefined; };
export const DESIGN_RE = /^\/p\/([^/]+)\/design\/?$/;
export const designProjectFromPath = (path: string) => { const m = DESIGN_RE.exec(path); return m ? decodeURIComponent(m[1]) : undefined; };
export const DEFINE_RE = /^\/p\/([^/]+)\/define\/?$/;
export const BUILD_RE = /^\/p\/([^/]+)\/build(?:\/([a-z]+))?(?:\/(a|t)\/([^/]+)|\/(cto))?\/?$/;
/** /p/<id>/work[/a/<agent>] (before the stages) still opens Build: Team with the agent, else Overview. */
export const WORK_RE = /^\/p\/([^/]+)\/work(?:\/a\/([^/]+))?\/?$/;
/** Build (or the old Work URL) as { project, tab, agent }; an unknown tab is Overview. */
export const workFromPath = (path: string): { projectId: string; tab: BuildTab; nodeId: string | null; legacy: boolean } | undefined => {
  const b = BUILD_RE.exec(path);
  if (b) {
    const tab = BUILD_TABS.includes(b[2] as BuildTab) ? b[2] as BuildTab : 'overview';
    const sel = b[5] ? 'cto' : b[4] ? (b[3] === 't' ? `ticket:${decodeURIComponent(b[4])}` : decodeURIComponent(b[4])) : null;
    return { projectId: decodeURIComponent(b[1]), tab, nodeId: tab === 'team' ? sel : null, legacy: false };
  }
  const w = WORK_RE.exec(path);
  if (!w) return undefined;
  const nodeId = w[2] ? decodeURIComponent(w[2]) : null;
  return { projectId: decodeURIComponent(w[1]), tab: nodeId ? 'team' : 'overview', nodeId, legacy: true };
};
/** Which stage a URL names (undefined for app-wide pages and the project root). */
export function stageOfPath(path: string): StageId | undefined {
  if (roadmapProjectFromPath(path)) return 'plan';
  if (designProjectFromPath(path)) return 'design';
  if (workFromPath(path)) return 'build';
  if (DEFINE_RE.test(path) || /^\/p\/[^/]+\/g\//.test(path)) return 'define';
  return undefined;
}


/** The Inbox (/p/<project>/inbox, optionally ?stage=<stage>): everything waiting for the owner (server/http/api-inbox.ts). */
export type InboxFilter = 'all' | StageId;
export const INBOX_FILTERS: InboxFilter[] = ['all', ...STAGES];
export const inboxPath = (projectId: string, filter: InboxFilter = 'all') => `/p/${enc(projectId)}/inbox${filter !== 'all' ? `?stage=${filter}` : ''}`;
export const INBOX_RE = /^\/p\/([^/]+)\/inbox\/?$/;
export const inboxFilterFromSearch = (search: string): InboxFilter => {
  const v = new URLSearchParams(search).get('stage');
  return v && (INBOX_FILTERS as string[]).includes(v) ? v as InboxFilter : 'all';
};
/** The Library (/p/<project>/library/<tab>): knowledge, every document with its versions, and sources. */
export type LibraryTab = 'knowledge' | 'documents' | 'sources';
export const LIBRARY_TABS: LibraryTab[] = ['knowledge', 'documents', 'sources'];
export const libraryPath = (projectId: string, tab: LibraryTab = 'knowledge') => `/p/${enc(projectId)}/library${tab === 'knowledge' ? '' : `/${tab}`}`;
export const LIBRARY_RE = /^\/p\/([^/]+)\/library(?:\/([a-z]+))?\/?$/;
export const libraryFromPath = (path: string): { projectId: string; tab: LibraryTab } | undefined => {
  const m = LIBRARY_RE.exec(path);
  if (!m) return undefined;
  return { projectId: decodeURIComponent(m[1]), tab: LIBRARY_TABS.includes(m[2] as LibraryTab) ? m[2] as LibraryTab : 'knowledge' };
};

/** The stages that have a room (Build is the CTO). */
export type RoomStage = 'define' | 'design' | 'plan';
export const ROOM_STAGES: RoomStage[] = ['define', 'design', 'plan'];
/** The stage a discussion view shows: its room's stage (explicit `group.stage`). */
export const stageOfDiscussionView = (groupStage: RoomStage | undefined): StageId => groupStage ?? 'define';

/**
 * What clicking a stage opens: Define, Design and Plan open their room at its current chapter; Build opens Build. Until
 * the project's rooms are loaded there is nothing to open yet ('loading').
 */
export type StageTarget = { kind: 'room'; groupId: string; discussionId: string } | { kind: 'build' } | { kind: 'loading' };
export function stageTarget(stage: StageId, rooms: readonly { stage: RoomStage; group: { id: string }; current: { id: string } }[] | null): StageTarget {
  if (stage === 'build') return { kind: 'build' };
  const room = rooms?.find(r => r.stage === stage);
  return room ? { kind: 'room', groupId: room.group.id, discussionId: room.current.id } : { kind: 'loading' };
}

/** The right pane's tabs; 'mockups' exists only in the Design room (explicit group.stage === 'design'). */
export type PaneTab = 'review' | 'docs' | 'roadmap' | 'knowledge' | 'sources' | 'mockups';
/** The tab the pane shows: the chosen one, except Mockups outside a design discussion (then Documents). */
export const paneTabFor = (chosen: PaneTab, groupStage: RoomStage | undefined): PaneTab =>
  chosen === 'mockups' && groupStage !== 'design' ? 'docs' : chosen;

/**
 * The tab the pane opens on when a discussion opens (explicit, per stage): Design → Mockups; Define → Review when items
 * wait for the owner in the project, else Documents.
 */
export const defaultPaneTab = (stage: StageId, reviewCount: number): PaneTab =>
  stage === 'design' ? 'mockups' : reviewCount > 0 ? 'review' : 'docs';
/** The pane's top-level tabs: Knowledge and Sources share one tab, Library, with a sub-switch. */
export type PaneTopTab = 'review' | 'docs' | 'mockups' | 'roadmap' | 'library';
export const paneTopTab = (tab: PaneTab): PaneTopTab => (tab === 'knowledge' || tab === 'sources' ? 'library' : tab);
