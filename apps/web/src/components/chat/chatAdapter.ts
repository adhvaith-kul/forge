import type { ChatAttachment } from '@namay-foundry/chat/attachments';
import type { ChatMessage, ChatPart } from '@namay-foundry/chat/runtime';
import type { MessageAttachment, StudioMessage, Turn } from '#shared';
import type { SavedDraft } from '../../shell/composerDrafts.ts';
import type { TurnActivity } from '../../shell/liveTurns.ts';
import { isEntry, type OutgoingEntry } from '../../shell/outgoing.ts';
import type { StudioRequest } from '../../shell/studioRequests.ts';

// A thread as `@namay-foundry/chat` shows it: one `ChatMessage` per row of the thread. Each carries the row it was made
// from in `meta.al`, so the host's own header, footer and actions can be drawn from the real records. Pure (no React/DOM).

/** What one row of a thread is. */
export type ThreadRow =
  /** A message the server has. */
  | { readonly kind: 'stored'; readonly message: StudioMessage }
  /** The owner's message, whose send is in flight. */
  | { readonly kind: 'sending'; readonly entry: OutgoingEntry }
  /** The owner's message that is not known to be stored and is not being sent. */
  | { readonly kind: 'unsent'; readonly entry: OutgoingEntry }
  /** The draft another window left behind. */
  | { readonly kind: 'copy'; readonly draft: SavedDraft }
  /** A turn in flight (`turnId` is null while it is not announced yet). */
  | { readonly kind: 'live'; readonly turnId: string | null; readonly authorId: string; readonly turn: 'chat' | 'structured'; readonly startedAt: string };

/** Everything a thread shows. */
export interface ThreadView {
  /** Null until loaded. */
  readonly messages: readonly StudioMessage[] | null;
  /** This thread's messages that are sent, or could not be. */
  readonly outgoing: readonly OutgoingEntry[];
  /** This thread's drafts that other windows left. */
  readonly copies: readonly SavedDraft[];
  /** This thread's turns in flight. */
  readonly turns: readonly Turn[];
  /** What each turn has done so far, by turn id. */
  readonly activity: ReadonlyMap<string, TurnActivity>;
  /** This client's call in flight. */
  readonly request: StudioRequest | null;
}

const QUIET: TurnActivity = { text: null, tools: [], replied: false };

function time(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

const text = (value: string): ChatPart => ({ type: 'text', text: value });

/**
 * A message's attachments as the chat shows them (`MessageItem` draws them above its text; no text, no bubble). One
 * whose bytes are gone from the server says so in its name, and has no url or text, so it opens nothing.
 */
function shown(attachments: readonly MessageAttachment[] | undefined): readonly ChatAttachment[] | undefined {
  if (attachments === undefined || attachments.length === 0) return undefined;
  return attachments.map(({ id, kind, name, mimeType, sizeBytes, url, text, lineCount, unavailable }) =>
    unavailable
      ? { id, kind, name: `${name} (no longer available)`, mimeType, sizeBytes, ...(lineCount !== undefined ? { lineCount } : {}) }
      : {
          id,
          kind,
          name,
          mimeType,
          sizeBytes,
          url,
          ...(text !== undefined ? { text } : {}),
          ...(lineCount !== undefined ? { lineCount } : {}),
        },
  );
}

function chat(
  id: string,
  role: ChatMessage['role'],
  status: ChatMessage['status'],
  parts: readonly ChatPart[],
  createdAt: number,
  row: ThreadRow,
  attachments?: readonly MessageAttachment[],
): ChatMessage {
  const files = shown(attachments);
  return { id, role, parts, status, createdAt, ...(files ? { attachments: files } : {}), meta: { al: row } };
}

/** The row a message was made from; null for one that was not made by `threadMessages`. */
export function rowOf(message: ChatMessage): ThreadRow | null {
  const row = message.meta?.al;
  return typeof row === 'object' && row !== null && 'kind' in row ? (row as ThreadRow) : null;
}

const ROLE: Record<StudioMessage['authorKind'], ChatMessage['role']> = { human: 'user', agent: 'assistant', system: 'system' };

/** A stored message. */
export function storedMessage(message: StudioMessage): ChatMessage {
  return chat(message.id, ROLE[message.authorKind], 'complete', [text(message.text)], time(message.createdAt), { kind: 'stored', message }, message.attachments);
}

/**
 * A turn's running tools. Live activity carries only tool names (no call ids), so the part id is index-based: the same
 * name twice is two calls, told apart by how many of that name came before (a tool that ends does not rename the ones
 * after it).
 */
function runningTools(turnId: string | null, names: readonly string[], startedAt: number): ChatPart[] {
  const seen = new Map<string, number>();
  return names.map((name): ChatPart => {
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return { type: 'tool_call', id: `${turnId ?? 'pending'}:${name}:${n}`, name, status: 'running', startedAt };
  });
}

/**
 * A turn in flight: its reasoning so far (where its provider sends it), its running tools, then the reply as it is
 * written (an empty text part, while there is none).
 */
function liveMessage(row: Extract<ThreadRow, { kind: 'live' }>, activity: TurnActivity): ChatMessage {
  const startedAt = time(row.startedAt);
  // The text part is always there: the host shows its own "Working" status, so the message never has "no parts yet".
  const reply = row.turn === 'chat' && activity.text !== null ? activity.text : '';
  const thinking: ChatPart[] = row.turn === 'chat' && activity.thought ? [{ type: 'thinking', text: activity.thought, startedAt }] : [];
  return chat(
    `live:${row.turnId ?? 'pending'}`,
    'assistant',
    'streaming',
    [...thinking, ...runningTools(row.turnId, activity.tools, startedAt), text(reply)],
    startedAt,
    row,
  );
}

/** The stored messages as chat messages. Keep the result while `messages` is unchanged so their rows stay memoized. */
export function storedMessages(messages: readonly StudioMessage[] | null): ChatMessage[] {
  return (messages ?? []).map(storedMessage);
}

/** What follows the stored messages: what is not stored (sending, unsent, left by another window), then the turns in flight. */
export function trailingMessages({ messages, outgoing, copies, turns, activity, request }: ThreadView): ChatMessage[] {
  const out: ChatMessage[] = [];
  const stored = messages ?? [];
  const storedIds = new Set(stored.map((m) => m.meta.clientId));
  const repliedTurns = new Set(stored.map((m) => m.meta.turnId));
  for (const entry of outgoing) {
    if (storedIds.has(entry.clientId)) continue;
    const row: ThreadRow = request?.message && isEntry(entry, request.message) ? { kind: 'sending', entry } : { kind: 'unsent', entry };
    // Whether it is stored shows once the thread is loaded.
    if (row.kind === 'unsent' && messages === null) continue;
    out.push(chat(`out:${entry.clientId}`, 'user', row.kind === 'sending' ? 'complete' : 'error', [text(entry.text)], time(entry.at), row, entry.attachments));
  }

  if (messages !== null) {
    for (const draft of copies) out.push(chat(`copy:${draft.rev}`, 'user', 'error', [text(draft.text)], draft.at, { kind: 'copy', draft }));
  }

  for (const turn of turns) {
    if (repliedTurns.has(turn.turnId)) continue;
    const seen = activity.get(turn.turnId) ?? QUIET;
    if (seen.replied) continue;
    out.push(liveMessage({ kind: 'live', turnId: turn.turnId, authorId: turn.authorId, turn: turn.kind, startedAt: turn.startedAt }, seen));
  }

  // Sent, but no turn announced yet (or the event stream is down).
  if (request !== null && request.kind !== 'approve' && request.authorId !== null && !request.turnSeen && turns.length === 0) {
    out.push(liveMessage({ kind: 'live', turnId: null, authorId: request.authorId, turn: request.kind, startedAt: request.startedAt }, QUIET));
  }
  return out;
}

/**
 * The thread as chat messages, in the order it is shown: what is stored, then what is not stored (sending, unsent,
 * left by another window), then the turns in flight.
 */
export function threadMessages(view: ThreadView): ChatMessage[] {
  return [...storedMessages(view.messages), ...trailingMessages(view)];
}
