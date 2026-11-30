import { assert, type SideChatRole, type StudioMessage } from '#shared';
import type { RuntimeMessage } from '#runtime';

// What the main thread and side chats share about a question and who answers it.

export type StudioRole = SideChatRole;

/** Author names on a role's messages. */
export const ROLE_NAMES: Record<StudioRole, string> = { pm: 'Product Lead', architect: 'Architect', designer: 'Designer' };

const AUTHOR_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ROLE_NAMES).map(([role, name]) => [`agent:${role}`, name])),
  'agent:second_opinion': 'Second Opinion',
};

export const agentOf = (role: StudioRole) => `agent:${role}`;

/** An author as threads name it. */
export const authorLabel = (authorId: string) => AUTHOR_LABELS[authorId] ?? authorId;

/** Who a stored question was for; null on ones written before that was kept. */
export function readTargets(message: StudioMessage | undefined): StudioRole[] | null {
  const targets = message?.meta.targets;
  return Array.isArray(targets) ? (targets as StudioRole[]) : null;
}

/** The question an earlier attempt with the same `clientId` stored; another question cannot have its id. */
export function earlierQuestion<M extends StudioMessage>(
  thread: readonly M[],
  input: { text: string; targets?: readonly StudioRole[]; clientId?: string },
): M | undefined {
  const { clientId } = input;
  if (clientId === undefined) return undefined;
  const earlier = thread.find((m) => m.authorKind === 'human' && m.meta.clientId === clientId);
  if (!earlier) return undefined;
  const kept = readTargets(earlier);
  const asked = new Set(input.targets?.length ? input.targets : kept);
  const sameRecipients = !kept || (asked.size === kept.length && kept.every((role) => asked.has(role)));
  assert(earlier.text === input.text.trim() && sameRecipients, 'MESSAGE_MISMATCH', 'Another message was already sent under this id');
  return earlier;
}

/** A thread message as the model sees it: who wrote it, then the text. */
function runtimeMessage(m: StudioMessage): RuntimeMessage {
  return { role: m.authorKind === 'human' ? 'user' : 'assistant', content: `[${m.authorName}${m.role ? ` (${m.role})` : ''}]: ${m.text}` };
}

/** Messages as a model call gets them, always ending with the one being answered. */
export function endingWith(messages: readonly StudioMessage[], question: StudioMessage): RuntimeMessage[] {
  const given = messages.map(runtimeMessage);
  if (messages.at(-1)?.id === question.id) return given;
  const { role, content } = runtimeMessage(question);
  return [...given, { role, content: `Reply to this message:\n${content}` }];
}

/**
 * What an author's own CLI session has not seen of the thread: everything since the last reply it gave, and what was
 * stored while it was giving it. A structured call's message in the same author's name came from another session.
 */
export function unseenBy(sessionId: string, authorId: string, thread: readonly StudioMessage[]): StudioMessage[] {
  const own = (m: StudioMessage) => m.authorId === authorId && m.meta.sessionId === sessionId;
  const last = thread.findLast(own);
  if (!last) return [...thread];
  const seen = typeof last.meta.seenSeq === 'number' ? last.meta.seenSeq : last.seq;
  return thread.filter((m) => m.seq > seen && !own(m));
}
