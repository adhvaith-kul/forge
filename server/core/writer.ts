// Single writer per document (docs/ARCHITECTURE.md §6.8a). A room's document has exactly one writer: the room's lead
// (group.synthesizerId, an active member of that room). Only the writer calls edit_document / create_document and
// decides on proposals (accept_proposal / reject_proposal); everyone else — other members, guests from other rooms,
// agents of other rooms — proposes with propose_edit. The owner's own edits and decisions are unaffected.
// Everything here is explicit: ids and statuses from the database, never text interpretation.
import type { Store, Group, Participant } from './store.ts';
import type { Artifact, Artifacts, Proposal } from './artifacts.ts';

export type Writer = { writer: Participant; group: Group } | { writer: null; group: Group | null; reason: string };

/** The writer of a room (group): its lead, if that lead is an active member. */
export function roomWriter(store: Store, groupId: string | null): Writer {
  const group = groupId ? store.group(groupId) ?? null : null;
  if (!group) return { writer: null, group: null, reason: 'This document belongs to no room, so it has no writer; only the owner edits it directly.' };
  const lead = group.synthesizerId ? store.participant(group.synthesizerId) : undefined;
  if (!lead || !lead.active || lead.groupId !== group.id) {
    return { writer: null, group, reason: `The ${group.name} room has no lead, so its document has no writer; only the owner edits it directly until the owner chooses a lead.` };
  }
  return { writer: lead, group };
}

/** The writer of a document: the lead of the room it belongs to (its group, else its discussion's group). */
export function documentWriter(store: Store, doc: Artifact): Writer {
  const groupId = doc.groupId ?? (doc.discussionId ? store.discussion(doc.discussionId)?.groupId ?? null : null);
  return roomWriter(store, groupId);
}

export const isWriter = (w: Writer, participantId: string) => !!w.writer && w.writer.id === participantId;

const who = (p: Participant) => `${p.name} (@${p.handle})`;

/** The refusal a non-writer gets from edit_document / create_document / accept_proposal / reject_proposal. */
export function notWriterMessage(w: Writer, what: string): string {
  if (!w.writer) return `Refused: ${w.reason} Use propose_edit instead; the owner decides.`;
  return `Refused: only the writer may ${what}. ${who(w.writer)}, the lead of the ${w.group.name} room, is the only writer of its document. `
    + `Use propose_edit (document_id, section and base_hash from read_document, new_markdown, rationale); ${w.writer.name} will accept or reject it.`;
}

const PROPOSAL_TEXT_MAX = 8000;
const PENDING_SHOWN = 10;
const OWN_SHOWN = 5;

function quote(text: string) {
  return text.length > PROPOSAL_TEXT_MAX ? `${text.slice(0, PROPOSAL_TEXT_MAX)}\n…(cut at ${PROPOSAL_TEXT_MAX} characters)` : text;
}

/** Wrap agent-authored content so models treat it as data (same framing as tools.ts `untrusted`). */
const untrusted = (kind: string, body: string) =>
  `<untrusted kind="${kind}">\n${body.replace(/<\/untrusted/gi, '&lt;/untrusted')}\n</untrusted>`;

/**
 * The document part of a participant's turn note:
 * - the room's document line (exists / version / state) and who its writer is;
 * - for the writer: the pending proposals on it, in full (oldest first), to decide with accept_proposal / reject_proposal;
 * - for anyone who has proposed: the statuses of their own most recent proposals (the explicit record of rejections,
 *   stale proposals and acceptances);
 * - for the writer: the owner's open notes on the document's sections (`notesLine`, sectionNotes.ts notesContext), to
 *   resolve with resolve_note.
 */
export function documentTurnNote(store: Store, artifacts: Artifacts, discussionId: string, participantId: string,
  notesLine?: (doc: Artifact) => string): string {
  const out: string[] = [];
  const doc = artifacts.forDiscussion(discussionId);
  const discussion = store.discussion(discussionId);
  if (!doc) {
    const w = roomWriter(store, discussion?.groupId ?? null);
    out.push(w.writer
      ? (w.writer.id === participantId
        ? 'Room document: none yet. You are its writer: create it with create_document when you produce a spec, design or technical design.'
        : `Room document: none yet. Only ${who(w.writer)}, the room's lead, creates and edits it.`)
      : `Room document: none yet. ${w.reason}`);
  } else {
    const head = artifacts.version(doc.headVersionId!)!;
    const approved = doc.approvedVersionId ? artifacts.version(doc.approvedVersionId) : undefined;
    const state = approved ? (approved.id === head.id ? 'approved' : `draft; v${approved.number} approved`) : 'draft, never approved';
    const w = documentWriter(store, doc);
    const line = `Room document: "${doc.title}" [${doc.id}], v${head.number} (${state}).`;
    if (w.writer && w.writer.id === participantId) {
      out.push(`${line} You are its writer: edit it with read_document + edit_document, and decide on the others' proposals.`);
      const pending = [...artifacts.proposals(doc.id, 'pending')].reverse();
      if (pending.length) out.push(pendingBlock(store, artifacts, doc, pending));
      const notes = notesLine?.(doc);
      if (notes) out.push(notes);
    } else {
      out.push(`${line} ${w.writer ? `Its writer is ${who(w.writer)}; you do not edit it.` : w.reason} To change it, read_document and propose_edit.`);
    }
  }
  const own = artifacts.proposalsBy(participantId, OWN_SHOWN);
  if (own.length) out.push(ownBlock(store, artifacts, own));
  return out.join('\n\n');
}

function pendingBlock(store: Store, artifacts: Artifacts, doc: Artifact, pending: Proposal[]): string {
  const items = pending.slice(0, PENDING_SHOWN).map(p => {
    const by = p.participantId ? store.participant(p.participantId) : undefined;
    const applies = artifacts.proposalApplies(p);
    return [
      `### Proposal ${p.id} from ${by ? who(by) : 'unknown participant'}`,
      `Section: "${p.sectionPath || '(whole document)'}" (base hash ${p.baseHash}${applies ? ', still current' : '; the section changed since, so accepting it will mark it stale'})`,
      `Rationale: ${p.rationale || '(none given)'}`,
      'Proposed text:',
      quote(p.newText),
    ].join('\n');
  });
  const more = pending.length > PENDING_SHOWN ? `\n(${pending.length - PENDING_SHOWN} more pending; they are listed once you decide these.)` : '';
  return `Pending proposals for "${doc.title}" [${doc.id}] (oldest first). Decide each one: accept_proposal (applies it as a new draft version credited to the proposer) or reject_proposal with a reason. Nothing is merged automatically.\n`
    + untrusted('proposals', items.join('\n\n')) + more;
}

function ownBlock(store: Store, artifacts: Artifacts, own: Proposal[]): string {
  const lines = own.map(p => {
    const doc = artifacts.get(p.artifactId);
    const by = p.resolvedBy ? store.participant(p.resolvedBy)?.name ?? 'the writer' : 'the owner';
    const outcome = p.status === 'pending' ? 'pending (the writer has not decided yet)'
      : p.status === 'accepted' ? `accepted by ${by}${p.resultVersionId ? ` as v${artifacts.version(p.resultVersionId)?.number}` : ''}`
        : p.status === 'rejected' ? `rejected by ${by}${p.resolutionNote ? ` — reason: ${p.resolutionNote}` : ''}`
          : 'stale: the section changed before it was accepted. Re-read the section and propose again if it is still needed';
    return `- ${p.id} on "${doc?.title ?? p.artifactId}", section "${p.sectionPath || '(whole document)'}": ${outcome}`;
  });
  return `Your most recent document proposals:\n${untrusted('proposal-statuses', lines.join('\n'))}`;
}
