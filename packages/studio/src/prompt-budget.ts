import { estimateTokens } from '#context';
import { ATTACHMENT_LIMITS, assert, type StudioMessage } from '#shared';
import { attachmentReference } from '#shared/attachment-text';
import { attachmentNotes, attachmentUri, resourceLinkText, type ModelInput, type RuntimeAttachment, type RuntimeMessage } from '#runtime';
import type { StoredAttachment } from './attachments.ts';

/** An attachment with its content, for the message being answered. */
export type AttachmentLoader = (attachment: StoredAttachment) => RuntimeAttachment;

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

/**
 * Tokens an attachment is counted as: what the runtime sends for it. `model` is how the model takes attachments where
 * that is known before the call (pi-ai); null where it is not (an ACP agent says at `initialize`), and then the larger
 * of what may be sent is counted. A text: its `<attachment>` block. A note: its text. An image: `imageTokens`, or the
 * note a model without image input is given. A PDF: the note pi-ai models are given, else the resource link.
 */
export function attachmentTokens(a: RuntimeAttachment, model: ModelInput | null): number {
  switch (a.kind) {
    case 'text':
      return estimateTokens(attachmentNotes.textBlock(a));
    case 'note':
      return estimateTokens(a.text);
    case 'image':
      return model && !model.images ? estimateTokens(attachmentNotes.imageUnreadable(a.name, model.modelId)) : ATTACHMENT_LIMITS.imageTokens;
    case 'file':
      return estimateTokens(model ? attachmentNotes.pdfUnreadable(a) : resourceLinkText({ name: a.name, uri: attachmentUri(a.path) }));
  }
}

type Cost = (m: { content: string; attachments?: readonly RuntimeAttachment[] }) => number;

const costFor =
  (model: ModelInput | null): Cost =>
  (m) =>
    estimateTokens(m.content) + (m.attachments ?? []).reduce((total, a) => total + attachmentTokens(a, model), 0);

function leftOut(count: number): RuntimeMessage {
  return { role: 'user', content: `(${count} earlier ${count === 1 ? 'message was' : 'messages were'} left out.)` };
}

/**
 * Refuses a founder's message (with what is attached to it) that could not be answered, however much else is left
 * out. Checked before the message is stored, while an attachment can still be removed.
 */
export function assertQuestionFits(text: string, budget: number, attachments: readonly RuntimeAttachment[] = [], model: ModelInput | null = null): void {
  const { content } = again(asked({ authorKind: 'human', authorName: 'Founder', role: null, text }, []));
  assert(
    costFor(model)({ content, attachments }) <= budget,
    'MESSAGE_TOO_LONG',
    attachments.length > 0
      ? 'This message and its attachments do not fit into the model’s context window. Remove an attachment or shorten the message.'
      : 'This message does not fit into the model’s context window. Shorten it.',
  );
}

/** Prefer recent entries, but let earlier messages use room an oversized entry cannot use. */
function newest(messages: readonly RuntimeMessage[], budget: number, cost: Cost): { kept: RuntimeMessage[]; left: number } {
  let left = budget;
  const kept: RuntimeMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const size = cost(message);
    if (size > left) continue;
    kept.push(message);
    left -= size;
  }
  return { kept: kept.reverse(), left };
}

/**
 * A chat call's messages within its budget, always ending with the message being answered. What does not fit is left
 * out, giving the last thread priority and reporting the count at the start. Only the message being
 * answered is given its attachments' content (read by `load`), also where it is repeated after later messages; every
 * other message names its attachments in a line each. Attachments are counted as `model` is given them (see
 * `attachmentTokens`). Run when the question is already stored: one that does not fit can only be sent again shorter.
 */
export function assemblePrompt({ threads, question, omitted = 0 }: Prompt, budget: number, load?: AttachmentLoader, model: ModelInput | null = null): RuntimeMessage[] {
  const cost = costFor(model);
  const sum = (messages: readonly RuntimeMessage[]) => messages.reduce((total, m) => total + cost(m), 0);
  const isLast = threads.flat().at(-1)?.id === question.id;
  const attached = question.attachments ?? [];
  assert(attached.length === 0 || load, 'ATTACHMENTS_UNREADABLE', 'This message has attachments, but they cannot be read here.');
  const given = asked(question, attached.map((a) => load!(a)));
  const ending = isLast ? given : again(given);
  assert(cost(ending) <= budget, 'MESSAGE_TOO_LONG', "This message no longer fits into the model's context window. Send a shorter message.");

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
    const part = newest(thread, left, cost);
    kept.unshift(...part.kept);
    left = part.left;
  }
  return total === kept.length ? [...kept, ending] : [leftOut(total - kept.length), ...kept, ending];
}
