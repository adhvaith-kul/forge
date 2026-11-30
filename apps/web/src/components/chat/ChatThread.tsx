import { useEffect, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowDown, CircleAlert } from 'lucide-react';
import type { ModelFamily, Project, RailUpdateMeta, StudioMessage, Turn } from '#shared';
import type { LiveStore } from '../../live.ts';
import { announcer } from '../../shell/announcements.ts';
import { composerDrafts, getComposerDraft, subscribeComposerDrafts } from '../../shell/composerDrafts.ts';
import { isEntry, outgoing, type OutgoingEntry } from '../../shell/outgoing.ts';
import type { OutgoingMessage, StudioRequest } from '../../shell/studioRequests.ts';
import { Button, Notice, Tooltip } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { AgentMessage, LiveTurnRow, UnsentMessage, UserMessage } from './Timeline.tsx';
import { announce } from './announce.ts';
import { useFollow } from './useFollow.ts';

const NONE: readonly StudioMessage[] = [];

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
  const { scrollRef, contentRef, following, scrollToBottom, hold } = useFollow(threadId);
  const unsent = useSyncExternalStore(outgoing.subscribe, outgoing.get).filter((e) => e.threadId === threadId);
  /** Copies of the draft other windows had when this one was opened. */
  const copies = useSyncExternalStore(subscribeComposerDrafts, composerDrafts.left).filter((d) => d.threadId === threadId);
  const boxEmpty = useSyncExternalStore(subscribeComposerDrafts, () => getComposerDraft(threadId).text === '');
  const said = useSyncExternalStore(announcer.subscribe, () => announcer.get(threadId));
  const thread = messages ?? NONE;
  const busy = request !== null || turns.length > 0;
  const storedIds = new Set(thread.map((m) => m.meta.clientId));
  const repliedTurns = new Set(thread.map((m) => m.meta.turnId));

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

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} data-panel-scroll={inPanel ? 'end' : undefined} className={inPanel ? 'h-full overflow-y-auto px-4' : 'h-full overflow-y-auto px-5'}>
        <div ref={contentRef} className={inPanel ? 'mx-auto w-full max-w-[46rem] space-y-7 pb-6 pt-5' : 'mx-auto w-full max-w-[46rem] space-y-7 pb-8 pt-8'}>
          {header}
          {thread.map((m) =>
            m.authorKind === 'human' ? (
              <UserMessage key={m.id} text={m.text} message={m} />
            ) : (
              <AgentMessage key={m.id} message={m} project={project} canInspect={canInspect} onInspect={onInspect} onOpenPlan={onOpenPlan} onFold={hold} />
            ),
          )}
          {unsent.map((e) =>
            storedIds.has(e.clientId) ? null : request?.message && isEntry(e, request.message) ? (
              <UserMessage key={e.clientId} text={e.text} />
            ) : (
              // Whether it is stored shows once the thread is loaded.
              messages !== null && (
                <UnsentMessage
                  key={e.clientId}
                  text={e.text}
                  retry={{
                    off: e.gone ? 'Its side chat was deleted' : busy ? 'Wait for the current reply' : (actions.blocked?.(e) ?? null),
                    run: () => {
                      actions.send(threadId, e);
                      actions.focusBox();
                    },
                  }}
                  edit={{
                    off: boxEmpty ? null : 'The message box has text',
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
              )
            ),
          )}
          {messages !== null &&
            copies.map((d) => (
              <UnsentMessage
                key={d.rev}
                text={d.text}
                edit={{
                  off: boxEmpty ? null : 'The message box has text',
                  run: () => {
                    if (composerDrafts.editLeft(d.rev)) actions.focusBox();
                  },
                }}
                onDiscard={() => {
                  composerDrafts.discardLeft(d.rev);
                  actions.focusBox();
                }}
              />
            ))}
          {turns
            .filter((t) => !repliedTurns.has(t.turnId))
            .map((t) => (
              <LiveTurnRow key={t.turnId} {...t} project={project} model={modelOf(t.authorId)} store={store} />
            ))}
          {/* Sent, but no turn announced yet (or the event stream is down). */}
          {request !== null && request.kind !== 'approve' && request.authorId !== null && !request.turnSeen && turns.length === 0 && (
            <LiveTurnRow
              turnId={null}
              authorId={request.authorId}
              kind={request.kind}
              startedAt={request.startedAt}
              project={project}
              model={modelOf(request.authorId)}
              store={store}
            />
          )}
        </div>
      </div>
      {!following && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <Tooltip label="Scroll to bottom" side="top">
            <Button
              size="icon"
              className="pointer-events-auto !rounded-full shadow-[var(--shadow-pop)] [&_svg]:size-4"
              aria-label="Scroll to bottom"
              onClick={scrollToBottom}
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
