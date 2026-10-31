// The one-line status of each stage in the sidebar, as fixed formats over the explicit counts the server reports
// (GET /projects/:id/stages, server/http/api-stage-summary.ts). Pure — tested in test/stages.test.ts. Nothing inferred.

/** Explicit counts per product stage (GET /projects/:id/stages, server/http/api-stage-summary.ts). */
export interface StageSummary {
  define: { documents: { approved: number; changed: number; never: number }; discussions: { active: number; ended: number }; items: number };
  design: { needsDesign: number; designed: number; documents: { approved: number; changed: number; never: number } };
  plan: { byStatus: Record<string, number>; ready: number; readyWaitingOnDependencies: number };
  build: { tickets: Record<string, number>; mergesAwaitingOwner: number; runningAgents: number; workMode: boolean };
}

export type StageId = 'define' | 'design' | 'plan' | 'build';
/** `attention`: something waits for the owner; `active`: work is going on; `done`: the stage's hand-off is approved; `idle`. */
export type StageTone = 'attention' | 'active' | 'done' | 'idle';
/** `planFilter`: the status links to Plan with this stage filter (e.g. "2 items to design" → Plan · Design). */
export interface StageLine { id: StageId; status: string; tone: StageTone; planFilter?: 'design' }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Ticket phases that are finished (server/orchestrator/tickets.ts); every other phase is open. */
const CLOSED_PHASES = new Set(['merged', 'cancelled']);

export function defineLine(s: StageSummary): StageLine {
  const d = s.define.documents;
  const discussions = s.define.discussions.active + s.define.discussions.ended;
  if (d.changed) return { id: 'define', status: `${plural(d.changed, 'spec')} changed since approval`, tone: 'attention' };
  if (d.approved) return { id: 'define', status: d.approved === 1 ? 'spec approved' : `${d.approved} specs approved`, tone: 'done' };
  if (d.never) return { id: 'define', status: `${d.never === 1 ? 'spec' : `${d.never} specs`} not approved yet`, tone: 'attention' };
  if (discussions) return { id: 'define', status: `${plural(discussions, 'discussion')} · no spec yet`, tone: 'idle' };
  return { id: 'define', status: 'not started', tone: 'idle' };
}

export function designLine(s: StageSummary): StageLine {
  const g = s.design;
  if (g.needsDesign) return { id: 'design', status: `${plural(g.needsDesign, 'item')} to design`, tone: 'attention', planFilter: 'design' };
  if (g.documents.changed) return { id: 'design', status: 'design changed since approval', tone: 'attention' };
  if (g.documents.never) return { id: 'design', status: 'design not approved yet', tone: 'attention' };
  if (g.designed) return { id: 'design', status: `${plural(g.designed, 'item')} designed`, tone: 'done' };
  if (g.documents.approved) return { id: 'design', status: 'design approved', tone: 'done' };
  return { id: 'design', status: 'not started', tone: 'idle' };
}

export function planLine(s: StageSummary): StageLine {
  const b = s.plan.byStatus;
  const total = Object.entries(b).filter(([k]) => k !== 'dropped').reduce((n, [, v]) => n + v, 0);
  if (!total) return { id: 'plan', status: 'no roadmap yet', tone: 'idle' };
  const building = (b.in_progress ?? 0) + (b.in_review ?? 0);
  const parts = [plural(total, 'item')];
  if (s.plan.ready) parts.push(`${s.plan.ready} Ready${s.plan.readyWaitingOnDependencies ? ` (${s.plan.readyWaitingOnDependencies} waiting)` : ''}`);
  if (building) parts.push(`${building} building`);
  if (b.done) parts.push(`${b.done} done`);
  return { id: 'plan', status: parts.join(' · '), tone: b.done === total ? 'done' : building ? 'active' : 'idle' };
}

export function buildLine(s: StageSummary): StageLine {
  const b = s.build;
  const escalated = b.tickets.escalated ?? 0;
  const open = Object.entries(b.tickets).filter(([phase]) => !CLOSED_PHASES.has(phase)).reduce((n, [, v]) => n + v, 0);
  // What waits for the owner comes first, in a fixed order.
  if (b.mergesAwaitingOwner) return { id: 'build', status: `${plural(b.mergesAwaitingOwner, 'merge')} waiting for you`, tone: 'attention' };
  if (escalated) return { id: 'build', status: `${plural(escalated, 'ticket')} escalated to you`, tone: 'attention' };
  if (!b.workMode) return { id: 'build', status: 'off', tone: 'idle' };
  if (b.runningAgents) return { id: 'build', status: `${plural(b.runningAgents, 'agent')} active`, tone: 'active' };
  if (open) return { id: 'build', status: `on · ${plural(open, 'open ticket')}`, tone: 'idle' };
  return { id: 'build', status: 'on · nothing running', tone: 'idle' };
}

export function stageLines(s: StageSummary): StageLine[] { return [defineLine(s), designLine(s), planLine(s), buildLine(s)]; }
