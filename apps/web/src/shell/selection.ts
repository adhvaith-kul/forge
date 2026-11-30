import type { BlueprintDoc, ContextSnapshot, InboxItem, Initiative, MockupScreen, Task, Turn } from '#shared';
import type { NavSpace } from './spaces.ts';
import { groupDocs, groupInbox, groupInitiatives, groupTasks } from './lists.ts';

/** The loaded project data the selection defaults are computed from. */
export interface SelectionData {
  initiatives: Initiative[];
  tasks: Task[];
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  inbox: InboxItem[];
  sessions: ContextSnapshot[];
  /** Studio turns in flight. */
  turns: readonly Turn[];
}

/** Explicit selection per space. Blueprint ids are namespaced `doc:<id>` / `mockup:<id>`. */
export type Selection = Partial<Record<NavSpace, string>>;

export const docKey = (id: string) => `doc:${id}`;
export const mockupKey = (id: string) => `mockup:${id}`;

/** Ids in list order for a space; the first one is the default. */
function candidates(space: NavSpace, data: SelectionData): string[] {
  switch (space) {
    case 'studio':
      return groupInitiatives(data.initiatives, data.tasks, data.inbox, data.turns, data.docs).flatMap((g) => g.initiatives.map((i) => i.id));
    case 'build':
      // Groups start with "Awaiting Merge" (pr_open), so the first task in list order is the
      // first pr_open task when one exists.
      return groupTasks(data.tasks).flatMap((g) => g.tasks.map((t) => t.id));
    case 'blueprint':
      return [...groupDocs(data.docs).flatMap((g) => g.docs.map((d) => docKey(d.id))), ...data.mockups.map((m) => mockupKey(m.id))];
    case 'inbox':
      return groupInbox(data.inbox).flatMap((g) => g.items.map((i) => i.id));
    case 'context':
      return data.sessions.map((s) => s.sessionId);
    case 'plan':
    case 'settings':
      return [];
  }
}

/**
 * The id a space shows: the explicit id while it still exists in the data, otherwise the space's default
 * (studio: first initiative in sidebar order; build: first pr_open task, else first task; blueprint: first doc in DOC_KINDS
 * group order, else first mockup; inbox: first item in sidebar order; context: first session; plan and
 * settings: null).
 */
export function resolveSelection(space: NavSpace, explicitId: string | null | undefined, data: SelectionData): string | null {
  const ids = candidates(space, data);
  if (explicitId && ids.includes(explicitId)) return explicitId;
  return ids[0] ?? null;
}
