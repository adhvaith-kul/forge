import { estimateTokens } from '#context';
import { assert, type StudioMessage } from '#shared';
import type { RuntimeMessage } from '#runtime';

/** How much of a model's window a chat call's prompt may take; the rest is for tool results and the reply. */
const WINDOW_SHARE = 0.7;

/** Tokens a call's messages may take. */
export function promptBudget(modelWindow: number, systemPrompt: string): number {
  return Math.floor(modelWindow * WINDOW_SHARE) - estimateTokens(systemPrompt);
}

export interface Prompt {
  /** The threads the call is given, each oldest first. The last one is the one being answered in; it keeps most. */
  threads: ReadonlyArray<readonly StudioMessage[]>;
  /** The message being answered. */
  question: StudioMessage;
  /** Earlier messages the caller already left out. */
  omitted?: number;
}

/** A thread message as the model sees it: who wrote it, then the text. */
function runtimeMessage(m: Pick<StudioMessage, 'authorKind' | 'authorName' | 'role' | 'text'>): RuntimeMessage {
  return { role: m.authorKind === 'human' ? 'user' : 'assistant', content: `[${m.authorName}${m.role ? ` (${m.role})` : ''}]: ${m.text}` };
}

/** The question once more, after messages that came later. */
function again({ role, content }: RuntimeMessage): RuntimeMessage {
  return { role, content: `Reply to this message:\n${content}` };
}

const cost = (m: RuntimeMessage) => estimateTokens(m.content);
const sum = (messages: readonly RuntimeMessage[]) => messages.reduce((total, m) => total + cost(m), 0);

function leftOut(count: number): RuntimeMessage {
  return { role: 'user', content: `(${count} earlier ${count === 1 ? 'message was' : 'messages were'} left out.)` };
}

function assertRoom(tokens: number, budget: number): void {
  assert(tokens <= budget, 'MESSAGE_TOO_LONG', 'This message does not fit into the model’s context window. Shorten it.');
}

/** Refuses a founder's message that could not be answered, however much else is left out. */
export function assertQuestionFits(text: string, budget: number): void {
  assertRoom(cost(again(runtimeMessage({ authorKind: 'human', authorName: 'Founder', role: null, text }))), budget);
}

/** The newest messages that fit, oldest first; nothing older than the first that does not (no holes). */
function newest(messages: readonly RuntimeMessage[], budget: number): { kept: readonly RuntimeMessage[]; left: number } {
  let left = budget;
  let from = messages.length;
  while (from > 0 && cost(messages[from - 1]!) <= left) {
    from -= 1;
    left -= cost(messages[from]!);
  }
  return { kept: messages.slice(from), left };
}

/**
 * A chat call's messages within its budget, always ending with the message being answered. What does not fit is left
 * out: of the last thread last, of every thread its oldest; a line at the start says how many.
 */
export function assemblePrompt({ threads, question, omitted = 0 }: Prompt, budget: number): RuntimeMessage[] {
  const isLast = threads.flat().at(-1)?.id === question.id;
  const asked = runtimeMessage(question);
  const ending = isLast ? asked : again(asked);
  assertRoom(cost(ending), budget);

  const history = threads.map((thread, i) => (isLast && i === threads.length - 1 ? thread.slice(0, -1) : thread).map(runtimeMessage));
  const all = history.flat();
  const room = budget - cost(ending);
  if (omitted === 0 && sum(all) <= room) return [...all, ending];

  const total = all.length + omitted;
  let left = room - cost(leftOut(total));
  // No room even for the line that says so.
  if (left < 0) return [ending];
  const kept: RuntimeMessage[] = [];
  for (const thread of history.toReversed()) {
    const part = newest(thread, left);
    kept.unshift(...part.kept);
    left = part.left;
  }
  return total === kept.length ? [...kept, ending] : [leftOut(total - kept.length), ...kept, ending];
}
