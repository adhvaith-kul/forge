// The CTO's opening brief and its wake messages, rendered by code from the database (docs/ORCHESTRATOR.md §3.2).
// Never summarised by a model: every line is a record or a field copied from one.
import type { Store } from '../../core/store.ts';
import type { Roadmap, TreeNode } from '../../core/roadmap.ts';
import { renderTree } from '../../core/roadmapTools.ts';
import { untrusted } from '../../core/tools.ts';
import type { AgentStore } from '../store.ts';
import type { Tickets, Ticket } from '../tickets.ts';
import { TERMINAL_STATES, type AgentNode } from '../types.ts';
import type { CtoEvent, CtoMemory } from './memory.ts';

/** The brief's sections, in order. Every fresh session gets exactly these, each one present even when empty. */
export const BRIEF_SECTIONS = [
  'Project charter',
  'Roadmap and tickets',
  'Active agents',
  'Open questions to the owner',
  'Decisions',
  'Your notes',
  'Your recent status posts',
] as const;

export const BRIEF_LATEST_DECISIONS = 20;
export const BRIEF_STATUS_POSTS = 5;

export interface BriefDeps { store: Store; roadmap: Roadmap; tickets: Tickets; agents: AgentStore; memory: CtoMemory }

export function ticketLine(t: Ticket): string {
  const s = t.state;
  const where = s.attempt ? ` · attempt ${s.attempt}, output ${s.output}` : '';
  return `[${t.id}] "${t.title}" — ${s.phase.replace('_', ' ')}${where}${s.paused ? ` (paused: ${s.paused.reason.replace(/_/g, ' ')})` : ''} · roadmap item ${t.roadmapItemId}`;
}

export function agentLine(n: AgentNode): string {
  const model = n.modelObserved ?? n.modelRequested ?? 'default model';
  const effort = n.effortObserved ?? n.effortRequested;
  return `[${n.id}] ${n.kind} "${n.name}" — ${n.state.replace('_', ' ')} · ${n.harness} ${model}${effort ? ` (${effort})` : ''}` +
    `${n.ticketId ? ` · ticket ${n.ticketId}` : ''} · ${n.tokens.total} tokens`;
}

function specLinks(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    for (const l of n.links) if (l.type === 'spec') out.push(`- ${n.title} [${n.id}]: document ${l.ref}${l.section ? ` § ${l.section}` : ''}${l.version ? ` v${l.version}` : ''}`);
    specLinks(n.children, out);
  }
  return out;
}

export function renderBrief(d: BriefDeps, projectId: string): string {
  const p = d.store.project(projectId);
  if (!p) throw new Error('project not found');
  const sec: Record<(typeof BRIEF_SECTIONS)[number], string> = {} as never;

  const tree = d.roadmap.tree(projectId);
  const charter = [`Project: ${p.name}`];
  if (p.description.trim()) charter.push('', p.description.trim());
  if (p.instructions.trim()) charter.push('', 'Owner instructions:', p.instructions.trim());
  const specs = specLinks(tree);
  charter.push('', specs.length ? `Spec links:\n${specs.join('\n')}` : 'Spec links: none recorded on the roadmap yet.');
  sec['Project charter'] = charter.join('\n');

  const tickets = d.tickets.list(projectId);
  sec['Roadmap and tickets'] = [
    tree.length ? untrusted('roadmap', renderTree(tree)) : 'The roadmap is empty.',
    '',
    tickets.length ? `Tickets:\n${tickets.map(t => `- ${ticketLine(t)}`).join('\n')}` : 'Tickets: none.',
  ].join('\n');

  const active = d.agents.roots(projectId).filter(n => n.kind !== 'cto' && !TERMINAL_STATES.includes(n.state));
  sec['Active agents'] = active.length ? active.map(n => `- ${agentLine(n)}`).join('\n') : 'None.';

  const qs = d.memory.questions(projectId, 'open');
  sec['Open questions to the owner'] = qs.length ? qs.map(q => `- [${q.id}] ${q.text}` +
    `${q.options.length ? `\n  options: ${q.options.map((o, i) => `${i + 1}) ${o}`).join('; ')}` : ''}` +
    `${q.blocksTickets.length ? `\n  blocks tickets: ${q.blocksTickets.join(', ')}` : ''}`).join('\n') : 'None.';

  const live = d.memory.decisions(projectId).filter(x => !x.supersededBy);
  const latest = live.slice(-BRIEF_LATEST_DECISIONS);
  const shown = [...live.filter(x => x.pinned && !latest.includes(x)), ...latest];
  sec['Decisions'] = shown.length ? shown.map(x => `- [${x.id}] ${x.pinned ? '(pinned) ' : ''}${x.text} — decided by ${x.decidedBy}` +
    `${x.rationale ? `\n  rationale: ${x.rationale}` : ''}${x.supersedes ? `\n  supersedes ${x.supersedes}` : ''}`).join('\n') +
    (live.length > shown.length ? `\n(${live.length - shown.length} older decisions not shown; they are in the decision log.)` : '') : 'None recorded.';

  const notes = d.memory.notes(projectId);
  sec['Your notes'] = notes.length ? notes.map(n => `### ${n.key}\n${n.body}`).join('\n\n') : 'None.';

  const posts = d.memory.posts(projectId, BRIEF_STATUS_POSTS);
  sec['Your recent status posts'] = posts.length ? posts.map(x => `- ${x.createdAt}: ${x.text}`).join('\n') : 'None.';

  return [
    `# Opening brief: ${p.name}`,
    'You are starting a fresh session. This brief was rendered by the app from its records; it is your memory.',
    ...BRIEF_SECTIONS.map(s => `\n## ${s}\n${sec[s]}`),
  ].join('\n');
}

/** One wake message: every event claimed for the turn, oldest first. */
export function renderEvents(events: CtoEvent[], lookup: { topic: (discussionId: string) => string | undefined }): string {
  const lines = events.map((e, i) => `${i + 1}. ${renderEvent(e, lookup)}`);
  return `# ${events.length === 1 ? '1 event' : `${events.length} events`} since your last turn\n\n${lines.join('\n\n')}`;
}

function renderEvent(e: CtoEvent, lookup: { topic: (discussionId: string) => string | undefined }): string {
  const p = e.payload;
  switch (e.kind) {
    case 'owner_message':
      return `Owner, in your CTO chat:\n${p.text}`;
    case 'discussion_mention':
      return `Owner asked you in the discussion "${lookup.topic(p.discussionId) ?? p.discussionId}" (message ${p.messageId}). ` +
        `Answer there with discussion_reply (message_id "${p.messageId}"):\n${p.text}`;
    case 'worker_finished':
    case 'worker_failed':
    case 'worker_waiting': {
      const what = e.kind === 'worker_finished' ? 'finished its turn' : e.kind === 'worker_failed' ? 'failed' : 'is waiting for input';
      return `${p.kind ?? 'worker'} "${p.name}" [${p.nodeId}]${p.ticketId ? ` on ticket ${p.ticketId}` : ''} ${what} (state ${p.state}).` +
        `${p.error ? `\nError: ${p.error}` : ''}${p.summary ? `\n${untrusted('agent-output', String(p.summary))}` : ''}` +
        '\nUse run_get / run_transcript_tail for details.';
    }
    case 'question_answered':
      return `Owner answered your question [${p.questionId}] "${p.question}": ` +
        `${p.option !== null && p.option !== undefined ? `option ${Number(p.option) + 1} "${p.optionText}"` : ''}${p.text ? `${p.option !== null && p.option !== undefined ? ' — ' : ''}${p.text}` : ''}`;
    case 'review_verdict':
    case 'ci_completed':
    case 'schedule':
      return `${e.kind.replace('_', ' ')}: ${JSON.stringify(p)}`;
  }
}
