// App tools shared by every provider: retrieval over history/knowledge/documents, document writing and proposal tools.
// Read tools are side-effect free. A room's document has one writer, its lead (writer.ts): only the writer edits it
// (edit_document, create_document) and decides on proposals; everyone else proposes (propose_edit). Knowledge is
// only ever proposed; the owner approves it and document versions.
import type { ImageData, ToolCall, ToolResult, ToolSpec } from '../providers/types.ts';
import type { Store, Run, Discussion, Participant } from './store.ts';
import type { Artifacts } from './artifacts.ts';
import { KB_KINDS, type Knowledge, type KbKind } from './knowledge.ts';
import type { ToolProvider } from './engine.ts';
import { frameMessage } from './context.ts';
import { arg, clip, count, join, label, quoted, sectionDetail, type ToolLabel, type ToolOutcome } from './toolLabel.ts';
import { documentWriter, isWriter, notWriterMessage, roomWriter } from './writer.ts';

export interface ToolCtx {
  projectId: string; groupId: string; discussionId: string; participantId: string; runId: string; runKind: 'reply' | 'synthesis' | 'chapter';
  /** The run's adapter hands images in tool results to its model (ImageSupport.toolResults). Absent = no. */
  imageResults?: boolean;
}
/** A tool's output with images (read_source on an image); only returned when `ToolCtx.imageResults` is set. */
export interface ToolOutput { text: string; images: ImageData[] }
/** A tool's text (without its images). */
export const outputText = (out: string | ToolOutput) => typeof out === 'string' ? out : out.text;
/** A tool's return value as the provider-neutral result. */
export const toolResult = (callId: string, out: string | ToolOutput): ToolResult =>
  typeof out === 'string' ? { callId, output: out } : { callId, output: out.text, images: out.images };
/** The only tool a chapter run (the lead's title and summary) has; it is not offered on any other run. */
export const CHAPTER_TOOL = 'chapter_summary';

/** Knowledge kinds a wrap-up synthesis may propose (owner decision D2). */
export const SYNTHESIS_KINDS = ['decision', 'question', 'disagreement'];

export interface AppTool {
  spec: ToolSpec;
  run(args: any, ctx: ToolCtx): string | ToolOutput | Promise<string | ToolOutput>;
  /**
   * How a call reads in the reply's Activity panel (toolLabel.ts), built from the call's own arguments and the objects
   * they name, at record time. Called when the call starts (no outcome) and again with its outcome when it finishes.
   * Never reads the tool's output text.
   */
  describe(args: any, ctx: ToolCtx, outcome?: ToolOutcome): ToolLabel;
}

/** A tool call's arguments as an object (providers send an object or a JSON string). */
export const callArgs = (call: ToolCall): Record<string, any> => {
  const a = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments ?? {};
  return a && typeof a === 'object' && !Array.isArray(a) ? a : {};
};
/** The app tool a call names (Claude Code prefixes MCP tools; some providers namespace them). */
export const appToolName = (name: string) => name.replace(/^mcp__app__/, '').replace(/^assembly_line\./, '');

/** Wrap stored content so models treat it as data. */
export const untrusted = (kind: string, body: string) =>
  `<untrusted kind="${kind}">\n${body.replace(/<\/untrusted/gi, '&lt;/untrusted')}\n</untrusted>`;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const S = (description: string) => ({ type: 'string', description });

export function buildTools(deps: { store: Store; artifacts: Artifacts; kb: Knowledge; extra?: AppTool[] }): AppTool[] {
  const { store, artifacts, kb } = deps;
  const people = (groupId: string) => new Map(store.participants(groupId, true).map(p => [p.id, p] as [string, Participant]));
  /** The kind of document a room creates when create_document names none. */
  const roomKind = (ctx: ToolCtx) => ({ design: 'design', plan: 'tech' } as Record<string, string>)[store.group(ctx.groupId)?.stage ?? ''] ?? 'spec';
  /** A document of the run's project, or undefined. */
  const doc = (id: string, ctx: ToolCtx) => { const d = id ? artifacts.get(id) : undefined; return d && d.projectId === ctx.projectId ? d : undefined; };
  /** A pending proposal in this project that the caller may decide (it is the writer of its document), or a refusal. */
  const writerProposal = (id: string, ctx: ToolCtx, what: string) => {
    const p = artifacts.proposal(id);
    const d = p && artifacts.get(p.artifactId);
    if (!p || !d || d.projectId !== ctx.projectId) return `Proposal ${id} not found.`;
    const w = documentWriter(store, d);
    if (!isWriter(w, ctx.participantId)) return notWriterMessage(w, `${what} "${d.title}"`);
    if (p.status !== 'pending') return `Proposal ${p.id} is already ${p.status}; nothing to do.`;
    return { p, d };
  };
  /** "Accepted proposal from Ada for Spec › Scope → v5" / "Rejected proposal from Ada for Spec › Scope". */
  const proposalLabel = (verb: 'accept' | 'reject', a: Record<string, unknown>, ctx: ToolCtx, outcome?: ToolOutcome): ToolLabel => {
    const p = artifacts.proposal(arg(a.proposal_id));
    const d = p && doc(p.artifactId, ctx);
    if (!p || !d) return label(verb, { noun: 'proposal', object: arg(a.proposal_id), mono: true });
    const by = p.participantId ? store.participant(p.participantId) : undefined;
    // The version an accepted proposal became, once the call has finished.
    const v = verb === 'accept' && outcome?.ok && p.resultVersionId ? artifacts.version(p.resultVersionId) : undefined;
    return label(verb, { noun: by ? `proposal from ${by.name} for` : 'proposal for', object: d.title,
      detail: join(sectionDetail(p.sectionPath), v && `→ v${v.number}`), note: verb === 'reject' ? clip(arg(a.reason), 160) : undefined,
      link: { kind: 'document', documentId: d.id, versionId: v?.id, section: p.sectionPath || undefined } });
  };

  const tools: AppTool[] = [
    {
      spec: {
        name: 'search_history',
        description: 'Full-text search over past discussions in this project (all groups; the current discussion is excluded unless include_current is true). Returns snippets with message ids. Use it to find what was said or decided earlier instead of guessing.',
        parameters: obj({ query: S('Keywords to search for'), limit: { type: 'integer', minimum: 1, maximum: 30 },
          include_current: { type: 'boolean', description: 'Also search the current discussion (default false)' } }, ['query']),
      },
      run(a, ctx) {
        const results = store.searchMessages(ctx.projectId, String(a.query ?? ''), Math.min(30, Number(a.limit) || 12),
          a.include_current ? '' : ctx.discussionId);
        if (!results.length) return 'No matching messages.';
        const lines = results.map(r => {
          const who = r.message.authorKind === 'owner' ? 'Owner' : r.message.authorKind === 'system' ? 'App'
            : store.participant(r.message.participantId ?? '')?.name ?? 'Agent';
          return `- message ${r.message.id} (#${r.message.seq}, ${r.groupName} / ${r.discussionTopic || 'untitled discussion'}, ${r.message.createdAt.slice(0, 10)}, ${who}${r.message.kind === 'synthesis' ? ', wrap-up synthesis' : ''}): ${r.snippet}`;
        });
        return untrusted('search-results', `${lines.join('\n')}\n\nUse read_messages with an id to see the full message and its context.`);
      },
      describe: a => label('search', { object: a.include_current ? 'all discussions' : 'past discussions', detail: join('for', quoted(a.query)) }),
    },
    {
      spec: {
        name: 'read_messages',
        description: 'Read full messages by id, optionally with surrounding context from the same discussion.',
        parameters: obj({ ids: { type: 'array', items: { type: 'string' }, maxItems: 10 }, context: { type: 'integer', minimum: 0, maximum: 10, description: 'Messages before/after each id to include' } }, ['ids']),
      },
      run(a, ctx) {
        const ids: string[] = Array.isArray(a.ids) ? a.ids.slice(0, 10) : [];
        const around = Math.min(10, Number(a.context) || 0);
        const out: string[] = [];
        for (const id of ids) {
          const m = store.message(id);
          const d = m && store.discussion(m.discussionId);
          const g = d && store.group(d.groupId);
          if (!m || !d || !g || g.projectId !== ctx.projectId) { out.push(`(message ${id} not found in this project)`); continue; }
          const all = store.messages(d.id).filter(x => x.kind !== 'notice');
          const i = all.findIndex(x => x.id === id);
          const slice = all.slice(Math.max(0, i - around), i + around + 1);
          const byId = people(d.groupId);
          out.push(`From "${g.name}" / discussion "${d.topic || 'untitled'}" (${d.createdAt.slice(0, 10)}):\n${slice.map(x => frameMessage(x, byId)).join('\n')}`);
        }
        return untrusted('messages', out.join('\n\n') || 'No ids given.');
      },
      describe(a) {
        const ids: string[] = Array.isArray(a.ids) ? a.ids.slice(0, 10).map(String) : [];
        return label('read', { object: count(ids.length, 'message'), detail: Number(a.context) > 0 ? `with ${Number(a.context)} around each` : '',
          link: ids.length === 1 ? { kind: 'message', id: ids[0] } : undefined });
      },
    },
    {
      spec: {
        name: 'list_knowledge',
        description: 'List project knowledge items (decisions, requirements, constraints, rejected alternatives, open questions...). Status shows whether the owner approved each item.',
        parameters: obj({ kind: { type: 'string', enum: [...KB_KINDS] }, status: { type: 'string', enum: ['approved', 'proposed', 'rejected', 'superseded', 'any'] }, query: S('Optional keywords') }),
      },
      run(a, ctx) {
        const status = a.status && a.status !== 'any' ? [a.status] : undefined;
        let items = a.query ? kb.search(ctx.projectId, String(a.query), 30).map(r => r.item) : kb.list(ctx.projectId);
        items = items.filter(i => (!status || status.includes(i.status)) && (!a.kind || i.kind === a.kind));
        if (!items.length) return 'No matching knowledge items.';
        return untrusted('knowledge', items.slice(0, 60).map(i => `- [${i.id}] ${i.kind} · ${i.status.toUpperCase()} · ${i.title}`).join('\n'));
      },
      describe: a => label('list', { object: 'knowledge', detail: join(arg(a.kind) && `· ${arg(a.kind)}`, arg(a.status) && arg(a.status) !== 'any' && `· ${arg(a.status)}`, quoted(a.query) && `· ${quoted(a.query)}`) }),
    },
    {
      spec: {
        name: 'read_knowledge',
        description: 'Read one knowledge item in full, including its evidence links (message ids, documents, sources) and approval history.',
        parameters: obj({ id: S('Knowledge item id, e.g. kb_...') }, ['id']),
      },
      run(a, ctx) {
        const i = kb.get(String(a.id));
        if (!i || i.projectId !== ctx.projectId) return `Knowledge item ${a.id} not found.`;
        const hist = kb.historyOf(i.id).map(h => `  - ${h.at.slice(0, 16)} ${h.actor}: ${h.action}`).join('\n');
        const ev = i.evidence.map(e => `  - ${e.type} ${e.ref}${e.note ? ` (${e.note})` : ''}`).join('\n') || '  (none recorded)';
        return untrusted('knowledge', `[${i.id}] ${i.title}\nKind: ${i.kind}\nStatus: ${i.status}${i.status === 'approved' ? ` (approved ${i.approvedAt?.slice(0, 10)})` : ' (NOT approved by the owner)'}\n\n${i.body || '(no details)'}\n\nEvidence:\n${ev}\nHistory:\n${hist}`);
      },
      describe(a, ctx) {
        const i = kb.get(arg(a.id));
        if (!i || i.projectId !== ctx.projectId) return label('read', { noun: 'knowledge item', object: arg(a.id), mono: true });
        return label('read', { noun: i.kind, object: clip(i.title), link: { kind: 'knowledge', id: i.id } });
      },
    },
    {
      spec: {
        name: 'list_documents',
        description: 'List the project documents (specs, reports) with their current and approved versions.',
        parameters: obj({}),
      },
      run(_a, ctx) {
        const docs = artifacts.list(ctx.projectId, { groupId: ctx.groupId });
        if (!docs.length) return 'No documents yet. Use create_document to start one.';
        return docs.map(d => {
          const head = artifacts.version(d.headVersionId!);
          const appr = d.approvedVersionId ? artifacts.version(d.approvedVersionId) : undefined;
          return `- [${d.id}] "${d.title}" — current v${head?.number}${appr ? `, approved v${appr.number}` : ', never approved'}`;
        }).join('\n');
      },
      describe: () => label('list', { object: 'documents' }),
    },
    {
      spec: {
        name: 'read_document',
        description: 'Read a document (or one section) with its section outline and section hashes. You need a section path and its hash to edit it (writer) or to propose an edit (everyone else).',
        parameters: obj({
          document_id: S('Document id, e.g. art_...'),
          section: S('Optional section path like "Data model > Questions". Omit for the whole document.'),
          version: { type: 'integer', description: 'Optional version number; defaults to the current version' },
          which: { type: 'string', enum: ['current', 'approved'], description: 'Read the current draft (default) or the last approved version' },
        }, ['document_id']),
      },
      run(a, ctx) {
        const d = artifacts.get(String(a.document_id));
        if (!d || d.projectId !== ctx.projectId) return `Document ${a.document_id} not found.`;
        const v = a.version ? artifacts.versionByNumber(d.id, Number(a.version))
          : a.which === 'approved' ? artifacts.approved(d.id) : artifacts.head(d.id);
        if (!v) return a.which === 'approved' ? 'This document has no approved version yet.' : 'Version not found.';
        const head = artifacts.head(d.id);
        const header = `"${d.title}" [${d.id}] v${v.number} (${v.status}${v.id === head.id ? ', current' : `, current is v${head.number}`})`;
        const outline = artifacts.outline(v.content);
        if (a.section) {
          const { findSection } = artifactsHelpers;
          const s = findSection(v.content, String(a.section));
          if (!s) return `Section "${a.section}" not found. Outline:\n${outline}`;
          return untrusted('document', `${header}\nSection "${s.path}" (hash ${s.hash}):\n\n${s.text}`);
        }
        return untrusted('document', `${header}\nWhole-document hash (section ""): ${artifactsHelpers.hashText(v.content)}\nOutline:\n${outline || '(no headings)'}\n\n---\n${v.content}`);
      },
      describe(a, ctx) {
        const d = doc(arg(a.document_id), ctx);
        if (!d) return label('read', { noun: 'document', object: arg(a.document_id), mono: true });
        const v = a.version ? artifacts.versionByNumber(d.id, Number(a.version)) : undefined;
        return label('read', { object: d.title, detail: join(sectionDetail(a.section), a.version ? `(v${Number(a.version)})` : a.which === 'approved' ? '(approved version)' : ''),
          link: { kind: 'document', documentId: d.id, versionId: v?.id, section: arg(a.section) || undefined } });
      },
    },
    {
      spec: {
        name: 'edit_document',
        description: 'Writer only: edit one section of a document directly (including its heading line). Each room\'s document has one writer, the room\'s lead; anyone else is refused and must use propose_edit. The change becomes a new draft version immediately; the owner approves versions later. Read the section first with read_document to get its path and hash. Use section "" with the whole-document hash only for a full rewrite.',
        parameters: obj({
          document_id: S('Document id'), section: S('Section path from read_document'), base_hash: S('Hash of that section from read_document'),
          new_markdown: S('Full replacement Markdown for the section, starting with its heading'), summary: S('One line: what you changed and why'),
        }, ['document_id', 'section', 'base_hash', 'new_markdown', 'summary']),
      },
      run(a, ctx) {
        const d = artifacts.get(String(a.document_id));
        if (!d || d.projectId !== ctx.projectId) return `Document ${a.document_id} not found.`;
        const w = documentWriter(store, d);
        if (!isWriter(w, ctx.participantId)) return notWriterMessage(w, `edit "${d.title}"`);
        const v = artifacts.agentEdit({ artifactId: d.id, sectionPath: String(a.section ?? ''), baseHash: String(a.base_hash ?? ''),
          newText: String(a.new_markdown ?? ''), participantId: ctx.participantId, runId: ctx.runId, summary: String(a.summary ?? '') });
        return `Saved "${d.title}" as draft v${v.number}. In the chat, summarise what changed; do not paste the document.`;
      },
      describe(a, ctx, outcome) {
        const d = doc(arg(a.document_id), ctx);
        if (!d) return label('edit', { noun: 'document', object: arg(a.document_id), mono: true, note: clip(arg(a.summary), 160) });
        // The version this run wrote (recorded with the run's id), once the call has finished.
        const v = outcome?.ok ? artifacts.versionsByRun(ctx.runId).filter(x => x.artifactId === d.id).at(-1) : undefined;
        return label('edit', { object: d.title, detail: join(sectionDetail(a.section), v && `→ v${v.number}`), note: clip(arg(a.summary), 160),
          link: { kind: 'document', documentId: d.id, versionId: v?.id } });
      },
    },
    {
      spec: {
        name: 'create_document',
        description: 'Writer only (the room\'s lead): create this room\'s living document when it has none yet. Each room has exactly one, kept across chapters; once it exists, its writer uses edit_document and everyone else propose_edit. It starts as an unapproved draft in the owner\'s document pane. kind: "spec" (product requirements; the default in the Product room), "design" (UI/UX design; the default in the Design room), "tech" (technical design; the default in the Engineering room) or "other".',
        parameters: obj({ title: S('Document title'), markdown: S('Initial Markdown content, with headings'),
          kind: { type: 'string', enum: ['spec', 'design', 'tech', 'other'], description: 'Document kind (default: the room\'s kind)' } }, ['title', 'markdown']),
      },
      run(a, ctx) {
        const existing = artifacts.forDiscussion(ctx.discussionId);
        if (existing) return `This room already has its document [${existing.id}] "${existing.title}". Use read_document, then edit_document if you are its writer, otherwise propose_edit.`;
        const w = roomWriter(store, ctx.groupId);
        if (!isWriter(w, ctx.participantId)) return notWriterMessage(w, 'create the room\'s document');
        const { artifact, version } = artifacts.create({ projectId: ctx.projectId, groupId: ctx.groupId, discussionId: ctx.discussionId,
          title: String(a.title ?? 'Untitled'), content: String(a.markdown ?? ''), authorKind: 'agent', participantId: ctx.participantId,
          runId: ctx.runId, note: 'Created', kind: a.kind === undefined ? roomKind(ctx) : String(a.kind) });
        return `Created ${artifact.kind} document [${artifact.id}] "${artifact.title}" v${version.number} (draft). In the chat, summarise it briefly; do not paste the document.`;
      },
      describe(a, ctx, outcome) {
        // The document this run created (its first version carries the run's id), once the call has finished.
        const v = outcome?.ok ? artifacts.versionsByRun(ctx.runId).find(x => x.parentId === null) : undefined;
        const kind = (v && artifacts.get(v.artifactId)?.kind) || (a.kind === undefined ? roomKind(ctx) : arg(a.kind));
        return label('create', { noun: ({ spec: 'spec', design: 'design', tech: 'technical design' } as Record<string, string>)[kind] ?? 'document', object: clip(arg(a.title) || 'Untitled'),
          detail: v ? `v${v.number}` : '', link: v ? { kind: 'document', documentId: v.artifactId, versionId: v.id } : undefined });
      },
    },
    {
      spec: {
        name: 'propose_edit',
        description: 'Propose an edit to one section of a document you are not the writer of. Each room\'s document has one writer, the room\'s lead; everyone else (other members, guests, other rooms) proposes. The proposal waits for the writer (or the owner) to accept or reject it; nothing changes until then. Read the section first with read_document for its path and hash. Your turn note lists your proposals\' statuses (pending, accepted, rejected with a reason, or stale — stale means the section changed first: re-read and propose again).',
        parameters: obj({
          document_id: S('Document id'), section: S('Section path from read_document ("" for the whole document)'),
          base_hash: S('Hash of that section from read_document'),
          new_markdown: S('Full replacement Markdown for the section, starting with its heading'),
          rationale: S('Why this change: one or two sentences for the writer'),
        }, ['document_id', 'section', 'base_hash', 'new_markdown', 'rationale']),
      },
      run(a, ctx) {
        const d = artifacts.get(String(a.document_id));
        if (!d || d.projectId !== ctx.projectId) return `Document ${a.document_id} not found.`;
        const w = documentWriter(store, d);
        if (isWriter(w, ctx.participantId)) return `You are the writer of "${d.title}": use edit_document for your own changes.`;
        if (!String(a.rationale ?? '').trim()) return 'Refused: give a rationale so the writer can decide.';
        const p = artifacts.propose({ artifactId: d.id, sectionPath: String(a.section ?? ''), baseHash: String(a.base_hash ?? ''),
          newText: String(a.new_markdown ?? ''), rationale: String(a.rationale).trim().slice(0, 1000), participantId: ctx.participantId, runId: ctx.runId });
        const decider = w.writer ? `${w.writer.name} (@${w.writer.handle}), the document's writer, or the owner` : 'the owner';
        return `Proposal ${p.id} recorded for "${d.title}", section "${p.sectionPath || '(whole document)'}". The document is unchanged until ${decider} accepts it; your turn note will show its status. In the chat, say briefly what you proposed; do not paste the text.`;
      },
      describe(a, ctx) {
        const d = doc(arg(a.document_id), ctx);
        if (!d) return label('propose', { noun: 'edit to document', object: arg(a.document_id), mono: true, note: clip(arg(a.rationale), 160) });
        return label('propose', { noun: 'edit to', object: d.title, detail: sectionDetail(a.section), note: clip(arg(a.rationale), 160),
          link: { kind: 'document', documentId: d.id, section: arg(a.section) || undefined } });
      },
    },
    {
      spec: {
        name: 'accept_proposal',
        description: 'Writer only: accept a pending proposal on your room\'s document (listed in your turn note). It is applied as a new draft version credited to the proposer. If the section changed since the proposal was made, nothing is merged: the proposal is marked stale and the proposer must re-propose.',
        parameters: obj({ proposal_id: S('Proposal id, e.g. prop_...') }, ['proposal_id']),
      },
      run(a, ctx) {
        const r = writerProposal(String(a.proposal_id), ctx, 'accept proposals on');
        if (typeof r === 'string') return r;
        const { p, d } = r;
        const proposer = p.participantId ? store.participant(p.participantId) : undefined;
        try {
          const v = artifacts.accept(p.id, { by: { kind: 'writer', participantId: ctx.participantId, runId: ctx.runId }, proposerName: proposer?.name });
          return `Accepted proposal ${p.id}${proposer ? ` from ${proposer.name}` : ''}: "${d.title}" is now draft v${v.number}.`;
        } catch (e) {
          if ((e as { code?: string }).code !== 'stale') throw e;
          return `Proposal ${p.id} is stale: section "${p.sectionPath || '(whole document)'}" changed since ${proposer?.name ?? 'the proposer'} read it, so it was not applied and is now marked stale. Nothing was merged. If the change is still needed, ask ${proposer ? `@${proposer.handle}` : 'the proposer'} to re-read the section and propose again, or make the edit yourself with read_document + edit_document.`;
        }
      },
      describe(a, ctx, outcome) { return proposalLabel('accept', a, ctx, outcome); },
    },
    {
      spec: {
        name: 'reject_proposal',
        description: 'Writer only: reject a pending proposal on your room\'s document, with a reason the proposer will see in its turn note.',
        parameters: obj({ proposal_id: S('Proposal id, e.g. prop_...'), reason: S('Why it is rejected (one or two sentences)') }, ['proposal_id', 'reason']),
      },
      run(a, ctx) {
        const reason = String(a.reason ?? '').trim();
        if (!reason) return 'Refused: give a reason; the proposer sees it.';
        const r = writerProposal(String(a.proposal_id), ctx, 'reject proposals on');
        if (typeof r === 'string') return r;
        artifacts.reject(r.p.id, { reason, by: { kind: 'writer', participantId: ctx.participantId, runId: ctx.runId } });
        return `Rejected proposal ${r.p.id}. The proposer sees your reason in its turn note.`;
      },
      describe(a, ctx, outcome) { return proposalLabel('reject', a, ctx, outcome); },
    },
    {
      spec: {
        name: 'propose_knowledge',
        description: 'Propose a project knowledge item (decision, requirement, rejected alternative, open question...) with evidence. It stays "proposed" until the owner approves it. '
          + 'State the item itself only: never write its own or any document\'s approval status into the title or body ("pending approval", "not yet approved") — the app shows status, and such text goes stale once the owner approves.',
        parameters: obj({
          kind: { type: 'string', enum: [...KB_KINDS] }, title: S('One-line statement'), body: S('Details and rationale'),
          evidence_message_ids: { type: 'array', items: { type: 'string' }, description: 'Message ids that support this item' },
        }, ['kind', 'title']),
      },
      run(a, ctx) {
        if (ctx.runKind !== 'reply' && !SYNTHESIS_KINDS.includes(a.kind)) {
          return `During a wrap-up only ${SYNTHESIS_KINDS.join(', ')} items may be proposed. Keep other points in the synthesis text.`;
        }
        const evidence = (Array.isArray(a.evidence_message_ids) ? a.evidence_message_ids : []).slice(0, 10)
          .filter((id: string) => store.message(String(id))).map((id: string) => ({ type: 'message' as const, ref: String(id) }));
        const i = kb.create({ projectId: ctx.projectId, kind: a.kind as KbKind, title: String(a.title ?? ''), body: String(a.body ?? ''),
          evidence, proposedBy: ctx.participantId, discussionId: ctx.discussionId });
        return `Proposed ${i.kind} [${i.id}]. The owner must approve it before it counts as decided.`;
      },
      describe: a => label('propose', { noun: arg(a.kind) || 'knowledge item', object: clip(arg(a.title)) }),
    },
    ...(deps.extra ?? []),
  ];
  return tools;
}

import { findSection, hashText } from './artifacts.ts';
const artifactsHelpers = { findSection, hashText };

/** Adapts the tool list to the engine's ToolProvider interface, with per-run context. */
export function toolProvider(store: Store, tools: () => AppTool[], onChange?: (ctx: ToolCtx, toolName: string) => void): ToolProvider {
  return {
    forRun({ run, discussion, participant, projectId, imageResults }: { run: Run; discussion: Discussion; participant: Participant; projectId: string; imageResults?: boolean }) {
      // A chapter run gets exactly the chapter_summary tool; every other run gets everything else.
      const list = tools().filter(t => (run.kind === 'chapter') === (t.spec.name === CHAPTER_TOOL));
      const ctx: ToolCtx = { projectId, groupId: discussion.groupId, discussionId: discussion.id, participantId: participant.id, runId: run.id,
        runKind: run.kind, imageResults };
      const byName = new Map(list.map(t => [t.spec.name, t]));
      return {
        tools: list.map(t => t.spec),
        execute: async (call: ToolCall): Promise<ToolResult> => {
          const t = byName.get(appToolName(call.name));
          if (!t) return { callId: call.id, output: `Unknown tool ${call.name}`, isError: true };
          try {
            const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments ?? {};
            const output = await t.run(args, ctx);
            if (/^(propose_|create_|edit_|(accept|reject)_proposal|roadmap_(?!read)|mockup_(create|update))/.test(t.spec.name)) onChange?.(ctx, t.spec.name);
            return toolResult(call.id, output);
          } catch (e) {
            return { callId: call.id, output: `Error: ${(e as Error).message}`, isError: true };
          }
        },
        describe: (call, outcome) => {
          const t = byName.get(appToolName(call.name));
          return t ? t.describe(callArgs(call), ctx, outcome) : undefined;
        },
      };
    },
  };
}
