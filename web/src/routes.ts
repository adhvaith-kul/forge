// URL routes for a project's stages (the assembly line). Pure: no DOM, no store — tested in test/stages.test.ts.
// Define (discussions: requirements and specs) › Design › Plan (the roadmap) › Build (the CTO and its team). Each stage has
// a URL; Define is the discussion URL itself (/p/<project>/g/<group>/d/<discussion>), and /p/<project>/define opens it.
export type StageId = 'define' | 'design' | 'plan' | 'build';
export const STAGES: StageId[] = ['define', 'design', 'plan', 'build'];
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


/** The stage a group chat belongs to (its explicit `stage`; rows from before the Design stage are Define). */
export const stageOfGroup = (g: { stage?: 'define' | 'design' }): 'define' | 'design' => (g.stage === 'design' ? 'design' : 'define');
/** One stage's group chats, most recently active first (the sidebar lists them under that stage). */
export function groupsInStage<G extends { stage?: 'define' | 'design'; lastActivityAt: string }>(groups: readonly G[], stage: 'define' | 'design'): G[] {
  return groups.filter(g => stageOfGroup(g) === stage).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}
/** The stage a discussion view shows: its group chat's stage. */
export const stageOfDiscussionView = (groupStage: 'define' | 'design' | undefined): StageId => (groupStage === 'design' ? 'design' : 'define');

/**
 * What opening a discussion stage (Define or Design — they work the same way) shows: the open discussion if its group
 * chat is in that stage, else the stage's most recently active group chat, else the stage's empty state.
 */
export type DiscussionStageTarget = { kind: 'stay' } | { kind: 'group'; groupId: string } | { kind: 'empty' };
export function discussionStageTarget<G extends { id: string; stage?: 'define' | 'design'; lastActivityAt: string }>(
  stage: 'define' | 'design', groups: readonly G[], openGroup: { stage?: 'define' | 'design' } | null | undefined,
): DiscussionStageTarget {
  if (openGroup && stageOfGroup(openGroup) === stage) return { kind: 'stay' };
  const first = groupsInStage(groups, stage)[0];
  return first ? { kind: 'group', groupId: first.id } : { kind: 'empty' };
}

/** The right pane's tabs; 'mockups' exists only in design discussions (explicit group.stage === 'design'). */
export type PaneTab = 'review' | 'docs' | 'roadmap' | 'knowledge' | 'sources' | 'mockups';
/** The tab the pane shows: the chosen one, except Mockups outside a design discussion (then Documents). */
export const paneTabFor = (chosen: PaneTab, groupStage: 'define' | 'design' | undefined): PaneTab =>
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
