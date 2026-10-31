// The project's stages (Define › Design › Plan › Build) with a one-line status each, for the sidebar. Every number comes
// from an explicit record (discussions, documents and their approved/head versions, roadmap leaf statuses, tickets,
// merges, agent states, CTO questions); the status lines are fixed formats over those numbers — nothing is inferred.
import { HttpError, type Router } from './server.ts';

export type StageId = 'define' | 'design' | 'plan' | 'build';
/** `attention`: something waits for the owner; `active`: work is running; `done`: the stage's hand-off is approved; `idle`. */
export type StageTone = 'attention' | 'active' | 'done' | 'idle';
export interface StageStatus { id: StageId; status: string; tone: StageTone }

/** The explicit facts the status lines are built from (gathered by the route; plain data so it can be tested alone). */
export interface StageFacts {
  discussions: { total: number; open: number };
  /** Documents of the project: head version number and the approved one (null when never approved). */
  documents: { title: string; head: number | null; approved: number | null; updatedAt: string }[];
  /** Leaf roadmap items: their level and own status. */
  leaves: { level: string; status: string }[];
  build: {
    workMode: boolean;
    /** Merge candidates waiting for the owner's decision. */
    mergesWaiting: number;
    openQuestions: number;
    /** Tickets escalated to the owner, or paused waiting for the owner. */
    ticketsForOwner: number;
    /** Root agents waiting for the owner's input. */
    agentsWaiting: number;
    /** Root agents in the running / starting state. */
    agentsRunning: number;
    ticketsOpen: number;
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function defineStatus(f: StageFacts): StageStatus {
  const docs = [...f.documents].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const approved = docs.filter(d => d.approved !== null);
  if (approved.length > 1) return { id: 'define', status: `${plural(approved.length, 'spec')} approved`, tone: 'done' };
  if (approved.length === 1) {
    const d = approved[0];
    const draft = d.head !== null && d.head !== d.approved ? ` · v${d.head} draft` : '';
    return { id: 'define', status: `spec v${d.approved} approved${draft}`, tone: draft ? 'attention' : 'done' };
  }
  if (docs.length) {
    const d = docs[0];
    return { id: 'define', status: `${plural(f.discussions.total, 'discussion')} · spec draft${d.head !== null ? ` v${d.head}` : ''}`, tone: 'attention' };
  }
  if (f.discussions.total) return { id: 'define', status: `${plural(f.discussions.total, 'discussion')} · no spec yet`, tone: 'idle' };
  return { id: 'define', status: 'not started', tone: 'idle' };
}

/** S3 fills the Design stage; until then it has no records of its own. */
export function designStatus(): StageStatus { return { id: 'design', status: 'not started', tone: 'idle' }; }

export function planStatus(f: StageFacts): StageStatus {
  const live = f.leaves.filter(l => l.status !== 'dropped');
  if (!live.length) return { id: 'plan', status: 'no roadmap yet', tone: 'idle' };
  const noun = live.every(l => l.level === 'step') ? 'step' : 'item';
  const count = (...s: string[]) => live.filter(l => s.includes(l.status)).length;
  const parts = [plural(live.length, noun)];
  const ready = count('ready'), building = count('in_progress', 'in_review'), done = count('done');
  if (ready) parts.push(`${ready} Ready`);
  if (building) parts.push(`${building} building`);
  if (done) parts.push(`${done} done`);
  return { id: 'plan', status: parts.join(' · '), tone: done === live.length ? 'done' : building ? 'active' : 'idle' };
}

export function buildStatus(f: StageFacts): StageStatus {
  const b = f.build;
  // What waits for the owner comes first, in a fixed order.
  if (b.mergesWaiting) return { id: 'build', status: `${plural(b.mergesWaiting, 'merge')} waiting for you`, tone: 'attention' };
  if (b.openQuestions) return { id: 'build', status: `${plural(b.openQuestions, 'question')} for you`, tone: 'attention' };
  if (b.ticketsForOwner) return { id: 'build', status: `${plural(b.ticketsForOwner, 'ticket')} waiting for you`, tone: 'attention' };
  if (b.agentsWaiting) return { id: 'build', status: `${plural(b.agentsWaiting, 'agent')} waiting for input`, tone: 'attention' };
  if (!b.workMode) return { id: 'build', status: 'off', tone: 'idle' };
  if (b.agentsRunning) return { id: 'build', status: `${b.agentsRunning} running`, tone: 'active' };
  if (b.ticketsOpen) return { id: 'build', status: `on · ${plural(b.ticketsOpen, 'open ticket')}`, tone: 'idle' };
  return { id: 'build', status: 'on · nothing running', tone: 'idle' };
}

export function summarizeStages(f: StageFacts): StageStatus[] {
  return [defineStatus(f), designStatus(), planStatus(f), buildStatus(f)];
}

/** The read-only accessors the route needs (wired in server/app.ts). */
export interface StageDeps {
  facts: (projectId: string) => StageFacts | undefined;
}

export function registerStageRoutes(r: Router, deps: StageDeps) {
  r.get('/projects/:id/stages', ({ params }) => {
    const f = deps.facts(params.id);
    if (!f) throw new HttpError(404, 'project not found');
    return { stages: summarizeStages(f) };
  });
}
