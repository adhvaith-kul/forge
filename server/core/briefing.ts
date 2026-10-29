// Deterministic project briefing: approved knowledge in full, pending items as titles, document outlines.
// Generated from the database only — no LLM summarization — so the owner can see exactly what models start with.
import type { Artifacts } from './artifacts.ts';
import { KIND_LABELS, KB_KINDS, type Knowledge } from './knowledge.ts';

export interface BriefingOptions { maxChars?: number; groupId?: string }

export function buildBriefing(kb: Knowledge, artifacts: Artifacts, projectId: string, opts: BriefingOptions = {}): string {
  const max = opts.maxChars ?? 14_000;
  const out: string[] = [];
  const approved = kb.list(projectId, { status: ['approved'] });
  const pending = kb.list(projectId, { status: ['proposed'] });

  if (approved.length) {
    out.push('## Approved project knowledge (approved by the owner)');
    for (const kind of KB_KINDS) {
      const items = approved.filter(i => i.kind === kind);
      if (!items.length) continue;
      out.push(`### ${KIND_LABELS[kind]}`);
      for (const i of items) {
        const body = i.body ? ` — ${i.body.length > 500 ? `${i.body.slice(0, 500)}… (read_knowledge ${i.id} for the rest)` : i.body}` : '';
        out.push(`- [${i.id}] ${i.title}${body}`);
      }
    }
  } else {
    out.push('## Approved project knowledge\n(none yet)');
  }

  if (pending.length) {
    out.push('## Proposed, NOT approved (do not treat as decided)');
    for (const i of pending.slice(0, 40)) out.push(`- [${i.id}] (${i.kind}) ${i.title}`);
    if (pending.length > 40) out.push(`- …and ${pending.length - 40} more (list_knowledge)`);
  }

  const docs = artifacts.list(projectId, { groupId: opts.groupId });
  if (docs.length) {
    out.push('## Documents');
    for (const a of docs.slice(0, 20)) {
      const head = artifacts.version(a.headVersionId!);
      const appr = a.approvedVersionId ? artifacts.version(a.approvedVersionId) : undefined;
      const state = appr
        ? (appr.id === head?.id ? `approved v${appr.number} (current)` : `approved v${appr.number}; newer unapproved draft v${head?.number}`)
        : `draft v${head?.number}, never approved`;
      out.push(`- "${a.title}" [${a.id}] — ${state}`);
      const basis = appr ?? head;
      if (basis) {
        const outline = artifacts.outline(basis.content).split('\n').filter(l => /^( {0,2})- /.test(l)).map(l => l.replace(/\s+\[section:.*$/, ''));
        if (outline.length) out.push(outline.slice(0, 25).map(l => `    ${l}`).join('\n'));
      }
    }
  }

  out.push(`## Finding more
The full history of every discussion, the documents' versions and the sources are stored. Use search_history / read_messages for earlier conversations, read_knowledge for an item's evidence, and read_artifact for document text. When asked about past decisions, cite the message or item ids you relied on. If you cannot find something, say so rather than guessing.`);

  let text = out.join('\n');
  if (text.length > max) text = `${text.slice(0, max)}\n…(briefing truncated; use list_knowledge for the rest)`;
  return text;
}
