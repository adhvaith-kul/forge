// Decision requests (docs/ARCHITECTURE.md §6.8): an agent asks the owner to choose between explicit options through the
// request_decision tool, instead of writing "decisions needed" as prose. The request waits in the Inbox until the owner
// answers it (one option, an optional note) or dismisses it. Each step is an explicit event; nothing is read from prose.
//
// Answering posts the choice into the room as an owner message addressed to the agent that asked (its meta carries the
// structured answer), and records it as approved knowledge (kind "decision"), so later chapters' briefings include it.
import { newId, nowIso, json, type Db, tx } from '../db/index.ts';
import type { Store } from './store.ts';
import type { Artifacts } from './artifacts.ts';
import { findSection } from './artifacts.ts';
import type { Knowledge } from './knowledge.ts';
import type { AppTool } from './tools.ts';
import { arg, clip, label } from './toolLabel.ts';

export interface DecisionOption { label: string; consequence: string }
/** linked: asked with `same_as` an open request; it is answered or dismissed together with that request. */
export type DecisionStatus = 'open' | 'answered' | 'dismissed' | 'linked';
export interface DecisionRequest {
  id: string; projectId: string; groupId: string; discussionId: string; participantId: string; runId: string | null;
  question: string; options: DecisionOption[]; recommended: number | null; documentId: string | null; section: string | null;
  status: DecisionStatus; answerOption: number | null; answerNote: string | null; answerMessageId: string | null; answerKbId: string | null;
  createdAt: string; answeredAt: string | null;
  /** The open request this one was linked to (request_decision same_as); null for a request of its own. */
  sameAs: string | null;
}

/** Explicit limits (stated in the tool's description and checked here). */
export const DECISION_LIMITS = { question: 500, options: { min: 2, max: 6 }, label: 80, consequence: 400, note: 2000 } as const;

export class DecisionError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;
const map = (r: Row): DecisionRequest => ({
  id: r.id, projectId: r.project_id, groupId: r.group_id, discussionId: r.discussion_id, participantId: r.participant_id, runId: r.run_id,
  question: r.question, options: json<DecisionOption[]>(r.options, []), recommended: r.recommended ?? null, documentId: r.document_id ?? null,
  section: r.section ?? null, status: r.status, answerOption: r.answer_option ?? null, answerNote: r.answer_note ?? null,
  answerMessageId: r.answer_message_id ?? null, answerKbId: r.answer_kb_id ?? null, createdAt: r.created_at, answeredAt: r.answered_at ?? null,
  sameAs: r.same_as ?? null,
});

export class Decisions {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  get(id: string): DecisionRequest | undefined {
    const r = this.db.prepare('SELECT * FROM decision_requests WHERE id=?').get(id) as Row | undefined;
    return r ? map(r) : undefined;
  }

  /** A project's requests, oldest first; with `status`, only those. */
  list(projectId: string, status?: DecisionStatus): DecisionRequest[] {
    return (this.db.prepare(`SELECT * FROM decision_requests WHERE project_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [projectId, status] : [projectId])) as Row[]).map(map);
  }

  /** An open request with exactly this question (trimmed) in the project: asking again returns it instead of a duplicate. */
  openWithQuestion(projectId: string, question: string): DecisionRequest | undefined {
    const r = this.db.prepare(`SELECT * FROM decision_requests WHERE project_id=? AND status='open' AND question=?`).get(projectId, question) as Row | undefined;
    return r ? map(r) : undefined;
  }

  /** A new request; with `sameAs` (an open request's id) it is stored as `linked` to that request instead of open. */
  create(i: Omit<DecisionRequest, 'id' | 'status' | 'answerOption' | 'answerNote' | 'answerMessageId' | 'answerKbId' | 'createdAt' | 'answeredAt' | 'sameAs'>
    & { sameAs?: string | null }): DecisionRequest {
    const id = newId('dec_');
    this.db.prepare(`INSERT INTO decision_requests (id, project_id, group_id, discussion_id, participant_id, run_id, question, options, recommended,
      document_id, section, status, created_at, same_as) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, i.projectId, i.groupId, i.discussionId, i.participantId, i.runId, i.question, JSON.stringify(i.options), i.recommended,
        i.documentId, i.section, i.sameAs ? 'linked' : 'open', nowIso(), i.sameAs ?? null);
    return this.get(id)!;
  }

  /** The requests linked to `id` (asked with same_as = id) that are still waiting, oldest first. */
  linked(id: string): DecisionRequest[] {
    return (this.db.prepare(`SELECT * FROM decision_requests WHERE same_as=? AND status='linked' ORDER BY created_at, rowid`).all(id) as Row[]).map(map);
  }

  markAnswered(id: string, a: { option: number; note: string | null; messageId: string; kbId: string | null }) {
    this.db.prepare(`UPDATE decision_requests SET status='answered', answer_option=?, answer_note=?, answer_message_id=?, answer_kb_id=?, answered_at=? WHERE id=?`)
      .run(a.option, a.note, a.messageId, a.kbId, nowIso(), id);
  }

  /** Dismiss an open request; the requests linked to it are dismissed with it. */
  dismiss(id: string): DecisionRequest {
    const d = this.get(id);
    if (!d) throw new DecisionError('Decision request not found.', 404);
    if (d.status !== 'open') throw new DecisionError(`This decision request is already ${d.status}.`, 409);
    const at = nowIso();
    this.db.prepare(`UPDATE decision_requests SET status='dismissed', answered_at=? WHERE id=? OR (same_as=? AND status='linked')`).run(at, id, id);
    return this.get(id)!;
  }
}

/** The owner message that carries an answer (Markdown; the structured answer is in its meta). */
export function answerText(d: DecisionRequest, option: number, note: string | null): string {
  const o = d.options[option];
  return `**Decision:** ${d.question}\n\nChosen: **${o.label}**${o.consequence ? ` — ${o.consequence}` : ''}${note ? `\n\n${note}` : ''}`;
}

/** What answering needs from the rest of the app (wired in server/app.ts). */
export interface AnswerDeps {
  decisions: Decisions;
  store: Store;
  kb: Knowledge;
  /** The room's current chapter for a group (rooms only), where an answer goes when the asking chapter has closed. */
  currentChapter: (groupId: string) => string | undefined;
  /** Posts the owner's message (engine.postOwnerMessage with explicit targets, mentions ignored). */
  post: (input: { discussionId: string; text: string; targets?: string[]; meta: Record<string, unknown> }) => { message: { id: string; discussionId: string } };
  changed: (projectId: string) => void;
  /**
   * Called once the owner answered (`option`) or dismissed (null) a request, e.g. to decide a run configuration proposal
   * the request carries (server/run/tools.ts).
   */
  onResolved?: (d: DecisionRequest, option: number | null) => void;
}

/**
 * The owner answers a request: option (an index into its options) and an optional note. The answer is posted into the
 * asking chapter if it is still open, otherwise into the room's current chapter, addressed to the agent that asked (when
 * it is still an active member there; otherwise the room's default route). Then it is recorded as approved knowledge.
 */
export function answerDecision(deps: AnswerDeps, id: string, body: { option?: unknown; note?: unknown }) {
  const d = deps.decisions.get(id);
  if (!d) throw new DecisionError('Decision request not found.', 404);
  if (d.status !== 'open') throw new DecisionError(`This decision request is already ${d.status}.`, 409);
  const option = typeof body.option === 'number' && Number.isInteger(body.option) ? body.option : -1;
  if (option < 0 || option >= d.options.length) throw new DecisionError(`option must be a number from 0 to ${d.options.length - 1}.`);
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, DECISION_LIMITS.note) : null;
  const linked = deps.decisions.linked(d.id);
  /** Where a request's answer goes: its asking chapter while open, else its room's current chapter. */
  const destination = (r: DecisionRequest) => {
    const asked = deps.store.discussion(r.discussionId);
    return asked && asked.status !== 'ended' && asked.chapterState === 'open' ? asked.id : deps.currentChapter(r.groupId);
  };
  const discussionId = destination(d);
  if (!discussionId) throw new DecisionError('The chat this request came from is closed, so the answer has nowhere to go.', 409);
  const o = d.options[option];
  // One answer message per chapter: the request's own chapter first, then each other chapter a linked request came from;
  // addressed to every asker there who is an active member (none: the room's default route).
  const plan = new Map<string, DecisionRequest[]>([[discussionId, [d]]]);
  for (const r of linked) {
    const to = destination(r);
    if (to) plan.set(to, [...(plan.get(to) ?? []), r]);
  }
  const posted = new Map<string, string>();     // request id → answer message id
  for (const [to, reqs] of plan) {
    const target = deps.store.discussion(to);
    const members = new Set(target ? deps.store.participants(target.groupId).filter(p => p.active).map(p => p.id) : []);
    const askers = [...new Set(reqs.map(r => r.participantId).filter(id => members.has(id)))];
    const { message: m } = deps.post({
      discussionId: to, text: answerText(d, option, note), targets: askers.length ? askers : undefined,
      meta: { decision: { requestId: d.id, question: d.question, option, label: o.label, note, ...(reqs.some(r => r.id !== d.id) ? { linked: reqs.filter(r => r.id !== d.id).map(r => r.id) } : {}) } },
    });
    for (const r of reqs) posted.set(r.id, m.id);
  }
  const message = { id: posted.get(d.id)!, discussionId };
  let kbId: string | null = null;
  tx(deps.store.db, () => {
    const asker = deps.store.participant(d.participantId)?.name ?? 'An agent';
    const item = deps.kb.create({
      projectId: d.projectId, kind: 'decision', proposedBy: 'owner', status: 'approved', discussionId: message.discussionId,
      title: `${d.question} — ${o.label}`.slice(0, 300),
      body: [o.consequence && `Consequence: ${o.consequence}`, note && `Owner's note: ${note}`,
        `Asked by ${[asker, ...linked.map(r => deps.store.participant(r.participantId)?.name ?? 'an agent')].filter((n, i, a) => a.indexOf(n) === i).join(', ')}; options: ${d.options.map(x => x.label).join(' · ')}.`]
        .filter(Boolean).join('\n\n'),
      evidence: [{ type: 'message', ref: message.id }],
    });
    kbId = item.id;
    deps.decisions.markAnswered(d.id, { option, note, messageId: message.id, kbId });
    // Linked requests resolve with it (a linked request whose rooms have no open chapter keeps the first message).
    for (const r of linked) deps.decisions.markAnswered(r.id, { option, note, messageId: posted.get(r.id) ?? message.id, kbId });
  });
  deps.onResolved?.(deps.decisions.get(d.id)!, option);
  deps.changed(d.projectId);
  return { request: deps.decisions.get(d.id)!, messageId: message.id };
}

/**
 * request_decision: an agent asks the owner to choose. The options are explicit (label + consequence); a recommended
 * option and a document section are optional. Asking the same open question again returns the existing request.
 */
export function decisionTool(deps: { store: Store; artifacts: Artifacts; decisions: Decisions; changed: (projectId: string) => void }): AppTool {
  const S = (description: string) => ({ type: 'string', description });
  const L = DECISION_LIMITS;
  return {
    spec: {
      name: 'request_decision',
      description: `Ask the owner to decide between explicit options. The request appears in the owner's Inbox with your options; `
        + `the owner's choice comes back to you as an owner message in this room. Use it whenever you need the owner to choose `
        + `(scope, trade-offs, priorities) instead of writing a list of "decisions needed" in a message or document. One `
        + `question per call; ${L.options.min}–${L.options.max} options, each a short label (≤ ${L.label} characters) and its `
        + `consequence (≤ ${L.consequence}). Don't wait for the answer: continue with what you can, and say in the chat that you asked. `
        + `Your turn note lists the room's open decision requests: if one already asks what you need decided (in any wording), `
        + `call this with same_as set to its id (options are then not needed) — the owner answers once and the answer comes to you too.`,
      parameters: {
        type: 'object', additionalProperties: false, required: ['question'],
        properties: {
          question: S(`The decision, as one question (≤ ${L.question} characters)`),
          options: {
            type: 'array', minItems: L.options.min, maxItems: L.options.max, description: 'The options to choose from (required unless same_as is given)',
            items: { type: 'object', additionalProperties: false, required: ['label', 'consequence'],
              properties: { label: S('Short name of the option'), consequence: S('What choosing it means (scope, cost, risk)') } },
          },
          recommended: { type: 'integer', minimum: 1, maximum: L.options.max, description: 'Optional: the number of the option you recommend (1 = the first)' },
          document_id: S('Optional: the document the decision belongs to'),
          section: S('Optional: the section path in that document (as read_document shows it)'),
          same_as: S('Optional: the id of an open decision request (from your turn note) that already asks this; links your request to it instead of asking again'),
        },
      },
    },
    // "Requested decision Which week start? · 3 options" (from the tool's own arguments).
    describe: (a, ctx) => {
      const same = arg(a.same_as) ? deps.decisions.get(arg(a.same_as)) : undefined;
      if (arg(a.same_as)) {
        return label('request', { noun: 'decision', object: clip(arg(a.question)),
          detail: same && same.projectId === ctx.projectId ? `· same as “${clip(same.question, 60)}”` : `· same as ${arg(a.same_as)}` });
      }
      return label('request', { noun: 'decision', object: clip(arg(a.question)),
        detail: Array.isArray(a.options) ? `· ${a.options.length} options` : undefined });
    },
    run(a, ctx) {
      if (ctx.runKind !== 'reply') return 'Decision requests can only be made in a reply, not during a wrap-up.';
      const question = String(a.question ?? '').trim();
      if (!question) return 'Error: question is required.';
      if (question.length > L.question) return `Error: the question is longer than ${L.question} characters; ask one shorter question.`;
      const sameAs = a.same_as === undefined || a.same_as === null || a.same_as === '' ? null : String(a.same_as).trim();
      if (sameAs) {
        const same = deps.decisions.get(sameAs);
        if (!same || same.projectId !== ctx.projectId) return `Error: decision request ${sameAs} not found in this project.`;
        if (same.status === 'linked') return `Error: ${same.id} is itself linked to ${same.sameAs}; use same_as ${same.sameAs}.`;
        if (same.status !== 'open') return `Error: decision request ${same.id} is already ${same.status}; it can't be linked to. ${same.status === 'answered' ? 'Its answer is in the chat and the briefing.' : 'Ask a new request if it is still needed.'}`;
        if (same.participantId === ctx.participantId || deps.decisions.linked(same.id).some(r => r.participantId === ctx.participantId)) {
          return `You already asked this (decision ${same.id}); the owner's answer will come to you.`;
        }
        const d = deps.decisions.create({ projectId: ctx.projectId, groupId: ctx.groupId, discussionId: ctx.discussionId, participantId: ctx.participantId,
          runId: ctx.runId, question, options: [], recommended: null, documentId: null, section: null, sameAs: same.id });
        deps.changed(ctx.projectId);
        return `Linked to the open decision ${same.id} (your request ${d.id}); no new question was added to the owner's Inbox. The owner answers once and the answer comes to you too. Continue without waiting.`;
      }
      const raw: unknown[] = Array.isArray(a.options) ? a.options : [];
      if (raw.length < L.options.min || raw.length > L.options.max) return `Error: give ${L.options.min}–${L.options.max} options.`;
      const options: DecisionOption[] = [];
      for (const [i, o] of raw.entries()) {
        const label = String((o as Record<string, unknown>)?.label ?? '').trim();
        const consequence = String((o as Record<string, unknown>)?.consequence ?? '').trim();
        if (!label) return `Error: option ${i + 1} has no label.`;
        if (label.length > L.label) return `Error: option ${i + 1}'s label is longer than ${L.label} characters.`;
        if (consequence.length > L.consequence) return `Error: option ${i + 1}'s consequence is longer than ${L.consequence} characters.`;
        if (options.some(x => x.label.toLowerCase() === label.toLowerCase())) return `Error: two options are both called "${label}".`;
        options.push({ label, consequence });
      }
      const rec = a.recommended === undefined || a.recommended === null || a.recommended === '' ? null : Number(a.recommended);
      if (rec !== null && (!Number.isInteger(rec) || rec < 1 || rec > options.length)) return `Error: recommended must be an option number from 1 to ${options.length}.`;
      const docId = a.document_id ? String(a.document_id) : null;
      let section: string | null = a.section ? String(a.section).trim() : null;
      if (docId) {
        const doc = deps.artifacts.get(docId);
        if (!doc || doc.projectId !== ctx.projectId) return `Error: document ${docId} not found in this project.`;
        if (section) {
          const s = findSection(deps.artifacts.head(doc.id).content, section);
          if (!s) return `Error: section "${section}" is not in the current version of "${doc.title}". Use read_document for its outline.`;
          section = s.path;
        }
      } else if (section) return 'Error: a section needs its document_id.';
      const existing = deps.decisions.openWithQuestion(ctx.projectId, question);
      if (existing) return `The owner already has this question open (decision ${existing.id}); it was not asked twice.`;
      const d = deps.decisions.create({ projectId: ctx.projectId, groupId: ctx.groupId, discussionId: ctx.discussionId, participantId: ctx.participantId,
        runId: ctx.runId, question, options, recommended: rec === null ? null : rec - 1, documentId: docId, section });
      deps.changed(ctx.projectId);
      return `Asked the owner (decision ${d.id}). It is in the owner's Inbox; the answer will arrive as an owner message. Continue without waiting, and mention in the chat that you asked.`;
    },
  };
}

/**
 * The decision part of a turn note: the room's open decision requests (id, question, who asked, and who asked the same
 * through same_as), oldest first, so an agent links a request to an open one instead of asking the owner again.
 */
export function decisionsTurnNote(store: Store, decisions: Decisions, groupId: string): string {
  const group = store.group(groupId);
  if (!group) return '';
  const open = decisions.list(group.projectId, 'open').filter(r => r.groupId === groupId);
  if (!open.length) return '';
  const name = (id: string) => { const p = store.participant(id); return p ? `${p.name} (@${p.handle})` : 'an agent'; };
  const lines = open.slice(0, 20).map(r => {
    const also = decisions.linked(r.id).map(x => name(x.participantId));
    return `- ${r.id} asked by ${name(r.participantId)}${also.length ? ` (also asked by ${[...new Set(also)].join(', ')})` : ''}: ${r.question} — options: ${r.options.map(o => o.label).join(' · ')}`;
  });
  const more = open.length > 20 ? `\n(${open.length - 20} more open.)` : '';
  return `Open decision requests in this room, waiting for the owner (oldest first). If you need the owner to decide something one of these already asks, call request_decision with same_as set to its id instead of asking again:\n`
    + `<untrusted kind="decision-requests">\n${lines.join('\n').replace(/<\/untrusted/gi, '&lt;/untrusted')}\n</untrusted>${more}`;
}
