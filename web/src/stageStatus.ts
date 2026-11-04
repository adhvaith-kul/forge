// The one-line status of each stage in the sidebar, as fixed formats over the explicit counts the server reports
// (GET /projects/:id/stages, server/http/api-stage-summary.ts). Pure — tested in test/stages.test.ts. Nothing inferred.

/** The four setup steps (docs/DESIGN.md → Sidebar → Setup): spec approved, design approved, a roadmap step Ready (or past it), Work mode on. */
export interface SetupState { spec: boolean; design: boolean; ready: boolean; work: boolean; dismissed: boolean }
/** Explicit counts per product stage (GET /projects/:id/stages, server/http/api-stage-summary.ts). */
export interface StageSummary {
  define: { documents: { approved: number; changed: number; never: number }; discussions: { active: number; ended: number }; items: number };
  design: { needsDesign: number; designed: number; documents: { approved: number; changed: number; never: number } };
  /** needsTechDesign: steps flagged as needing a technical design and not Ready yet; documents: the technical design documents. */
  /** toMarkReady: steps the owner can mark Ready now; blocked: steps with a block marker (Build stopped on them; the header chip's count). */
  plan: { byStatus: Record<string, number>; ready: number; readyWaitingOnDependencies: number; needsTechDesign: number; documents: { approved: number; changed: number; never: number };
    toMarkReady?: number; blocked?: number };
  build: { tickets: Record<string, number>; mergesAwaitingOwner: number; runningAgents: number; workMode: boolean };
  /** The setup checklist (Sidebar): each step's done state from explicit records, and whether it is gone for good. */
  setup?: SetupState;
}

export type StageId = 'define' | 'design' | 'plan' | 'build';
/**
 * `attention`: something in this stage waits for the owner (the Inbox's count for the stage; amber "n to you");
 * `active`: work is going on; `done`: the stage's hand-off is approved; `idle`: any other neutral fact.
 */
export type StageTone = 'attention' | 'active' | 'done' | 'idle';
/**
 * `status`: one fact, at most STATUS_MAX characters, so it never truncates beside the stage name in the sidebar;
 * `detail`: the rest, for the tooltip.
 */
export interface StageLine { id: StageId; status: string; detail: string; tone: StageTone; toYou: number }
/** The longest status (counts up to 99): it fits the sidebar beside "4 Build". */
export const STATUS_MAX = 20;
/** Items waiting for the owner per stage (GET /projects/:id/inbox → counts; server/http/api-inbox.ts). */
export type StageCounts = Record<StageId, number>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Ticket phases that are finished (server/orchestrator/tickets.ts); every other phase is open. */
const CLOSED_PHASES = new Set(['merged', 'cancelled']);
const line = (id: StageId, status: string, tone: StageTone, detail = status): StageLine => ({ id, status, detail, tone, toYou: 0 });

/**
 * The one rule (docs/DESIGN.md → Sidebar): if anything in the stage waits for the owner, the status is the amber count
 * "n to you" (the Inbox's explicit count); otherwise the stage's neutral fact. The fact stays in the tooltip.
 */
export function withInbox(fact: StageLine, toYou: number): StageLine {
  if (!toYou) return fact;
  return { ...fact, status: `${toYou} to you`, tone: 'attention', toYou, detail: `${plural(toYou, 'item')} in the Inbox · ${fact.detail}` };
}

/** Define: any spec not approved at its head (a draft, or changed since approval) wins over "approved". */
export function defineLine(s: StageSummary): StageLine {
  const d = s.define.documents;
  const discussions = s.define.discussions.active + s.define.discussions.ended;
  const drafts = d.changed + d.never;
  if (drafts) {
    const what = d.changed && !d.never ? 'changed since approval' : 'not approved yet';
    return line('define', drafts === 1 ? 'spec draft' : `${drafts} spec drafts`, 'idle', `${plural(drafts, 'spec')} ${what}`);
  }
  if (d.approved) return line('define', d.approved === 1 ? 'spec approved' : `${d.approved} specs approved`, 'done');
  if (discussions) return line('define', plural(discussions, 'chapter'), 'idle', `${plural(discussions, 'chapter')} · no spec yet`);
  return line('define', 'not started', 'idle');
}

export function designLine(s: StageSummary): StageLine {
  const g = s.design;
  if (g.needsDesign) {
    return line('design', `${g.needsDesign} to design`, 'idle',
      `${plural(g.needsDesign, 'roadmap item')} with a UI to design${g.designed ? ` · ${g.designed} designed` : ''}`);
  }
  if (g.documents.changed || g.documents.never) return line('design', 'design draft', 'idle', g.documents.changed ? 'The design changed since approval' : 'The design is not approved yet');
  if (g.designed) return line('design', `${plural(g.designed, 'item')} designed`, 'done');
  if (g.documents.approved) return line('design', 'design approved', 'done');
  return line('design', 'not started', 'idle');
}

/**
 * Plan's own fact, in a fixed priority: steps to mark Ready (a neutral fact like every stage's — only the Inbox's count
 * is amber, G13; marking Ready is not an Inbox item), then blocked steps, then
 * building, then the technical design (a draft; steps that still need one), then Ready, then all done, then the item
 * count; every count in the detail. (Anything in the Inbox for Plan still wins: "n to you", see withInbox.)
 */
export function planLine(s: StageSummary): StageLine {
  const b = s.plan.byStatus;
  const total = Object.entries(b).filter(([k]) => k !== 'dropped').reduce((n, [, v]) => n + v, 0);
  if (!total) return line('plan', 'no roadmap yet', 'idle');
  const building = (b.in_progress ?? 0) + (b.in_review ?? 0);
  const toMark = s.plan.toMarkReady ?? 0;
  const blocked = s.plan.blocked ?? 0;
  const parts = [plural(total, 'item')];
  if (toMark) parts.push(`${toMark} to mark Ready`);
  if (blocked) parts.push(`${blocked} blocked`);
  if (s.plan.ready) parts.push(`${s.plan.ready} Ready${s.plan.readyWaitingOnDependencies ? ` (${s.plan.readyWaitingOnDependencies} waiting on dependencies)` : ''}`);
  if (building) parts.push(`${building} building`);
  if (b.done) parts.push(`${b.done} done`);
  const tech = s.plan.documents;
  if (s.plan.needsTechDesign) parts.push(`${plural(s.plan.needsTechDesign, 'step')} need${s.plan.needsTechDesign === 1 ? 's' : ''} a technical design`);
  const detail = parts.join(' · ');
  if (toMark) return line('plan', `${toMark} to mark Ready`, 'idle', detail);
  if (blocked) return line('plan', `${blocked} blocked`, 'idle', detail);
  if (building) return line('plan', `${building} building`, 'active', detail);
  if (tech.changed || tech.never) return line('plan', 'tech design draft', 'idle', `The technical design is not approved at its latest version · ${detail}`);
  if (s.plan.needsTechDesign) return line('plan', `${s.plan.needsTechDesign} need tech design`, 'idle', detail);
  if (s.plan.ready) return line('plan', `${s.plan.ready} Ready`, 'idle', detail);
  if (b.done === total) return line('plan', total === 1 ? 'done' : `all ${total} done`, 'done', detail);
  return line('plan', plural(total, 'item'), 'idle', detail);
}

export function buildLine(s: StageSummary): StageLine {
  const b = s.build;
  const open = Object.entries(b.tickets).filter(([phase]) => !CLOSED_PHASES.has(phase)).reduce((n, [, v]) => n + v, 0);
  if (!b.workMode) return line('build', 'off', 'idle', 'Work mode is off');
  if (b.runningAgents) return line('build', `${plural(b.runningAgents, 'agent')} active`, 'active', `${plural(b.runningAgents, 'agent')} active · ${plural(open, 'open ticket')}`);
  if (open) return line('build', plural(open, 'open ticket'), 'idle', `Work mode on · ${plural(open, 'open ticket')}`);
  return line('build', 'on · idle', 'idle', 'Work mode on · nothing running');
}

/** The four stage lines; with the Inbox's per-stage counts, a stage where anything waits shows "n to you". */
export function stageLines(s: StageSummary, toYou?: StageCounts | null): StageLine[] {
  return [defineLine(s), designLine(s), planLine(s), buildLine(s)].map(l => withInbox(l, toYou?.[l.id] ?? 0));
}
