import type { StudioMessage } from '#shared';
import { announcer } from '../../shell/announcements.ts';
import { formatActor } from '../BrandIcons.tsx';

/** Says a newly stored reply in its thread's live region, under the name the thread shows. */
export function announce(threadId: string, message: StudioMessage): void {
  const actor = formatActor(message.authorId);
  announcer.announce(threadId, message, actor.kind === 'other' ? message.authorName : actor.label);
}

/**
 * Says the replies a call answered with that its thread (`known`; null while it is not loaded) does not have yet: a
 * retry also answers with earlier ones.
 */
export function announceNew(threadId: string, known: readonly StudioMessage[] | null, answered: readonly StudioMessage[]): void {
  if (known === null) return;
  const ids = new Set(known.map((m) => m.id));
  for (const m of answered) if (!ids.has(m.id)) announce(threadId, m);
}
