// Roadmap tools for discussion models (docs/ORCHESTRATOR.md §2.4). Permissions are enforced by Roadmap, not here.
import type { AppTool, ToolCtx } from './tools.ts';
import { untrusted } from './tools.ts';
import { LEVELS, indexNodes, unfinishedDependencies, type Roadmap, type TreeNode, type Actor, type Level } from './roadmap.ts';
import { findSection, type Artifacts } from './artifacts.ts';
import type { Knowledge } from './knowledge.ts';
import type { Store } from './store.ts';
import { arg, clip, join, label, type LabelParts, type Verb } from './toolLabel.ts';

const S = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const REASON = S('One line: why this change (shown to the owner in the roadmap history)');
/** An optional id argument: missing, null or "" all mean "not given" (some providers send "" for every optional field). */
const optId = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v));
const actor = (c: ToolCtx): Actor => ({ kind: 'model', participantId: c.participantId, discussionId: c.discussionId, runId: c.runId });

export function renderTree(nodes: TreeNode[], depth = 0, detail = false): string {
  const out: string[] = [];
  for (const n of nodes) {
    const pad = '  '.repeat(depth);
    const status = n.effectiveStatus.replace('_', ' ') + (n.derived ? ' (from sub-items)' : '');
    out.push(`${pad}- [${n.id}] ${n.level}: ${n.title} — ${status}${n.hasUi ? ' · has UI' : ''}${n.needsTechDesign ? ' · needs technical design' : ''}${n.blocked ? ` · BLOCKED (${n.blocked.reason.replace('_', ' ')}${n.blocked.questionId ? `, waits for the owner's answer to ${n.blocked.questionId}` : ', waits for the owner'})` : ''}${n.children.length ? ` · ${n.progress.done}/${n.progress.total} done` : ''}`);
    if (detail) {
      if (n.summary) out.push(`${pad}    summary: ${n.summary}`);
      for (const a of n.acceptance) out.push(`${pad}    acceptance: ${a}`);
      for (const l of n.links) out.push(`${pad}    link: ${l.type} ${l.ref}${l.section ? ` § ${l.section}` : ''}${l.version ? ` v${l.version}` : ''}`);
      if (n.dependsOn.length) out.push(`${pad}    depends on: ${n.dependsOn.join(', ')}`);
      if (n.blocked) out.push(`${pad}    blocked since ${n.blocked.since}: ${n.blocked.detail}${n.blocked.ticketId ? ` (ticket ${n.blocked.ticketId})` : ''}${n.blocked.messageId ? ` (message ${n.blocked.messageId})` : ''}`);
    }
    out.push(renderTree(n.children, depth + 1, detail));
  }
  return out.filter(Boolean).join('\n');
}

/**
 * Ready leaves that wait on unfinished dependencies (roadmap.ts unfinishedDependencies): no ticket is cut for them until
 * every dependency is Done. Empty when none wait. For the CTO's brief and roadmap_get.
 */
export function renderWaiting(tree: TreeNode[]): string {
  const nodes = indexNodes(tree);
  const lines: string[] = [];
  for (const n of nodes.values()) {
    if (n.children.length || n.status !== 'ready') continue;
    const waiting = unfinishedDependencies(n, nodes).map(d => nodes.get(d)!);
    if (waiting.length) lines.push(`- [${n.id}] ${n.title} waits on: ${waiting.map(w => `${w.title} [${w.id}] (${w.effectiveStatus.replace('_', ' ')})`).join('; ')}`);
  }
  return lines.length ? `Ready but waiting on dependencies (ticket_create refuses these until every dependency is Done):\n${lines.join('\n')}` : '';
}

export function roadmapTools(deps: { roadmap: Roadmap; artifacts: Artifacts; kb: Knowledge; store: Store }): AppTool[] {
  const { roadmap } = deps;
  const findNode = (nodes: TreeNode[], id: string): TreeNode | undefined => {
    for (const n of nodes) { if (n.id === id) return n; const f = findNode(n.children, id); if (f) return f; }
    return undefined;
  };
  /** A roadmap item of the run's project (deleted ones too: a delete is described after it happened). */
  const item = (id: string | undefined, ctx: ToolCtx) => { const i = id ? roadmap.item(id) : undefined; return i && i.projectId === ctx.projectId ? i : undefined; };
  /** "<verb> <level> <title>" for a call on one item; an unknown id is shown as given. */
  const on = (verb: Verb, i: ReturnType<typeof item>, a: Record<string, unknown>, parts: Omit<LabelParts, 'link'> & { link?: LabelParts['link'] | null } = {}) => {
    const { link, ...rest } = parts;
    return i ? label(verb, { noun: i.level, object: clip(i.title), ...rest, link: link === null ? undefined : link ?? { kind: 'roadmap', itemId: i.id } })
      : label(verb, { noun: 'roadmap item', object: String(a.item_id ?? ''), mono: true, ...rest, link: undefined });
  };
  return [
    {
      spec: {
        name: 'roadmap_read',
        description: 'Read the project roadmap (phases › features › subfeatures › steps) with ids, statuses and progress, plus Next up. Pass item_id for one branch with full details (summary, acceptance criteria, links).',
        parameters: obj({ item_id: S('Optional item id to read one branch in detail') }),
      },
      run(a, ctx) {
        const tree = roadmap.tree(ctx.projectId);
        if (!tree.length) return 'The roadmap is empty. Add phases with roadmap_add_item (level "phase").';
        if (a.item_id) {
          const n = findNode(tree, String(a.item_id));
          return n ? untrusted('roadmap', renderTree([n], 0, true)) : `Roadmap item ${a.item_id} not found.`;
        }
        const next = roadmap.nextUp(ctx.projectId);
        return untrusted('roadmap', `${renderTree(tree)}${next.length ? `\n\nNext up: ${next.map(n => `${n.title} [${n.id}]`).join('; ')}` : ''}`);
      },
      describe(a, ctx) {
        const i = item(optId(a.item_id), ctx);
        if (optId(a.item_id) && !i) return label('read', { noun: 'roadmap item', object: String(a.item_id), mono: true });
        return i ? label('read', { noun: i.level, object: clip(i.title), link: { kind: 'roadmap', itemId: i.id } }) : label('read', { object: 'roadmap' });
      },
    },
    {
      spec: {
        name: 'roadmap_add_item',
        description: 'Add a roadmap item. Phases are top level; features go under phases, subfeatures under features, steps under subfeatures or features\' subfeatures. New items start as planned.',
        parameters: obj({
          level: { type: 'string', enum: [...LEVELS] }, parent_id: S('Parent item id (omit for a phase)'), title: S('Short name'),
          summary: S('One-paragraph description'), acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria' },
          after_id: S('Optional sibling id to insert after (default: at the end)'), reason: REASON,
        }, ['level', 'title', 'reason']),
      },
      run(a, ctx) {
        const item = roadmap.add(ctx.projectId, actor(ctx), { level: a.level as Level, parentId: optId(a.parent_id) ?? null, title: String(a.title ?? ''),
          summary: a.summary, acceptance: a.acceptance, afterId: optId(a.after_id), reason: a.reason });
        return `Added ${item.level} [${item.id}] "${item.title}" (planned).`;
      },
      describe(a, ctx, outcome) {
        const parent = item(optId(a.parent_id), ctx);
        // The item this run created with exactly this title (the roadmap records the run on every change), once finished.
        const made = outcome?.ok ? roadmap.events('', { runId: ctx.runId }).filter(e => e.action === 'create' && (e.after as { title?: string } | null)?.title === String(a.title ?? '')).at(-1) : undefined;
        return label('add', { noun: arg(a.level) || 'item', object: clip(arg(a.title)), detail: parent ? `under ${clip(parent.title, 50)}` : '',
          link: made ? { kind: 'roadmap', itemId: made.itemId } : undefined });
      },
    },
    {
      spec: {
        name: 'roadmap_update_item',
        description: 'Change an item\'s title, summary, acceptance criteria, dependencies, whether it has a UI, or whether it needs a technical design. Only items still planned, specified or designed can be changed by discussion models; "has_ui" and "needs_tech_design" only while planned or specified.',
        parameters: obj({
          item_id: S('Item id'), title: S('New title'), summary: S('New summary'),
          has_ui: { type: 'boolean', description: 'True if the item has a user interface: it then passes through Design (status "designed") before Ready' },
          needs_tech_design: { type: 'boolean', description: 'True if the item needs an approved technical design (architecture, data model, APIs) before Ready' },
          acceptance: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of acceptance criteria' },
          depends_on: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of item ids this depends on' }, reason: REASON,
        }, ['item_id', 'reason']),
      },
      run(a, ctx) {
        const i = roadmap.update(String(a.item_id), actor(ctx), { title: a.title, summary: a.summary, acceptance: a.acceptance, dependsOn: a.depends_on,
          hasUi: typeof a.has_ui === 'boolean' ? a.has_ui : undefined, needsTechDesign: typeof a.needs_tech_design === 'boolean' ? a.needs_tech_design : undefined }, a.reason);
        return `Updated [${i.id}] "${i.title}".`;
      },
      describe(a, ctx) {
        const i = item(optId(a.item_id), ctx);
        const fields = ([['title', 'title'], ['summary', 'summary'], ['acceptance', 'acceptance criteria'], ['depends_on', 'dependencies'],
          ['has_ui', 'has UI'], ['needs_tech_design', 'needs technical design']] as const).filter(([k]) => a[k] !== undefined && a[k] !== null).map(([, n]) => n);
        return on('update', i, a, { detail: fields.length ? `· ${fields.join(', ')}` : '' });
      },
    },
    {
      spec: {
        name: 'roadmap_move_item',
        description: 'Reorder an item among its siblings, or move it under another parent of the same level.',
        parameters: obj({
          item_id: S('Item id'), new_parent_id: S('Optional new parent id (same level as the current parent)'),
          after_id: S('Sibling id to place it after; use "start" to make it first; omit to put it last'), reason: REASON,
        }, ['item_id', 'reason']),
      },
      run(a, ctx) {
        const cur = roadmap.item(String(a.item_id));
        const i = roadmap.move(String(a.item_id), actor(ctx), {
          parentId: optId(a.new_parent_id) ?? cur?.parentId,
          afterId: a.after_id === 'start' ? null : optId(a.after_id),
        }, a.reason);
        return `Moved [${i.id}] "${i.title}".`;
      },
      describe(a, ctx) {
        const parent = item(optId(a.new_parent_id), ctx);
        return on('move', item(optId(a.item_id), ctx), a, { detail: parent ? `under ${clip(parent.title, 50)}` : a.after_id === 'start' ? 'to the top' : '' });
      },
    },
    {
      spec: {
        name: 'roadmap_set_status',
        description: 'Move a leaf item one step: planned → "specified" (needs acceptance criteria and a linked spec section), specified → "designed" (only items with has_ui; needs a link to an approved design document), or one step back. Ready, In progress, In review, Done and Dropped are set by the owner (or the orchestrator); Ready also needs the spec approved.',
        parameters: obj({ item_id: S('Item id'), status: { type: 'string', enum: ['planned', 'specified', 'designed'] }, reason: REASON }, ['item_id', 'status', 'reason']),
      },
      run(a, ctx) {
        const i = roadmap.setStatus(String(a.item_id), actor(ctx), a.status, a.reason);
        return `[${i.id}] "${i.title}" is now ${i.status}.`;
      },
      describe: (a, ctx) => on('mark', item(optId(a.item_id), ctx), a, { detail: arg(a.status) }),
    },
    {
      spec: {
        name: 'roadmap_link',
        description: 'Link an item to evidence: a spec section (document id + section path; the current version is recorded), a design (a design document + optional section), a technical design (a technical design document + optional section), a knowledge item, or a message.',
        parameters: obj({
          item_id: S('Item id'), type: { type: 'string', enum: ['spec', 'design', 'tech', 'knowledge', 'message'] },
          ref: S('Document id (spec, design or tech), knowledge id, or message id'), section: S('For document links: the section path from read_document'),
          note: S('Optional short note'), reason: REASON,
        }, ['item_id', 'type', 'ref', 'reason']),
      },
      run(a, ctx) {
        const type = a.type as 'spec' | 'design' | 'tech' | 'knowledge' | 'message';
        let version: number | undefined;
        if (type === 'spec' || type === 'design' || type === 'tech') {
          const doc = deps.artifacts.get(String(a.ref));
          if (!doc || doc.projectId !== ctx.projectId) return `Document ${a.ref} not found in this project.`;
          if (type === 'design' && doc.kind !== 'design') return `"${doc.title}" is a ${doc.kind} document; design links point to a design document.`;
          if (type === 'tech' && doc.kind !== 'tech') return `"${doc.title}" is a ${doc.kind} document; tech links point to a technical design document.`;
          const head = deps.artifacts.head(doc.id);
          if (a.section && !findSection(head.content, String(a.section))) return `Section "${a.section}" not found in "${doc.title}".`;
          version = head.number;
        } else if (type === 'knowledge') {
          const k = deps.kb.get(String(a.ref));
          if (!k || k.projectId !== ctx.projectId) return `Knowledge item ${a.ref} not found in this project.`;
        } else {
          const m = deps.store.message(String(a.ref));
          const d = m && deps.store.discussion(m.discussionId);
          const g = d && deps.store.group(d.groupId);
          if (!g || g.projectId !== ctx.projectId) return `Message ${a.ref} not found in this project.`;
        }
        const i = roadmap.addLink(String(a.item_id), actor(ctx), { type, ref: String(a.ref), section: a.section, version, note: a.note }, a.reason);
        return `Linked ${type} to [${i.id}] "${i.title}".`;
      },
      describe(a, ctx) {
        const type = arg(a.type);
        const ref = arg(a.ref);
        let target = '';
        if (type === 'spec' || type === 'design' || type === 'tech') {
          const d = ref ? deps.artifacts.get(ref) : undefined;
          target = d && d.projectId === ctx.projectId ? clip(d.title, 50) : ref;
        } else if (type === 'knowledge') {
          const k = ref ? deps.kb.get(ref) : undefined;
          target = k && k.projectId === ctx.projectId ? `“${clip(k.title, 50)}”` : ref;
        } else if (type === 'message') target = 'a message';
        const kind = ({ spec: 'spec', design: 'design', tech: 'technical design', knowledge: 'knowledge', message: '' } as Record<string, string>)[type] ?? type;
        return on('link', item(optId(a.item_id), ctx), a, { detail: join('to', kind, target, arg(a.section) && `› ${clip(arg(a.section), 40)}`) });
      },
    },
    {
      spec: {
        name: 'roadmap_delete_item',
        description: 'Delete a planned item you created in this discussion that has no sub-items. Anything else: ask the owner.',
        parameters: obj({ item_id: S('Item id'), reason: REASON }, ['item_id', 'reason']),
      },
      run(a, ctx) {
        roadmap.delete(String(a.item_id), actor(ctx), a.reason);
        return `Deleted [${a.item_id}].`;
      },
      describe: (a, ctx) => on('delete', item(optId(a.item_id), ctx), a, { link: null }),
    },
  ];
}
