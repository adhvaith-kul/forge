import type { BlueprintDoc, BlueprintKind, InboxItem, InboxKind, Initiative, Task, TaskStatus, Turn } from '#shared';

// Pure ordering rules for the sidebar lists. The sidebar renders these groups and
// `resolveSelection` picks defaults from them, so the highlight always matches list order.

/** Build list groups, in display order. Every TaskStatus belongs to exactly one group. */
export const TASK_GROUPS: Array<{ label: string; statuses: TaskStatus[] }> = [
  { label: 'Awaiting Merge', statuses: ['pr_open'] },
  { label: 'In Progress', statuses: ['building', 'verifying', 'reviewing'] },
  { label: 'Ready', statuses: ['ready'] },
  { label: 'Blocked', statuses: ['blocked'] },
  { label: 'Backlog', statuses: ['backlog'] },
  { label: 'Merged', statuses: ['merged'] },
];

/** Blueprint document kinds, in display order. */
export const DOC_KINDS: Array<{ id: BlueprintKind; label: string; hint: string }> = [
  { id: 'spec', label: 'Spec', hint: 'What we are building and why' },
  { id: 'design', label: 'Design', hint: 'UX, flows and visual direction' },
  { id: 'tech', label: 'Tech plan', hint: 'Architecture and module boundaries' },
  { id: 'memory', label: 'Memory', hint: 'Facts every agent should always know' },
  { id: 'decisions', label: 'Decisions', hint: 'Log of choices and their reasons' },
  { id: 'map', label: 'Map', hint: 'Where things live in the repo' },
];

/** Inbox groups, in display order (the INBOX_KIND order). */
const INBOX_GROUPS: Array<{ kind: InboxKind; label: string }> = [
  { kind: 'decision', label: 'Decisions' },
  { kind: 'signoff', label: 'Sign-offs' },
  { kind: 'blocker', label: 'Blockers' },
];

/** Non-empty task groups in TASK_GROUPS order; tasks keep their list order inside a group. */
export function groupTasks(tasks: Task[]): Array<{ label: string; tasks: Task[] }> {
  return TASK_GROUPS.map((g) => ({ label: g.label, tasks: tasks.filter((t) => g.statuses.includes(t.status)) })).filter(
    (g) => g.tasks.length > 0,
  );
}

export type InitiativeGroupId = 'needs_you' | 'working' | 'planning' | 'in_build' | 'done';

/** Studio list groups, in display order. */
const INITIATIVE_GROUPS: Array<{ id: InitiativeGroupId; label: string }> = [
  { id: 'needs_you', label: 'Needs you' },
  { id: 'working', label: 'Working' },
  { id: 'planning', label: 'Planning' },
  { id: 'in_build', label: 'In Build' },
  { id: 'done', label: 'Done' },
];

const RUNNING: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['building', 'verifying', 'reviewing']);

/** The state an initiative is in: the first rule that matches. */
function initiativeGroup(ini: Initiative, tasks: Task[], open: InboxItem[], turns: readonly Turn[], docs: BlueprintDoc[]): InitiativeGroupId {
  if (turns.some((t) => t.initiativeId === ini.id) || tasks.some((t) => RUNNING.has(t.status))) return 'working';
  const waiting = open.some((item) => {
    switch (item.entityType) {
      case 'initiative':
        return item.entityId === ini.id;
      case 'task':
      case 'pr':
        return tasks.some((t) => t.id === item.entityId);
      case 'blueprint':
        return docs.some((d) => d.id === item.entityId && d.initiativeId === ini.id);
      case 'session':
        return false;
    }
  });
  if (waiting) return 'needs_you';
  if (ini.phase !== 'build') return 'planning';
  return tasks.length > 0 && (tasks.every((t) => t.status === 'merged') || ini.status === 'shipped') ? 'done' : 'in_build';
}

/** Non-empty initiative groups by state, in display order; initiatives keep their list order inside a group. */
export function groupInitiatives(
  initiatives: Initiative[],
  tasks: Task[],
  inbox: InboxItem[],
  turns: readonly Turn[],
  docs: BlueprintDoc[],
): Array<{ id: InitiativeGroupId; label: string; initiatives: Initiative[] }> {
  const open = openInbox(inbox);
  const state = new Map(
    initiatives.map((ini) => [ini.id, initiativeGroup(ini, tasks.filter((t) => t.initiativeId === ini.id), open, turns, docs)]),
  );
  return INITIATIVE_GROUPS.map((g) => ({ ...g, initiatives: initiatives.filter((ini) => state.get(ini.id) === g.id) })).filter(
    (g) => g.initiatives.length > 0,
  );
}

/** Non-empty doc groups in DOC_KINDS order. */
export function groupDocs(docs: BlueprintDoc[]): Array<{ kind: (typeof DOC_KINDS)[number]; docs: BlueprintDoc[] }> {
  return DOC_KINDS.map((kind) => ({ kind, docs: docs.filter((d) => d.kind === kind.id) })).filter((g) => g.docs.length > 0);
}

/** Open inbox items. */
export function openInbox(items: InboxItem[]): InboxItem[] {
  return items.filter((i) => i.status === 'open');
}

/** Non-empty groups of open inbox items in INBOX_GROUPS order. */
export function groupInbox(items: InboxItem[]): Array<{ kind: InboxKind; label: string; items: InboxItem[] }> {
  const open = openInbox(items);
  return INBOX_GROUPS.map((g) => ({ ...g, items: open.filter((i) => i.kind === g.kind) })).filter((g) => g.items.length > 0);
}
