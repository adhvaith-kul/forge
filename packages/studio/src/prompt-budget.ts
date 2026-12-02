import { estimateTokens } from '#context';
import { ATTACHMENT_LIMITS, assert, type MessageAttachment, type StudioMessage } from '#shared';
import { attachmentReference } from '#shared/attachment-text';
import type { RuntimeAttachment, RuntimeMessage } from '#runtime';

/** An attachment with its content, for the message being answered. */
export type AttachmentLoader = (attachment: MessageAttachment) => RuntimeAttachment;

/** What an attachment's cost is counted from: a text's text, a PDF's reference line, an image's fixed count. */
export type AttachmentSize =
  | { kind: 'image' }
  | { kind: 'text'; text: string }
  | { kind: 'file'; name: string; mimeType: string; sizeBytes: number };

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

type Said = Pick<StudioMessage, 'authorKind' | 'authorName' | 'role' | 'text'>;

/** The message being answered as the model sees it: who wrote it, the text, and its attachments with their content. */
function asked(m: Said, attachments: RuntimeAttachment[]): RuntimeMessage {
  const message: RuntimeMessage = { role: m.authorKind === 'human' ? 'user' : 'assistant', content: `[${m.authorName}${m.role ? ` (${m.role})` : ''}]: ${m.text}` };
  return attachments.length > 0 ? { ...message, attachments } : message;
}

/** An earlier thread message as the model sees it: who wrote it, the text, then a line naming each attachment. */
function runtimeMessage(m: Said & Pick<StudioMessage, 'attachments'>): RuntimeMessage {
  const { role, content } = asked(m, []);
  return { role, content: [content, ...(m.attachments ?? []).map(attachmentReference)].join('\n') };
}

/** The question once more, after messages that came later. */
function again({ content, ...rest }: RuntimeMessage): RuntimeMessage {
  return { ...rest, content: `Reply to this message:\n${content}` };
}

/** Tokens an attachment is counted as. */
export function attachmentTokens(a: AttachmentSize): number {
  if (a.kind === 'image') return ATTACHMENT_LIMITS.imageTokens;
  if (a.kind === 'text') return estimateTokens(a.text);
  return estimateTokens(attachmentReference(a));
}

const cost = (m: { content: string; attachments?: readonly AttachmentSize[] }) =>
  estimateTokens(m.content) + (m.attachments ?? []).reduce((total, a) => total + attachmentTokens(a), 0);
const sum = (messages: readonly RuntimeMessage[]) => messages.reduce((total, m) => total + cost(m), 0);

function leftOut(count: number): RuntimeMessage {
  return { role: 'user', content: `(${count} earlier ${count === 1 ? 'message was' : 'messages were'} left out.)` };
}

function assertRoom(tokens: number, budget: number, withAttachments: boolean): void {
  assert(
    tokens <= budget,
    'MESSAGE_TOO_LONG',
    withAttachments
      ? 'This message and its attachments do not fit into the model’s context window. Remove an attachment or shorten the message.'
      : 'This message does not fit into the model’s context window. Shorten it.',
  );
}

/** Refuses a founder's message (with what is attached to it) that could not be answered, however much else is left out. */
export function assertQuestionFits(text: string, budget: number, attachments: readonly AttachmentSize[] = []): void {
  const { content } = again(asked({ authorKind: 'human', authorName: 'Founder', role: null, text }, []));
  assertRoom(cost({ content, attachments }), budget, attachments.length > 0);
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
 * out: of the last thread last, of every thread its oldest; a line at the start says how many. Only the message being
 * answered is given its attachments' content (read by `load`), also where it is repeated after later messages; every
 * other message names its attachments in a line each.
 */
export function assemblePrompt({ threads, question, omitted = 0 }: Prompt, budget: number, load?: AttachmentLoader): RuntimeMessage[] {
  const isLast = threads.flat().at(-1)?.id === question.id;
  const attached = question.attachments ?? [];
  assert(attached.length === 0 || load, 'ATTACHMENTS_UNREADABLE', 'This message has attachments, but they cannot be read here.');
  const given = asked(question, attached.map((a) => load!(a)));
  const ending = isLast ? given : again(given);
  assertRoom(cost(ending), budget, attached.length > 0);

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
