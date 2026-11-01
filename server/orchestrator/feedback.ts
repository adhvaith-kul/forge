// Build → Define feedback (docs/ORCHESTRATOR.md §2.2a). When Build cannot go on with a roadmap item, the problem goes
// back to where it can be fixed, through explicit records only:
//   - spec_issue_raise (the CTO): a message in the room that owns the document, a `message` link on the item, the item
//     blocked (reason spec_issue) and an Inbox question for the owner with the fixed resolution options;
//   - the owner's answer to any CTO question is saved as approved knowledge (kind decision), like room decision answers
//     (core/decisions.ts), so room agents read it in their briefings;
//   - an answer to a blocking question (or the owner's direct resolution) applies BLOCK_TRANSITIONS.resolve.
// Nothing here reads model prose: targets, documents, sections and resolutions are explicit arguments and option indexes.
import { tx, type Db } from '../db/index.ts';
import {
  BLOCK_OPTION_LABELS, BLOCK_RESOLUTIONS, BLOCK_TRANSITIONS, RoadmapError, blockQuestionIds, blockResolutionMissing,
  type BlockResolution, type Blocked, type Item, type Link, type RelaxKeep, type Roadmap, type Status,
} from '../core/roadmap.ts';
import { findSection, type Artifacts } from '../core/artifacts.ts';
import type { Knowledge } from '../core/knowledge.ts';
import type { MessageMeta } from '../core/store.ts';
import { ROOM_INFO, type RoomStage } from '../core/rooms.ts';
import { SPEC_GAP_TARGETS, type SpecGapTarget } from './contracts.ts';
import type { Ticket, Tickets } from './tickets.ts';
import { RECHECK_FROM } from './attempts.ts';
import type { CtoMemory, Question } from './cto/memory.ts';

/** Which room owns each target document (fixed): the spec → Define (Product), the design → Design, the tech design → Plan (Engineering). */
export const TARGET_STAGE: Record<SpecGapTarget, RoomStage> = { spec: 'define', design: 'design', tech: 'plan' };
const TARGET_NOUN: Record<SpecGapTarget, string> = { spec: 'spec', design: 'design', tech: 'technical design' };
/** Statuses an item may have when the CTO raises an issue on it: Build's (it never touches items before Ready). */
const RAISE_FROM = BLOCK_TRANSITIONS.block.spec_issue.from;

export class FeedbackError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export interface FeedbackDeps {
  db: Db;
  roadmap: Roadmap;
  tickets: Tickets;
  memory: CtoMemory;
  kb: Knowledge;
  artifacts: Artifacts;
  /** The open chapter of a stage's room (rooms.ts), opened if the room has none; undefined when the project has no such room. */
  roomChapter: (projectId: string, stage: RoomStage) => string | undefined;
  /** Posts the CTO's own message (a new thread) into a chapter: engine.postExternalMessage as the CTO. */
  postAsCto: (discussionId: string, text: string, meta: MessageMeta) => { id: string };
  /**
   * Posts an owner message into the open chapter of a stage's room, addressed to the room's lead (explicit target, a normal
   * model reply follows). Undefined when the project has no such room or it has no lead.
   */
  postToRoomLead: (projectId: string, stage: RoomStage, text: string, meta: MessageMeta) => { messageId: string; discussionId: string } | undefined;
  changed: (projectId: string, what: 'questions' | 'roadmap' | 'knowledge' | 'tickets') => void;
}

export interface SpecIssueArgs { itemId: string; target: SpecGapTarget; documentId: string; section?: string | null; text: string }
/** The ticket Relax kept and how (`recheck`, `continue` or `mergeable`). */
export interface Kept { ticketId: string; as: RelaxKeep }
export interface AnswerOutcome {
  knowledgeId: string; itemId: string | null; resolution: BlockResolution | null; cancelledTicket: string | null;
  /** Relax kept the item's ticket with its finished output: sent back through checks and review against the new criteria. */
  recheckedTicket: string | null;
  /** Relax kept the item's open ticket, and how (roadmap.ts BLOCK_TRANSITIONS `keep`); null when nothing was kept. */
  kept: Kept | null;
  /** Other open questions linked to the same block, closed as superseded by this answer. */
  superseded: string[];
  /** Clarify: what afterResolution posts to the room (outside the answer's transaction). */
  clarify: ClarifyPost | null;
}
/** The block a question belongs to, as the Inbox and the CTO view show it with the question (§2.2a). */
export interface QuestionBlock { itemId: string; itemTitle: string; reason: Blocked['reason']; target: Blocked['target'] | null; acceptance: string[]; questionIds: string[] }
/** The owner's clarification, to be posted to the room that owns the document (§2.2a). */
export interface ClarifyPost { projectId: string; itemId: string; itemTitle: string; blocked: Blocked; text: string; questionId: string | null }

export class Feedback {
  private readonly o: FeedbackDeps;
  constructor(o: FeedbackDeps) { this.o = o; }

  // ------------------------------------------------------------------------------------------- spec_issue_raise

  /**
   * Validates every argument against the item's actual links, then: posts the issue into the room that owns the
   * document (attributed to the CTO), links that message on the item, blocks the item (spec_issue) and asks the owner.
   */
  raiseSpecIssue(projectId: string, a: SpecIssueArgs): { item: Item; questionId: string; messageId: string; discussionId: string; section: string | null } {
    const { roadmap, tickets, memory, artifacts } = this.o;
    const item = roadmap.item(String(a.itemId ?? ''));
    if (!item || item.deletedAt || item.projectId !== projectId) throw new FeedbackError(`Roadmap item ${a.itemId} not found in this project.`, 404);
    if (!RAISE_FROM.includes(item.status)) throw new FeedbackError(`"${item.title}" is ${item.status.replace('_', ' ')}; spec issues are raised on items in Build (${RAISE_FROM.join(', ').replace(/_/g, ' ')}).`, 409);
    if (item.blocked) throw new FeedbackError(`"${item.title}" is already blocked (${item.blocked.reason.replace('_', ' ')}${item.blocked.questionId ? `, question ${item.blocked.questionId}` : ''}); wait for the owner's answer.`, 409);
    if (!SPEC_GAP_TARGETS.includes(a.target)) throw new FeedbackError(`target must be one of ${SPEC_GAP_TARGETS.join(', ')}.`);
    const text = String(a.text ?? '').trim();
    if (!text) throw new FeedbackError('text is required: the issue, and what Build needs to know.');
    if (text.length > 4000) throw new FeedbackError('text is limited to 4000 characters.');
    const links = item.links.filter(l => l.type === a.target);
    if (!links.length) throw new FeedbackError(`"${item.title}" has no ${a.target} link; its links are: ${describeLinks(item.links)}.`, 409);
    const link = links.find(l => l.ref === a.documentId);
    if (!link) throw new FeedbackError(`Document ${a.documentId} is not linked to "${item.title}" as ${a.target}; its ${a.target} links are: ${describeLinks(links)}.`, 409);
    const doc = artifacts.get(link.ref);
    if (!doc || doc.projectId !== projectId) throw new FeedbackError(`The linked ${TARGET_NOUN[a.target]} ${link.ref} no longer exists.`, 409);
    const section = this.resolveSection(doc.id, doc.title, link, a.section);
    const stage = TARGET_STAGE[a.target];
    const discussionId = this.o.roomChapter(projectId, stage);
    if (!discussionId) throw new FeedbackError(`The project has no ${stage} room to post the issue in.`, 409);

    const ticket = tickets.list(projectId).find(t => t.roadmapItemId === item.id && t.kind === 'step' && !['merged', 'cancelled'].includes(t.state.phase)) ?? null;
    const where = `${section ? `section "${section}" of ` : ''}the ${TARGET_NOUN[a.target]} "${doc.title}"`;
    const out = tx(this.o.db, () => {
      const q = memory.ask(projectId, {
        text: `The CTO raised an issue with ${where} while building "${item.title}" [${item.id}]${ticket ? ` (ticket ${ticket.id})` : ''}:\n\n${text}\n\n` +
          `It is posted in the ${ROOM_NAME(stage)} room. Until you answer, no new ticket is cut for this step.`,
        options: BLOCK_RESOLUTIONS.map(r => BLOCK_OPTION_LABELS[r]), blocksTickets: ticket ? [ticket.id] : [],
      });
      const msg = this.o.postAsCto(discussionId,
        `**Issue from Build** — roadmap step "${item.title}" [${item.id}], ${where}:\n\n${text}\n\n_The step is blocked until the owner answers (Inbox)._`,
        { cto: true, specIssue: { itemId: item.id, target: a.target, documentId: doc.id, section, questionId: q.id, ticketId: ticket?.id ?? null } });
      const actor = { kind: 'orchestrator' as const, runId: 'cto' };
      roadmap.addLink(item.id, actor, { type: 'message', ref: msg.id, note: `Issue raised by the CTO in the ${ROOM_NAME(stage)} room` }, 'Spec issue raised from Build');
      const blocked = roadmap.block(item.id, actor, { reason: 'spec_issue', ticketId: ticket?.id ?? null, questionId: q.id, messageId: msg.id,
        target: a.target, documentId: doc.id, section, detail: text });
      return { item: blocked, questionId: q.id, messageId: msg.id };
    });
    this.o.changed(projectId, 'questions');
    this.o.changed(projectId, 'roadmap');
    return { ...out, discussionId, section };
  }

  /**
   * The section must be the link's own section or one inside it (explicit path prefix "A > B"), and exist in the
   * document's current version. Omitted: the link's section (null when the link is to the whole document).
   */
  private resolveSection(documentId: string, title: string, link: Link, wanted: string | null | undefined): string | null {
    const md = this.o.artifacts.head(documentId).content;
    const linked = link.section ? findSection(md, link.section)?.path ?? link.section : null;
    if (wanted === undefined || wanted === null || !String(wanted).trim()) return linked;
    const s = findSection(md, String(wanted).trim());
    if (!s) throw new FeedbackError(`Section "${wanted}" is not in the current version of "${title}".`, 409);
    if (linked && s.path !== linked && !s.path.startsWith(`${linked} > `)) {
      throw new FeedbackError(`Section "${s.path}" is outside the item's linked section "${linked}" of "${title}".`, 409);
    }
    return s.path;
  }

  // ------------------------------------------------------------------------------------------- answers and resolutions

  /** The roadmap item a question blocks (its marker names the question, first or linked later), if any. */
  blockedItemFor(questionId: string): Item | undefined {
    const r = this.o.db.prepare(`SELECT id FROM roadmap_items WHERE deleted_at IS NULL AND blocked IS NOT NULL
      AND (json_extract(blocked, '$.questionId') = ? OR EXISTS (SELECT 1 FROM json_each(blocked, '$.questionIds') WHERE value = ?))`).get(questionId, questionId) as { id: string } | undefined;
    return r ? this.o.roadmap.item(r.id) : undefined;
  }

  /**
   * Checked before a question is marked answered: a blocking question needs one of its options, and that resolution's
   * needs (BLOCK_TRANSITIONS.resolve). Returns the resolution (null for a question that blocks nothing).
   */
  checkAnswer(q: Question, a: { option?: number; text?: string; acceptance?: unknown }): BlockResolution | null {
    if (!this.blockedItemFor(q.id)) return null;
    if (a.option === undefined || a.option === null || !Number.isInteger(a.option) || a.option < 0 || a.option >= BLOCK_RESOLUTIONS.length) {
      throw new FeedbackError(`This question blocks a roadmap item: choose one of its options (${BLOCK_RESOLUTIONS.map((r, i) => `${i} ${BLOCK_OPTION_LABELS[r]}`).join(', ')}).`);
    }
    const resolution = BLOCK_RESOLUTIONS[a.option];
    const missing = blockResolutionMissing({ resolution, text: a.text, acceptance: a.acceptance });
    if (missing) throw new FeedbackError(missing);
    return resolution;
  }

  /**
   * After the owner answered `q` (already marked answered, in the caller's transaction): the answer becomes approved
   * knowledge, and a blocking question's resolution is applied to its item.
   */
  answered(q: Question, extra: { acceptance?: string[] } = {}): AnswerOutcome {
    const item = this.blockedItemFor(q.id);
    const resolution = item && q.answerOption !== null ? BLOCK_RESOLUTIONS[q.answerOption] ?? null : null;
    const optionText = q.answerOption !== null ? q.options[q.answerOption] : null;
    const kb = this.o.kb.create({
      projectId: q.projectId, kind: 'decision', proposedBy: 'owner', status: 'approved', discussionId: null,
      title: `${firstLine(q.text)} — ${optionText ?? firstLine(q.answerText ?? '')}`.slice(0, 300),
      body: [
        optionText && `Answer: ${optionText}`,
        q.answerText && `Owner's note: ${q.answerText}`,
        resolution === 'relax' && extra.acceptance?.length && `New acceptance criteria:\n${extra.acceptance.map(c => `- ${c}`).join('\n')}`,
        item && `Roadmap item: "${item.title}" [${item.id}]`,
        `Asked by the CTO (question ${q.id})${q.options.length ? `; options: ${q.options.join(' · ')}` : ''}.`,
        `Question:\n${q.text}`,
      ].filter(Boolean).join('\n\n'),
      evidence: item?.blocked?.messageId ? [{ type: 'message', ref: item.blocked.messageId }] : [],
    });
    let cancelledTicket: string | null = null;
    let kept: Kept | null = null;
    let superseded: string[] = [];
    if (item && resolution) {
      ({ cancelled: cancelledTicket, kept } = this.applyResolution(item, { resolution, text: q.answerText, acceptance: extra.acceptance, knowledgeId: kb.id, questionId: q.id }));
      superseded = this.supersedeOthers(q.projectId, item.blocked!, q.id);
    }
    this.o.changed(q.projectId, 'knowledge');
    const clarify = item && resolution === 'clarify' && q.answerText
      ? { projectId: q.projectId, itemId: item.id, itemTitle: item.title, blocked: item.blocked!, text: q.answerText, questionId: q.id } : null;
    return { knowledgeId: kb.id, itemId: item?.id ?? null, resolution, cancelledTicket, recheckedTicket: rechecked(kept), kept, superseded, clarify };
  }

  /**
   * What the owner's answer form needs about the block a question belongs to: the item, why it is blocked, and its current
   * acceptance criteria (Relax replaces them with the edited list). Undefined for a question that blocks nothing.
   */
  questionBlock(questionId: string): QuestionBlock | undefined {
    const item = this.blockedItemFor(questionId);
    if (!item?.blocked) return undefined;
    return { itemId: item.id, itemTitle: item.title, reason: item.blocked.reason, target: item.blocked.target ?? null, acceptance: item.acceptance,
      questionIds: blockQuestionIds(item.blocked) };
  }

  /** The block's first open linked question (answering it resolves the block), if any. */
  openQuestionOf(blocked: Blocked): Question | undefined {
    for (const id of blockQuestionIds(blocked)) { const q = this.o.memory.question(id); if (q?.status === 'open') return q; }
    return undefined;
  }

  /** The block is resolved: its other open questions are closed as superseded by the one that resolved it. */
  private supersedeOthers(projectId: string, blocked: Blocked, by: string): string[] {
    const out: string[] = [];
    for (const id of blockQuestionIds(blocked)) if (id !== by && this.o.memory.supersede(id, by)) out.push(id);
    if (out.length) this.o.changed(projectId, 'questions');
    return out;
  }

  /**
   * After a resolution is recorded (outside its transaction): Clarify posts the owner's answer as an owner message into the
   * room that owns the block's document, addressed to its lead so it updates the document, and links that message on the
   * item. Which room (fixed): a spec issue's target (spec → Product, design → Design, tech → Engineering); otherwise the
   * Product room when the item links a spec, else the Engineering room. Returns the message, or null (nothing to post, or
   * the project has no such room; the resolution stands either way).
   */
  afterResolution(o: { clarify: ClarifyPost | null }): { messageId: string; room: string } | null {
    const c = o.clarify;
    if (!c) return null;
    const item = this.o.roadmap.item(c.itemId);
    if (!item) return null;
    const b = c.blocked;
    const specLink = item.links.find(l => l.type === 'spec');
    const target: SpecGapTarget | null = b.reason === 'spec_issue' && b.target ? b.target : specLink ? 'spec' : null;
    const stage: RoomStage = target ? TARGET_STAGE[target] : 'plan';
    const docId = b.reason === 'spec_issue' && b.documentId ? b.documentId : target ? item.links.find(l => l.type === target)?.ref ?? null : null;
    const section = b.reason === 'spec_issue' ? b.section ?? null : target ? item.links.find(l => l.type === target)?.section ?? null : null;
    const doc = docId ? this.o.artifacts.get(docId) : undefined;
    const why = b.reason === 'spec_issue' ? `the issue raised from Build: ${b.detail}` : `Build stopped (${b.reason.replace('_', ' ')}): ${b.detail}`;
    const text = `The owner clarified the requirement for roadmap step "${item.title}" [${item.id}], after ${why}\n\n` +
      `**Clarification:** ${c.text}\n\n` +
      (doc ? `Please update the ${TARGET_NOUN[target!]} "${doc.title}"${section ? ` › ${section}` : ''} to reflect it.` : 'Please update the step\'s documents to reflect it.') +
      ' The step is back in Specified and goes through the gates again.';
    const posted = this.o.postToRoomLead(c.projectId, stage, text,
      { clarification: { itemId: item.id, questionId: c.questionId, target, documentId: doc?.id ?? null, section } });
    if (!posted) return null;
    this.o.roadmap.addLink(item.id, { kind: 'owner' }, { type: 'message', ref: posted.messageId, note: `The owner's clarification in the ${ROOM_NAME(stage)} room` }, 'Clarification posted to the room');
    this.o.changed(c.projectId, 'roadmap');
    return { messageId: posted.messageId, room: ROOM_NAME(stage) };
  }

  /**
   * The owner resolves a block directly (a block without a question, e.g. a cancelled ticket). A block with an open
   * question is resolved by answering it (the caller routes it there), so the question never stays open alone.
   */
  resolveDirect(itemId: string, body: { resolution: unknown; text?: string | null; acceptance?: unknown }): { item: Item; cancelledTicket: string | null; recheckedTicket: string | null; kept: Kept | null; roomMessageId: string | null } {
    const item = this.o.roadmap.item(itemId);
    if (!item || item.deletedAt) throw new FeedbackError('Roadmap item not found.', 404);
    if (!item.blocked) throw new FeedbackError(`"${item.title}" is not blocked.`, 409);
    const open = this.openQuestionOf(item.blocked);
    if (open) throw new FeedbackError(`"${item.title}" is resolved by answering its open question ${open.id}.`, 409);
    const missing = blockResolutionMissing(body);
    if (missing) throw new FeedbackError(missing);
    const acceptance = Array.isArray(body.acceptance) ? body.acceptance.map(String) : undefined;
    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : null;
    const resolution = body.resolution as BlockResolution;
    const out = tx(this.o.db, () => {
      let knowledgeId: string | null = null;
      if (text || resolution === 'relax') {
        knowledgeId = this.o.kb.create({
          projectId: item.projectId, kind: 'decision', proposedBy: 'owner', status: 'approved', discussionId: null,
          title: `"${item.title}" was blocked (${item.blocked!.reason.replace('_', ' ')}) — ${BLOCK_OPTION_LABELS[resolution]}`.slice(0, 300),
          body: [text && `Owner's note: ${text}`, acceptance?.length && `New acceptance criteria:\n${acceptance.map(c => `- ${c}`).join('\n')}`,
            `Blocked: ${item.blocked!.detail}`].filter(Boolean).join('\n\n'),
        }).id;
      }
      return this.applyResolution(item, { resolution, text, acceptance, knowledgeId, questionId: null });
    });
    const posted = resolution === 'clarify' && text
      ? this.afterResolution({ clarify: { projectId: item.projectId, itemId: item.id, itemTitle: item.title, blocked: item.blocked, text, questionId: null } }) : null;
    this.o.changed(item.projectId, 'roadmap');
    return { item: this.o.roadmap.item(item.id)!, cancelledTicket: out.cancelled, recheckedTicket: rechecked(out.kept), kept: out.kept, roomMessageId: posted?.messageId ?? null };
  }

  /**
   * BLOCK_TRANSITIONS.resolve: the roadmap part first (status, acceptance, knowledge link, marker cleared), then the item's
   * open step tickets. A row with `keep` (Relax) keeps the one ticket relaxKeep names — `recheck` sends its finished output
   * back through checks and review, `continue` and `mergeable` leave it as it is — and the item takes `keep[how]` (null:
   * the ticket's own status). Any other open ticket is cancelled when the row says so. The roadmap moved first, so the
   * cancel does not block it again.
   */
  private applyResolution(item: Item, r: { resolution: BlockResolution; text?: string | null; acceptance?: string[]; knowledgeId: string | null; questionId: string | null }): { cancelled: string | null; kept: Kept | null } {
    const rule = BLOCK_TRANSITIONS.resolve[r.resolution];
    const open = this.o.tickets.list(item.projectId).filter(t => t.roadmapItemId === item.id && t.kind === 'step' && !['merged', 'cancelled'].includes(t.state.phase));
    let keep: { t: Ticket; as: RelaxKeep } | undefined;
    if (rule.keep) for (const t of open) { const as = this.relaxKeep(t); if (as) { keep = { t, as }; break; } }
    const status: Status | null = keep ? rule.keep![keep.as] ?? (keep.t.state.reachedReview ? 'in_review' : 'in_progress') : null;
    try {
      this.o.roadmap.resolveBlock(item.id, { ...r, kept: keep && status ? { ticketId: keep.t.id, as: keep.as, status } : null });
    } catch (e) { if (e instanceof RoadmapError) throw new FeedbackError(e.message, e.status); throw e; }
    let cancelled: string | null = null;
    for (const t of open) {
      if (t === keep?.t) continue;
      const cancel = rule.cancelTicket === 'any' || rule.cancelTicket === 'without_output' || t.state.phase === 'escalated';
      if (cancel) { this.o.tickets.apply(t.id, { type: 'cancel' }, 'owner'); cancelled = t.id; }
    }
    if (keep?.as === 'recheck') this.o.tickets.apply(keep.t.id, { type: 'recheck' }, 'owner');
    if (cancelled || keep) this.o.changed(item.projectId, 'tickets');
    this.o.changed(item.projectId, 'roadmap');
    return { cancelled, kept: keep ? { ticketId: keep.t.id, as: keep.as } : null };
  }

  /**
   * How Relax keeps an open ticket (owner decisions 2026-11-01), by explicit fields only; null = not kept (cancelled):
   *   mergeable  awaiting merge (every reviewer approved its output): it stays mergeable as it is;
   *   continue   a worker producing a later output — rework after findings (output > 1) or attempt 2 — paused or not;
   *   recheck    a finished output (hasFinishedOutput) in any other phase past the worker.
   * Not started, or a worker producing attempt 1's first output: not kept.
   */
  relaxKeep(t: Ticket): RelaxKeep | null {
    const s = t.state;
    if (s.phase === 'awaiting_merge') return 'mergeable';
    if (s.phase === 'working') return s.output > 1 || s.attempt > 1 ? 'continue' : null;
    return this.hasFinishedOutput(t) ? 'recheck' : null;
  }

  /**
   * Explicit: the ticket's current output (its attempt and output counters) is recorded, and the ticket is past its worker
   * (attempts.ts RECHECK_FROM: checking, reviewing, awaiting merge, escalated, CTO revision — paused or not).
   */
  hasFinishedOutput(t: Ticket): boolean {
    if (!RECHECK_FROM.includes(t.state.phase) || t.state.output < 1) return false;
    return !!this.o.db.prepare('SELECT 1 FROM ticket_outputs WHERE ticket_id=? AND attempt=? AND output=?').get(t.id, t.state.attempt, t.state.output);
  }
}

/** The ticket Relax sent back through checks and review (the older field, kept for the CTO's events and the API). */
const rechecked = (k: Kept | null) => k?.as === 'recheck' ? k.ticketId : null;

const ROOM_NAME = (stage: RoomStage) => ROOM_INFO[stage].name;
const firstLine = (s: string) => s.split('\n').find(l => l.trim())?.trim() ?? '';
const describeLinks = (links: Link[]) => links.length ? links.map(l => `${l.type} ${l.ref}${l.section ? ` › ${l.section}` : ''}`).join('; ') : 'none';
