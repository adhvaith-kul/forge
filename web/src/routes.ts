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
 * Build's views (/p/<project>/build/<view>): Tickets (default; one ticket open at /build/tickets/t/<ticket>), Agents (one
 * agent's transcript at /build/agents/a/<agent>) and the CTO (/build/cto). The old tabs redirect (LEGACY_BUILD_TAB).
 */
export type BuildTab = 'tickets' | 'agents' | 'cto';
export const BUILD_TABS: BuildTab[] = ['tickets', 'agents', 'cto'];
/** Build's tabs before the redesign and the view each URL opens now (Overview and Merges → Tickets, Team → Agents). */
export const LEGACY_BUILD_TAB: Record<string, BuildTab> = { overview: 'tickets', merges: 'tickets', team: 'agents' };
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
/** A Build URL: `id` is the open ticket (Tickets) or the open agent (Agents); the CTO view has none. */
export const buildPath = (projectId: string, tab: BuildTab = 'tickets', id?: string | null) =>
  `/p/${enc(projectId)}/build/${tab}${id && tab === 'tickets' ? `/t/${enc(id)}` : id && tab === 'agents' ? `/a/${enc(id)}` : ''}`;
/** Plan's URL; /p/<id>/roadmap (before the stages) still opens it and is replaced by /plan. */
export const ROADMAP_RE = /^\/p\/([^/]+)\/(plan|roadmap)\/?$/;
export const roadmapProjectFromPath = (path: string) => { const m = ROADMAP_RE.exec(path); return m ? decodeURIComponent(m[1]) : undefined; };
export const DESIGN_RE = /^\/p\/([^/]+)\/design\/?$/;
export const designProjectFromPath = (path: string) => { const m = DESIGN_RE.exec(path); return m ? decodeURIComponent(m[1]) : undefined; };
export const DEFINE_RE = /^\/p\/([^/]+)\/define\/?$/;
export const BUILD_RE = /^\/p\/([^/]+)\/build(?:\/([a-z]+))?(?:\/(a|t)\/([^/]+)|\/(cto))?\/?$/;
/** /p/<id>/work[/a/<agent>] (before the stages) still opens Build: Team with the agent, else Overview. */
export const WORK_RE = /^\/p\/([^/]+)\/work(?:\/a\/([^/]+))?\/?$/;
export interface BuildLocation { projectId: string; tab: BuildTab; nodeId: string | null; ticketId: string | null; legacy: boolean }
/**
 * Build (or an old Build/Work URL) as { project, view, open agent, open ticket }. `legacy` = the URL is not the canonical
 * one (an old tab, a missing or unknown view): the app replaces it with buildPath(...). Fixed redirects:
 * /build, /build/<unknown>, /build/overview, /build/merges → Tickets; /build/team → Agents; /build/team/t/<id> → that
 * ticket in Tickets; /build/team/a/<id> → that agent in Agents; /build/team/cto → the CTO; /work[/a/<id>] likewise.
 */
export const workFromPath = (path: string): BuildLocation | undefined => {
  const b = BUILD_RE.exec(path);
  if (b) {
    const named = b[2];
    const current = BUILD_TABS.includes(named as BuildTab);
    const id = b[4] ? decodeURIComponent(b[4]) : null;
    // A suffix names its own view (t → Tickets, a → Agents, cto → CTO); otherwise the named (or redirected) view.
    const tab: BuildTab = b[5] ? 'cto' : b[3] === 't' ? 'tickets' : b[3] === 'a' ? 'agents'
      : current ? named as BuildTab : LEGACY_BUILD_TAB[named ?? ''] ?? 'tickets';
    return { projectId: decodeURIComponent(b[1]), tab, nodeId: tab === 'agents' ? id : null, ticketId: tab === 'tickets' ? id : null,
      legacy: !current || tab !== named };
  }
  const w = WORK_RE.exec(path);
  if (!w) return undefined;
  const nodeId = w[2] ? decodeURIComponent(w[2]) : null;
  return { projectId: decodeURIComponent(w[1]), tab: nodeId ? 'agents' : 'tickets', nodeId, ticketId: null, legacy: true };
};
/** A project place: /p/<project>, its room /p/<project>/g/<group>, a chapter /p/<project>/g/<group>/d/<discussion>. */
export const PLACE_RE = /^\/p\/([^/]+)(?:\/g\/([^/]+)(?:\/d\/([^/]+))?)?\/?$/;
/** The app-wide pages: Usage and Settings (/settings/<tab>; an unknown tab opens Appearance, a fixed rule). */
export const USAGE_RE = /^\/usage\/?$/;
export const SETTINGS_RE = /^\/settings(?:\/([a-z]+))?\/?$/;
/**
 * Whether the app has a page at `path` — a fixed list of route patterns, nothing guessed: the root, Usage, Settings, a
 * project place, the Inbox, the Library, and the stage URLs (with their documented redirects, e.g. /build/<unknown> →
 * Tickets). Any other path shows the not-found page instead of quietly opening another page.
 */
export function isKnownPath(path: string): boolean {
  return path === '/' || USAGE_RE.test(path) || SETTINGS_RE.test(path) || PLACE_RE.test(path) || INBOX_RE.test(path) || LIBRARY_RE.test(path)
    || DEFINE_RE.test(path) || DESIGN_RE.test(path) || ROADMAP_RE.test(path) || BUILD_RE.test(path) || WORK_RE.test(path);
}
/** The project a /p/<project>/… URL names (whether or not the rest of it is a known page). */
export const projectOfPath = (path: string): string | undefined => { const m = /^\/p\/([^/]+)/.exec(path); return m ? decodeURIComponent(m[1]) : undefined; };

/** Which stage a URL names (undefined for app-wide pages and the project root). */
export function stageOfPath(path: string): StageId | undefined {
  if (roadmapProjectFromPath(path)) return 'plan';
  if (designProjectFromPath(path)) return 'design';
  if (workFromPath(path)) return 'build';
  if (DEFINE_RE.test(path) || /^\/p\/[^/]+\/g\//.test(path)) return 'define';
  return undefined;
}


/**
 * The Inbox (/p/<project>/inbox, optionally ?stage=<stage>, or ?view=snoozed for the items the owner snoozed): everything
 * waiting for the owner (server/http/api-inbox.ts).
 */
export type InboxFilter = 'all' | StageId | 'snoozed';
export const INBOX_FILTERS: InboxFilter[] = ['all', ...STAGES, 'snoozed'];
export const inboxPath = (projectId: string, filter: InboxFilter = 'all') =>
  `/p/${enc(projectId)}/inbox${filter === 'snoozed' ? '?view=snoozed' : filter !== 'all' ? `?stage=${filter}` : ''}`;
export const INBOX_RE = /^\/p\/([^/]+)\/inbox\/?$/;
export const inboxFilterFromSearch = (search: string): InboxFilter => {
  const q = new URLSearchParams(search);
  if (q.get('view') === 'snoozed') return 'snoozed';
  const v = q.get('stage');
  return v && (STAGES as string[]).includes(v) ? v as InboxFilter : 'all';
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

/** The places the old side pane's tabs pointed at, still used as destinations (store.ts setRightTab → Inbox, Library, Plan, the stage's document). */
export type PaneTab = 'review' | 'docs' | 'roadmap' | 'knowledge' | 'sources';
