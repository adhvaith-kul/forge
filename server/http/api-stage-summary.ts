// Stage summary (docs/ORCHESTRATOR.md §2.6): explicit counts per product stage for the stage status lines.
// Every number is a count of stored records by an explicit field; nothing is estimated or scored.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { Artifacts } from '../core/artifacts.ts';
import { STATUSES, type Roadmap, type Status, type TreeNode } from '../core/roadmap.ts';
import { TERMINAL_STATES, type AgentNode } from '../orchestrator/types.ts';

/** A document's approval state: approved (the head is the approved version), changed (approved before, newer draft), never. */
interface DocCounts { approved: number; changed: number; never: number }

export interface StageSummary {
  define: { documents: DocCounts; discussions: { active: number; ended: number }; items: number };
  /** documents: a design counts as changed when its head or any screen is not in its latest approval set; screensChanged: those screens. */
  design: { needsDesign: number; designed: number; documents: DocCounts; screensChanged: number };
  /**
   * toMarkReady: steps the owner can mark Ready now (every gate passes); blocked: steps in Plan's Blocked view (an
   * unfinished dependency, or acceptance criteria / a link still missing). Both from Roadmap.readiness.
   */
  plan: { byStatus: Record<Status, number>; ready: number; readyWaitingOnDependencies: number; needsTechDesign: number; documents: DocCounts;
    toMarkReady: number; blocked: number };
  build: { tickets: Record<string, number>; mergesAwaitingOwner: number; runningAgents: number; workMode: boolean };
}

export interface StageSummaryDeps {
  store: Store;
  roadmap: Roadmap;
  artifacts: Artifacts;
  tickets: (projectId: string) => { state: { phase: string } }[];
  merges: (projectId: string) => { status: string }[];
  agents: (projectId: string) => AgentNode[];
  /** What an approval of a design document would add (core/mockups.ts pending); without it designs count by version only. */
  designPending?: (documentId: string) => { document: boolean; screens: unknown[] };
}

export function stageSummary(d: StageSummaryDeps, projectId: string): StageSummary {
  const docs = d.artifacts.list(projectId);
  const docCounts = (kind: string): DocCounts => {
    const c: DocCounts = { approved: 0, changed: 0, never: 0 };
    for (const a of docs.filter(x => x.kind === kind)) {
      const screensPending = kind === 'design' && !!d.designPending && d.designPending(a.id).screens.length > 0;
      if (!a.approvedVersionId) c.never++;
      else if (a.approvedVersionId === a.headVersionId && !screensPending) c.approved++;
      else c.changed++;
    }
    return c;
  };
  const screensChanged = d.designPending ? docs.filter(x => x.kind === 'design').reduce((n, a) => n + d.designPending!(a.id).screens.length, 0) : 0;
  // The Product room's chapters that have messages (an empty current chapter is not counted).
  const discussions = d.store.groups(projectId).filter(g => g.stage === 'define').flatMap(g => d.store.discussions(g.id))
    .filter(x => d.store.messages(x.id).some(m => m.authorKind !== 'system'));
  const leaves: TreeNode[] = [];
  const walk = (n: TreeNode) => { if (!n.children.length) leaves.push(n); n.children.forEach(walk); };
  const tree = d.roadmap.tree(projectId);
  tree.forEach(walk);
  const readiness = d.roadmap.readiness(projectId, tree);
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, leaves.filter(l => l.status === s).length])) as Record<Status, number>;
  const ready = leaves.filter(l => l.status === 'ready');
  const tickets: Record<string, number> = {};
  for (const t of d.tickets(projectId)) tickets[t.state.phase] = (tickets[t.state.phase] ?? 0) + 1;
  return {
    define: {
      documents: docCounts('spec'),
      discussions: { active: discussions.filter(x => x.status !== 'ended').length, ended: discussions.filter(x => x.status === 'ended').length },
      items: byStatus.planned,
    },
    design: {
      needsDesign: leaves.filter(l => l.hasUi && l.status === 'specified').length,
      designed: byStatus.designed,
      documents: docCounts('design'),
      screensChanged,
    },
    plan: { byStatus, ready: ready.length, readyWaitingOnDependencies: ready.filter(l => readiness[l.id]?.blockedBy.length).length,
      toMarkReady: leaves.filter(l => readiness[l.id]?.canMarkReady).length,
      blocked: leaves.filter(l => readiness[l.id]?.views.includes('blocked')).length,
      // Items flagged "needs technical design" that are not yet Ready (the Engineering room's work), and its documents.
      needsTechDesign: leaves.filter(l => l.needsTechDesign && ['planned', 'specified', 'designed'].includes(l.status)).length,
      documents: docCounts('tech') },
    build: {
      tickets,
      mergesAwaitingOwner: d.merges(projectId).filter(m => m.status === 'awaiting_owner').length,
      runningAgents: d.agents(projectId).filter(n => !TERMINAL_STATES.includes(n.state)).length,
      workMode: d.store.project(projectId)?.workMode === true,
    },
  };
}

export function registerStageSummaryRoutes(r: Router, deps: StageSummaryDeps) {
  r.get('/projects/:id/stages', ({ params }) => {
    if (!deps.store.project(params.id)) throw new HttpError(404, 'Project not found.');
    return stageSummary(deps, params.id);
  });
}
