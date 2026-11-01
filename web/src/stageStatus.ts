// The one-line status of each stage in the sidebar, as fixed formats over the explicit counts the server reports
// (GET /projects/:id/stages, server/http/api-stage-summary.ts). Pure — tested in test/stages.test.ts. Nothing inferred.

/** Explicit counts per product stage (GET /projects/:id/stages, server/http/api-stage-summary.ts). */
export interface StageSummary {
  define: { documents: { approved: number; changed: number; never: number }; discussions: { active: number; ended: number }; items: number };
  design: { needsDesign: number; designed: number; documents: { approved: number; changed: number; never: number } };
  /** needsTechDesign: steps flagged as needing a technical design and not Ready yet; documents: the technical design documents. */
  plan: { byStatus: Record<string, number>; ready: number; readyWaitingOnDependencies: number; needsTechDesign: number; documents: { approved: number; changed: number; never: number } };
  build: { tickets: Record<string, number>; mergesAwaitingOwner: number; runningAgents: number; workMode: boolean };
}

export type StageId = 'define' | 'design' | 'plan' | 'build';
/**
 * `attention`: something waits for the owner (amber); `changed`: an approved hand-off changed since (cyan, like every
 * unseen-change marker); `active`: work is going on; `done`: the stage's hand-off is approved; `idle`.
 */
export type StageTone = 'attention' | 'changed' | 'active' | 'done' | 'idle';
/**
 * `status`: one fact, at most STATUS_MAX characters, so it never truncates beside the stage name in the sidebar;
 * `detail`: the rest, for the tooltip. `planFilter`: the status links to Plan with this stage filter (e.g. "2 items to
 * design" → Plan · Design).
 */
export interface StageLine { id: StageId; status: string; detail: string; tone: StageTone; planFilter?: 'design' }
/** The longest status (counts up to 99): it fits the 264px sidebar beside "4 Build". */
export const STATUS_MAX = 20;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Ticket phases that are finished (server/orchestrator/tickets.ts); every other phase is open. */
const CLOSED_PHASES = new Set(['merged', 'cancelled']);
const line = (id: StageId, status: string, tone: StageTone, detail = status, extra: Partial<StageLine> = {}): StageLine => ({ id, status, detail, tone, ...extra });

export function defineLine(s: StageSummary): StageLine {
  const d = s.define.documents;
  const discussions = s.define.discussions.active + s.define.discussions.ended;
  if (d.changed) return line('define', `${plural(d.changed, 'spec')} changed`, 'changed', `${plural(d.changed, 'spec')} changed since approval`);
  if (d.approved) return line('define', d.approved === 1 ? 'spec approved' : `${d.approved} specs approved`, 'done');
  if (d.never) return line('define', d.never === 1 ? 'spec not approved' : `${d.never} specs unapproved`, 'attention');
  if (discussions) return line('define', plural(discussions, 'chapter'), 'idle', `${plural(discussions, 'chapter')} · no spec yet`);
  return line('define', 'not started', 'idle');
}

export function designLine(s: StageSummary): StageLine {
  const g = s.design;
  if (g.needsDesign) {
    return line('design', `${plural(g.needsDesign, 'item')} to design`, 'attention',
      `${plural(g.needsDesign, 'item')} to design${g.designed ? ` · ${g.designed} designed` : ''}`, { planFilter: 'design' });
  }
  if (g.documents.changed) return line('design', 'design changed', 'changed', 'The design changed since approval');
  if (g.documents.never) return line('design', 'design not approved', 'attention');
  if (g.designed) return line('design', `${plural(g.designed, 'item')} designed`, 'done');
  if (g.documents.approved) return line('design', 'design approved', 'done');
  return line('design', 'not started', 'idle');
}

/**
 * One fact in a fixed priority: building, then the technical design (changed since approval, waiting for approval, steps
 * that still need one), then Ready, then all done, then the item count; every count in the detail.
 */
export function planLine(s: StageSummary): StageLine {
  const b = s.plan.byStatus;
  const total = Object.entries(b).filter(([k]) => k !== 'dropped').reduce((n, [, v]) => n + v, 0);
  if (!total) return line('plan', 'no roadmap yet', 'idle');
  const building = (b.in_progress ?? 0) + (b.in_review ?? 0);
  const parts = [plural(total, 'item')];
  if (s.plan.ready) parts.push(`${s.plan.ready} Ready${s.plan.readyWaitingOnDependencies ? ` (${s.plan.readyWaitingOnDependencies} waiting on dependencies)` : ''}`);
  if (building) parts.push(`${building} building`);
  if (b.done) parts.push(`${b.done} done`);
  const tech = s.plan.documents;
  if (s.plan.needsTechDesign) parts.push(`${plural(s.plan.needsTechDesign, 'step')} need${s.plan.needsTechDesign === 1 ? 's' : ''} a technical design`);
  const detail = parts.join(' · ');
  if (building) return line('plan', `${building} building`, 'active', detail);
  if (tech.changed) return line('plan', 'tech design changed', 'changed', `The technical design changed since approval · ${detail}`);
  if (tech.never) return line('plan', 'tech doc unapproved', 'attention', `The technical design waits for your approval · ${detail}`);
  if (s.plan.needsTechDesign) return line('plan', `${s.plan.needsTechDesign} need tech design`, 'idle', detail);
  if (s.plan.ready) return line('plan', `${s.plan.ready} Ready`, 'idle', detail);
  if (b.done === total) return line('plan', total === 1 ? 'done' : `all ${total} done`, 'done', detail);
  return line('plan', plural(total, 'item'), 'idle', detail);
}

export function buildLine(s: StageSummary): StageLine {
  const b = s.build;
  const escalated = b.tickets.escalated ?? 0;
  const open = Object.entries(b.tickets).filter(([phase]) => !CLOSED_PHASES.has(phase)).reduce((n, [, v]) => n + v, 0);
  // What waits for the owner comes first, in a fixed order.
  if (b.mergesAwaitingOwner) return line('build', `${plural(b.mergesAwaitingOwner, 'merge')} to approve`, 'attention', `${plural(b.mergesAwaitingOwner, 'merge')} waiting for your approval`);
  if (escalated) return line('build', `${escalated} escalated`, 'attention', `${plural(escalated, 'ticket')} escalated to you`);
  if (!b.workMode) return line('build', 'off', 'idle', 'Work mode is off');
  if (b.runningAgents) return line('build', `${plural(b.runningAgents, 'agent')} active`, 'active', `${plural(b.runningAgents, 'agent')} active · ${plural(open, 'open ticket')}`);
  if (open) return line('build', plural(open, 'open ticket'), 'idle', `Work mode on · ${plural(open, 'open ticket')}`);
  return line('build', 'on · idle', 'idle', 'Work mode on · nothing running');
}

export function stageLines(s: StageSummary): StageLine[] { return [defineLine(s), designLine(s), planLine(s), buildLine(s)]; }
