// A reply's activity in one line, Claude Code's "Ran 2 commands, read 2 files ▸" (docs/DESIGN.md → Message anatomy).
// Built only from explicit counts: the tool calls per label verb (server/core/toolLabel.ts VERBS, counted on the server by
// RunActivity.summaries, or here from streamed entries), the calls whose result reported an error, and whether the
// reply reasoned. Each verb reads through a fixed table; nothing parses text. Pure — tested in test/activity-summary.test.ts.
import type { ActivityEntry } from './types.ts';

/** Mirrors server/core/activity.ts ActivitySummary. */
export interface ActivitySummary { tools: [verb: string, n: number][]; failed: number; reasoning: number }

/** Counts streamed or loaded entries the way the server does (a call without a label counts as 'use'). */
export function summarize(entries: readonly ActivityEntry[]): ActivitySummary {
  const tools = new Map<string, number>();
  let failed = 0, reasoning = 0;
  for (const e of entries) {
    if (e.kind === 'tool_call') { const v = e.label?.verb ?? 'use'; tools.set(v, (tools.get(v) ?? 0) + 1); }
    else if (e.kind === 'tool_result' && e.ok === false) failed++;
    else if (e.kind === 'reasoning') reasoning++;
  }
  return { tools: [...tools], failed, reasoning };
}

/**
 * How each verb's count reads: its done form and the thing counted. Verbs whose object is always one kind name it
 * (run → command, load → skill); verbs that act on many kinds (a document, a screen, a file, a roadmap item) count
 * "items"; verbs whose call is a query count "times". A verb not in the table reads "used n tools".
 */
const PHRASE: Record<string, [done: string, one: string, many: string]> = {
  read: ['read', 'item', 'items'], edit: ['edited', 'item', 'items'], write: ['wrote', 'file', 'files'],
  create: ['created', 'item', 'items'], update: ['updated', 'item', 'items'], add: ['added', 'item', 'items'],
  move: ['moved', 'item', 'items'], mark: ['marked', 'item', 'items'], link: ['linked', 'item', 'items'],
  delete: ['deleted', 'item', 'items'], propose: ['proposed', 'item', 'items'], record: ['recorded', 'item', 'items'],
  approve: ['approved', 'item', 'items'], merge: ['merged', 'item', 'items'],
  accept: ['accepted', 'proposal', 'proposals'], reject: ['rejected', 'proposal', 'proposals'],
  run: ['ran', 'command', 'commands'], delegate: ['delegated', 'task', 'tasks'], load: ['loaded', 'skill', 'skills'],
  request: ['requested', 'decision', 'decisions'], send: ['sent', 'message', 'messages'], post: ['posted', 'message', 'messages'],
  reply: ['replied to', 'message', 'messages'], use: ['used', 'tool', 'tools'], resolve: ['resolved', 'note', 'notes'],
  search: ['searched', 'time', 'times'], list: ['listed', 'time', 'times'], find: ['searched for files', 'time', 'times'],
  fetch: ['fetched', 'page', 'pages'], check: ['checked', 'time', 'times'], start: ['started', 'task', 'tasks'],
  stop: ['stopped', 'task', 'tasks'], ask: ['asked', 'time', 'times'], resume: ['resumed', 'task', 'tasks'],
};

/** "once" / "2 times" for the query verbs; "1 item" / "3 items" otherwise. */
function counted(n: number, one: string, many: string) {
  if (one === 'time') return n === 1 ? 'once' : `${n} times`;
  return `${n} ${n === 1 ? one : many}`;
}

/** "Read 3 items, edited 1 item, ran 2 commands · 1 failed"; "Thought" when the reply only reasoned; '' when nothing ran. */
export function summaryLine(s: ActivitySummary | undefined): string {
  if (!s) return '';
  const parts = s.tools.map(([verb, n]) => {
    const [done, one, many] = PHRASE[verb] ?? PHRASE.use;
    return `${done} ${counted(n, one, many)}`;
  });
  if (!parts.length && s.reasoning) parts.push('thought');
  if (!parts.length) return '';
  const line = parts.join(', ');
  return `${line[0].toUpperCase()}${line.slice(1)}${s.failed ? ` · ${s.failed} failed` : ''}`;
}
