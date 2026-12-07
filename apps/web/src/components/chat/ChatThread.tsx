import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowDown, CircleAlert } from 'lucide-react';
import { MessageList, useStickyFollow } from '@namay-foundry/chat';
import type { ChatMessage } from '@namay-foundry/chat/runtime';
import type { ModelFamily, Project, RailUpdateMeta, StudioMessage, Turn } from '#shared';
import { useLive, type LiveStore } from '../../live.ts';
import { announcer } from '../../shell/announcements.ts';
import { composerAttachments } from '../../shell/composerAttachments.ts';
import { composerDrafts, subscribeComposerDrafts, getComposerDraft } from '../../shell/composerDrafts.ts';
import { FOLLOW_PX } from '../../shell/follow.ts';
import type { TurnActivity } from '../../shell/liveTurns.ts';
import { outgoing, UNAVAILABLE_NOTICE, type OutgoingEntry } from '../../shell/outgoing.ts';
import type { OutgoingMessage, StudioRequest } from '../../shell/studioRequests.ts';
import { Button, Notice, Tooltip } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { LiveHeader, ReplyHeader, StoredFooter, UnsentFooter } from './Timeline.tsx';
import { announce } from './announce.ts';
import { rowOf, storedMessages, trailingMessages } from './chatAdapter.ts';

const NONE: readonly StudioMessage[] = [];
const NO_ACTIVITY: ReadonlyMap<string, TurnActivity> = new Map();

/**
 * Subscribes to the activity of this thread's turns only: the selector returns the same map until one of those turns
 * changes, so other threads' (and side chats') activity never re-renders this one.
 */
function useTurnActivity(turns: readonly Turn[], store: LiveStore): ReadonlyMap<string, TurnActivity> {
  const last = useRef<ReadonlyMap<string, TurnActivity>>(NO_ACTIVITY);
  return useLive((s) => {
    if (turns.length === 0) return NO_ACTIVITY;
    const prev = last.current;
    const next = new Map<string, TurnActivity>();
    let same = prev.size === turns.length;
    for (const t of turns) {
      const a = s.activity.get(t.turnId);
      if (a === undefined) {
        same = same && !prev.has(t.turnId);
        continue;
      }
      next.set(t.turnId, a);
      if (prev.get(t.turnId) !== a) same = false;
    }
    if (next.size !== prev.size) same = false;
    if (same) return prev;
    last.current = next;
    return next;
  }, store);
}

/** What a thread does with the messages that are not sent yet. */
export interface UnsentActions {
  /** Sends one again, under its own id. */
  send: (threadId: string, message: OutgoingMessage) => void;
  /** Why one cannot be sent as it is, whatever else is going on. */
  blocked?: (message: OutgoingMessage) => string | null;
  /** The user dealt with it: an error about it is over. */
  settled: (clientId: string) => void;
  /** Moves focus to the message box. */
  focusBox: () => void;
}

/** A thread's messages, what is being sent and answered in it, and following its bottom. */
export function ChatThread({
  threadId,
  header,
  messages,
  turns,
  request,
  unsent: actions,
  project,
  store,
  modelOf,
  canInspect,
  onInspect,
  onOpenPlan,
  inPanel = false,
}: {
  threadId: string;
  header?: ReactNode;
  /** Null until loaded. */
  messages: readonly StudioMessage[] | null;
  /** This thread's turns in flight. */
  turns: readonly Turn[];
  /** This client's call in flight. */
  request: StudioRequest | null;
  unsent: UnsentActions;
  project: Project;
  store: LiveStore;
  /** The model an author's turn runs on, when one is configured. */
  modelOf: (authorId: string) => { family: ModelFamily; model: string } | null;
  canInspect: (sessionId: string) => boolean;
  onInspect: (sessionId: string) => void;
  onOpenPlan?: (tab: RailUpdateMeta['tab']) => void;
  /** Shown in the side panel, which remembers where its tabs were scrolled to. */
  inPanel?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sent = useSyncExternalStore(outgoing.subscribe, outgoing.get);
  const unsent = useMemo(() => sent.filter((e) => e.threadId === threadId), [sent, threadId]);
  /** Copies of the draft other windows had when this one was opened. */
  const left = useSyncExternalStore(subscribeComposerDrafts, composerDrafts.left);
  const copies = useMemo(() => left.filter((d) => d.threadId === threadId), [left, threadId]);
  const boxHasText = useSyncExternalStore(subscribeComposerDrafts, () => getComposerDraft(threadId).text !== '');
  const boxHasFiles = useSyncExternalStore(composerAttachments.subscribe, () => composerAttachments.get(threadId).length > 0);
  /** Why nothing can be put into the message box now. */
  const boxTaken = boxHasText ? 'The message box has text' : boxHasFiles ? 'The message box has attachments' : null;
  const said = useSyncExternalStore(announcer.subscribe, () => announcer.get(threadId));
  // Only a thread with turns in flight listens to what they do.
  const activity = useTurnActivity(turns, store);
  const thread = messages ?? NONE;
  const busy = request !== null || turns.length > 0;

  // The stored rows are kept while `messages` is the same, so streaming only rebuilds the trailing live rows.
  const stored = useMemo(() => storedMessages(messages), [messages]);
  const trailing = useMemo(
    () => trailingMessages({ messages, outgoing: unsent, copies, turns, activity, request }),
    [messages, unsent, copies, turns, activity, request],
  );
  const chat = useMemo(() => [...stored, ...trailing], [stored, trailing]);
  const { isFollowing, jumpToBottom, hold } = useStickyFollow(scrollRef, [chat], { resetKey: threadId, threshold: FOLLOW_PX });

  /** Also where it failed under the id it had. */
  function settled({ clientId, was }: OutgoingEntry) {
    for (const id of [clientId, was]) if (id !== undefined) actions.settled(id);
  }

  useLayoutEffect(() => announcer.show(threadId), [threadId]);
  useEffect(
    () =>
      store.onEvent((event) => {
        if (event.type === 'studio.message' && event.initiativeId === threadId) announce(threadId, event.message);
      }),
    [store, threadId],
  );

  // What the thread has is not outgoing any more.
  useEffect(() => {
    for (const m of thread) outgoing.noteStored(m);
  }, [thread, unsent.length]);

  const renderHeader = (message: ChatMessage): ReactNode => {
    const row = rowOf(message);
    if (row?.kind === 'live') return <LiveHeader authorId={row.authorId} kind={row.turn} startedAt={row.startedAt} project={project} model={modelOf(row.authorId)} />;
    if (row?.kind === 'stored' && row.message.authorKind !== 'human') {
      return <ReplyHeader message={row.message} project={project} canInspect={canInspect} onInspect={onInspect} onFold={hold} />;
    }
    return null;
  };

  const renderFooter = (message: ChatMessage): ReactNode => {
    const row = rowOf(message);
    switch (row?.kind) {
      case 'stored':
        return <StoredFooter message={row.message} onOpenPlan={onOpenPlan} />;
      case 'sending':
        // Not stored yet: nothing to copy or date, only the room they will take.
        return <div className="h-6" />;
      case 'unsent': {
        const e = row.entry;
        return (
          <UnsentFooter
            retry={{
              off: e.gone
                ? 'Its side chat was deleted'
                : e.unavailable !== undefined
                  ? UNAVAILABLE_NOTICE
                  : busy
                    ? 'Wait for the current reply'
                    : (actions.blocked?.(e) ?? null),
              run: () => {
                actions.send(threadId, e);
                actions.focusBox();
              },
            }}
            edit={{
              off: boxTaken,
              run: () => {
                if (!outgoing.edit(e.clientId)) return;
                settled(e);
                actions.focusBox();
              },
            }}
            onDiscard={() => {
              outgoing.discard(e.clientId);
              settled(e);
              actions.focusBox();
            }}
          />
        );
      }
      case 'copy': {
        const d = row.draft;
        return (
          <UnsentFooter
            edit={{
              off: boxTaken,
              run: () => {
                if (composerDrafts.editLeft(d.rev)) actions.focusBox();
              },
            }}
            onDiscard={() => {
              composerDrafts.discardLeft(d.rev);
              actions.focusBox();
            }}
          />
        );
      }
      default:
        return null;
    }
  };

  return (
    <div className="cc-root al-chat relative min-h-0 flex-1">
      <div ref={scrollRef} data-panel-scroll={inPanel ? 'end' : undefined} className={inPanel ? 'h-full overflow-y-auto px-4' : 'h-full overflow-y-auto px-5'}>
        <div className={inPanel ? 'mx-auto w-full max-w-[46rem] space-y-7 pb-6 pt-5' : 'mx-auto w-full max-w-[46rem] space-y-7 pb-8 pt-8'}>
          {header}
          {/* The replies are announced below, once stored: the log itself stays quiet. */}
          <MessageList messages={chat} streaming={busy} live="off" userMarkdown renderMessageHeader={renderHeader} renderMessageFooter={renderFooter} />
        </div>
      </div>
      {!isFollowing && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <Tooltip label="Scroll to bottom" side="top">
            <Button
              size="icon"
              className="pointer-events-auto !rounded-full shadow-[var(--shadow-pop)] [&_svg]:size-4"
              aria-label="Scroll to bottom"
              onClick={jumpToBottom}
            >
              <ArrowDown />
            </Button>
          </Tooltip>
        </div>
      )}
      <div aria-live="polite" className="sr-only">
        {said.items.map((item) => (
          <p key={item.id}>{item.text}</p>
        ))}
      </div>
    </div>
  );
}

/** Why the last call failed; a stored message without its replies can be answered again. */
export function ThreadFailure({
  failure,
  unanswered,
  busy,
  onRetry,
  onDismiss,
}: {
  failure: string | null;
  unanswered: OutgoingMessage | null;
  busy: boolean;
  onRetry: (message: OutgoingMessage) => void;
  onDismiss: () => void;
}) {
  if (failure === null || unanswered === null) return <ErrorNotice className="mb-2" message={failure} onDismiss={onDismiss} />;
  return (
    <Notice
      tone="danger"
      role="alert"
      className="mb-2"
      action={
        <span className="flex gap-1">
          <Button variant="ghost" size="sm" className="-my-1 h-6" disabled={busy} onClick={() => onRetry(unanswered)}>
            Retry
          </Button>
          <Button variant="ghost" size="sm" className="-my-1 h-6" onClick={onDismiss}>
            Dismiss
          </Button>
        </span>
      }
    >
      <CircleAlert className="mt-px" />
      <span>No reply: {failure}</span>
    </Notice>
  );
}
