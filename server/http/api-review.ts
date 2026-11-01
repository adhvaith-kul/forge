// Phase 2: one review listing (D1) and an atomic Finish (C2).
import { HttpError, type Router } from './server.ts';
import type { KnowledgeDeps } from './api-knowledge.ts';
import type { Engine } from '../core/engine.ts';
import type { CtoMemory } from '../orchestrator/cto/memory.ts';
import { tx } from '../db/index.ts';

export interface ReviewDeps extends KnowledgeDeps { engine: Engine; ctoMemory?: CtoMemory; merges?: (projectId: string) => unknown[] }

/** Everything awaiting the owner's approval in a project (optionally one discussion). Explicit states only. */
export function reviewItems(deps: ReviewDeps, projectId: string, discussionId?: string) {
  const { store, artifacts, kb } = deps;
  const topics = new Map((store.db.prepare(`SELECT d.id, d.topic FROM discussions d JOIN groups g ON g.id = d.group_id WHERE g.project_id=?`)
    .all(projectId) as { id: string; topic: string }[]).map(r => [r.id, r.topic]));
  const knowledge = kb.list(projectId, { status: ['proposed'] })
    .filter(i => !discussionId || i.discussionId === discussionId)
    .map(i => ({ ...i, discussionTopic: i.discussionId ? topics.get(i.discussionId) ?? null : null }));
  const documents = artifacts.list(projectId)
    .filter(a => !discussionId || a.discussionId === discussionId)
    .filter(a => a.headVersionId && a.headVersionId !== a.approvedVersionId)
    .map(a => {
      const head = artifacts.version(a.headVersionId!)!;
      const approved = a.approvedVersionId ? artifacts.version(a.approvedVersionId)! : null;
      return {
        document: { id: a.id, title: a.title, discussionId: a.discussionId, discussionTopic: a.discussionId ? topics.get(a.discussionId) ?? null : null },
        head: { id: head.id, number: head.number, note: head.note, authorKind: head.authorKind, participantId: head.participantId, createdAt: head.createdAt },
        approved: approved ? { id: approved.id, number: approved.number } : null,
      };
    });
  // The CTO's open questions are project-wide (not tied to a discussion); answered with POST /cto/questions/:id/answer.
  const questions = discussionId || !deps.ctoMemory ? [] : deps.ctoMemory.questions(projectId, 'open');
  // Approved changes waiting for the owner's merge decision, with the policy's reasons (orchestrator O3).
  const merges = discussionId || !deps.merges ? [] : deps.merges(projectId);
  return { knowledge, documents, questions, merges, count: knowledge.length + documents.length + questions.length + merges.length };
}

export function registerReviewRoutes(r: Router, deps: ReviewDeps) {
  const { store, artifacts, kb, bus, engine } = deps;

  r.get('/projects/:id/review', ({ params, query }) => {
    if (!store.project(params.id)) throw new HttpError(404, 'Project not found.');
    return reviewItems(deps, params.id, query.get('discussion') ?? undefined);
  });

  /**
   * Finish (Wrap up) = the owner's selections from the review sheet are applied together. In a room it applies to the
   * current chapter and ends nothing: chapters end only by New topic / Close chapter (docs/ARCHITECTURE.md §6.7).
   * The wrap-up synthesis itself is requested beforehand with POST /discussions/:id/wrap (the sheet shows it).
   */
  r.post('/discussions/:id/finish', async ({ params, body }) => {
    const d = store.discussion(params.id);
    if (!d) throw new HttpError(404, 'Chapter not found.');
    if (d.status === 'ended') throw new HttpError(409, 'This chapter is already closed.');
    const projectId = store.group(d.groupId)!.projectId;
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 500) : []);
    const approve = ids(body.approveKnowledge);
    const reject = ids(body.rejectKnowledge);
    const versionId = typeof body.approveVersionId === 'string' ? body.approveVersionId : null;
    if (versionId) {
      const v = artifacts.version(versionId);
      const a = v && artifacts.get(v.artifactId);
      if (!v || !a || a.discussionId !== d.id) throw new HttpError(400, 'approveVersionId must be a version of this discussion\'s document');
    }
    for (const id of [...approve, ...reject]) {
      const i = kb.get(id);
      if (!i || i.projectId !== projectId) throw new HttpError(400, `Knowledge item ${id} is not in this project`);
    }
    tx(store.db, () => {
      if (approve.length) kb.setStatusMany(projectId, approve, 'approved');
      if (reject.length) kb.setStatusMany(projectId, reject, 'rejected');
      if (versionId) artifacts.approveVersion(versionId);
    });
    if (approve.length || reject.length) bus.emit({ type: 'kb.updated', projectId });
    if (versionId) bus.emit({ type: 'artifact.updated', projectId, artifactId: artifacts.version(versionId)!.artifactId, discussionId: d.id });
    void engine;
    return { discussion: store.discussion(d.id), remaining: reviewItems(deps, projectId, d.id).count };
  });
}
