import { useEffect, useState, useSyncExternalStore } from 'react';
import { Square } from 'lucide-react';
import type { SideChat } from '#shared';
import { api } from '../../api.ts';
import { PROVIDER_FAMILY } from '../../components/BrandIcons.tsx';
import { announceNew } from '../../components/chat/announce.ts';
import { AttachmentDropZone } from '../../components/chat/AttachmentDropZone.tsx';
import { ChatThread, ThreadFailure } from '../../components/chat/ChatThread.tsx';
import { MessageBox } from '../../components/chat/MessageBox.tsx';
import { ErrorNotice, useGuarded } from '../../components/views/common.tsx';
import { Button } from '../../components/ui/index.ts';
import { sideLiveStore, useLive } from '../../live.ts';
import { outgoing } from '../../shell/outgoing.ts';
import { applySideChat } from '../../shell/sideChatRecords.ts';
import { ReplyFailed, type OutgoingMessage } from '../../shell/studioRequests.ts';
import { sessionSurface } from '../panelState.ts';
import { sideRequests, sideThreads, takeFocus } from '../sideChats.ts';
import type { PanelContext } from '../types.ts';

/** Questions to one role beside the main thread: the same timeline and message box, with a single recipient. */
export default function SideChatSurface({ chat, ctx }: { chat: SideChat; ctx: PanelContext }) {
  const { id } = chat;
  const { project } = ctx;
  const messages = useSyncExternalStore(sideThreads.subscribe, () => sideThreads.get(id));
  const { request, error: failure, unanswered } = useSyncExternalStore(sideRequests.subscribe, () => sideRequests.get(id));
  const turns = useLive((s) => s.turns, sideLiveStore).filter((t) => t.initiativeId === id);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const busy = request !== null || turns.length > 0;
  const stopping = useGuarded();
  /** Who answers: as asked while the first question is on its way, then as the chat says. */
  const role = request?.message?.targets[0] ?? chat.role;
  /** The first question decided who answers. */
  const decided = chat.messageCount > 0 || (messages !== null && messages.length > 0);

  // Loads again when the chat changed: live messages may have been missed.
  useEffect(() => {
    let live = true;
    api
      .listSideMessages(id)
      .then((r) => {
        sideThreads.loaded(id, r.messages);
        if (live) setLoadError(null);
      })
      .catch((e) => {
        if (live) setLoadError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [id, chat.updatedAt]);

  // Just created here: ready to type, unless the user went on to something else.
  useEffect(() => {
    const at = document.activeElement;
    const free = at === null || at === document.body || at.closest('[data-panel-body]') !== null;
    if (takeFocus(id) && free) setFocusSeq((n) => n + 1);
  }, [id]);

  /** Sends an outgoing question, or a stored one whose reply failed. Under its own id it is never stored twice. */
  function send(sideChatId: string, message: OutgoingMessage, stored = false) {
    const asked = message.targets[0]!;
    void sideRequests.run(sideChatId, { kind: 'chat', message, authorId: `agent:${asked}`, stored }, async () => {
      // Its attachments go by id, in order; a question asked again has the same ones.
      const attachments = message.attachments?.map((a) => a.id);
      const res = await api.sendSideMessage(sideChatId, {
        text: message.text,
        role: asked,
        clientId: message.clientId,
        ...(attachments?.length ? { attachments } : {}),
      });
      const answered = res.reply ? [res.userMessage, res.reply] : [res.userMessage];
      outgoing.noteStored(res.userMessage);
      announceNew(sideChatId, sideThreads.get(sideChatId), answered);
      sideThreads.add(sideChatId, answered);
      ctx.updateSideChats(res.sideChat.projectId, (chats) => applySideChat(chats, res.sideChat));
      if (res.failed) throw new ReplyFailed(res.failed.error);
    });
  }

  const sessionIds = new Set(ctx.data.sessions.map((s) => s.sessionId));
  return (
    <AttachmentDropZone key={id} threadId={id} home={{ projectId: project.id, initiativeId: chat.initiativeId }} className="flex min-h-0 flex-1 flex-col">
      <ErrorNotice className="m-4 mb-0" message={messages === null ? loadError : null} />
      <ChatThread
        threadId={id}
        messages={messages}
        turns={turns}
        request={request}
        unsent={{
          send,
          blocked: (message) => (decided && message.targets[0] !== chat.role ? 'Another role answers in this side chat' : null),
          settled: (clientId) => sideRequests.dismissMessage(id, clientId),
          focusBox: () => setFocusSeq((n) => n + 1),
        }}
        project={project}
        store={sideLiveStore}
        modelOf={(authorId) => {
          const cfg = project.settings.roles?.[authorId.replace(/^agent:/, '')];
          return cfg ? { family: PROVIDER_FAMILY[cfg.provider], model: cfg.model } : null;
        }}
        canInspect={(sessionId) => sessionIds.has(sessionId)}
        onInspect={(sessionId) => ctx.open(sessionSurface(sessionId))}
        inPanel
      />
      <div className="shrink-0 px-3 pb-3">
        <div className="mx-auto w-full max-w-[46rem]">
          <ThreadFailure
            failure={failure}
            unanswered={unanswered}
            busy={busy}
            onRetry={(message) => send(id, message, true)}
            onDismiss={() => sideRequests.dismiss(id)}
          />
          <ErrorNotice className="mb-2" message={stopping.error} onDismiss={() => stopping.setError(null)} />
          {turns.length > 0 && (
            <div className="mb-2 flex justify-end">
              <Button size="sm" disabled={stopping.busy} onClick={() => void stopping.run(() => api.cancelSideChatTurn(id))}>
                <Square className="fill-current" aria-hidden />
                {stopping.busy ? 'Stopping…' : 'Stop'}
              </Button>
            </div>
          )}
          <MessageBox
            key={id}
            threadId={id}
            initiativeId={chat.initiativeId}
            project={project}
            running={busy}
            onSend={send}
            focusSeq={focusSeq}
            single={{ role, fixed: decided || request !== null }}
          />
        </div>
      </div>
    </AttachmentDropZone>
  );
}
