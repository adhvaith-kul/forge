import { lazy, useState, type FormEvent } from 'react';
import { MessageSquare, Pencil, Trash2 } from 'lucide-react';
import { NEW_SIDE_CHAT_TITLE, SIDE_CHAT_LIMITS, type SideChat } from '#shared';
import { api } from '../api.ts';
import { formatActor } from '../components/BrandIcons.tsx';
import { Modal, ModalFooter } from '../components/Modal.tsx';
import { Button, Field, Input } from '../components/ui/index.ts';
import { ErrorNotice, plural, relativeTime, useGuarded } from '../components/views/common.tsx';
import { useLive, sideLiveStore } from '../live.ts';
import { getComposerDraft } from '../shell/composerDrafts.ts';
import { outgoing } from '../shell/outgoing.ts';
import { applySideChat } from '../shell/sideChatRecords.ts';
import { unsentThreads } from '../shell/unsentThreads.ts';
import { sideChatSurface } from './panelState.ts';
import type { PanelKind } from './registry.tsx';
import { createSideChat, sideThreads } from './sideChats.ts';
import type { PanelContext, PanelData } from './types.ts';

const SideChatSurface = lazy(() => import('./surfaces/SideChatSurface.tsx'));

const find = (id: string, data: PanelData) => data.sideChats.find((c) => c.id === id);

/** Questions to one role beside the main thread. */
export const sideChat: PanelKind<'sidechat'> = {
  kind: 'sidechat',
  label: 'Side chat',
  icon: MessageSquare,
  shortcutKey: 'H',
  title: (surface, data) => find(surface.sideChatId, data)?.title ?? NEW_SIDE_CHAT_TITLE,
  availability: (space) => (space === 'studio' ? 'available' : 'hidden'),
  create: () => null,
  make: {
    label: NEW_SIDE_CHAT_TITLE,
    run: async (subject, update) => sideChatSurface((await createSideChat(subject.entityId, update)).id),
  },
  choices: (subject, data) =>
    subject.space === 'studio' ? data.sideChats.filter((c) => c.initiativeId === subject.entityId).map((c) => sideChatSurface(c.id)) : [],
  choiceDetail: (surface, data) => {
    const chat = find(surface.sideChatId, data);
    return chat ? `${formatActor(`agent:${chat.role}`).label} · ${relativeTime(chat.updatedAt)}` : '';
  },
  render: (surface, ctx) => {
    const chat = find(surface.sideChatId, ctx.data);
    return chat ? <SideChatSurface chat={chat} ctx={ctx} /> : null;
  },
  tabActions: [
    {
      id: 'rename',
      label: 'Rename',
      icon: Pencil,
      dialog: (surface, ctx, close) => {
        const chat = find(surface.sideChatId, ctx.data);
        return chat ? <RenameDialog chat={chat} ctx={ctx} close={close} /> : null;
      },
    },
    {
      id: 'delete',
      label: 'Delete',
      icon: Trash2,
      danger: true,
      dialog: (surface, ctx, close) => {
        const chat = find(surface.sideChatId, ctx.data);
        return chat ? <DeleteDialog chat={chat} ctx={ctx} close={close} /> : null;
      },
    },
  ],
};

function RenameDialog({ chat, ctx, close }: { chat: SideChat; ctx: PanelContext; close: () => void }) {
  const [title, setTitle] = useState(chat.title);
  const { busy, error, run } = useGuarded();

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    void run(async () => {
      const res = await api.renameSideChat(chat.id, title.trim());
      ctx.updateSideChats(chat.projectId, (chats) => applySideChat(chats, res.sideChat));
      close();
    });
  }

  return (
    <Modal open onClose={close} title="Rename side chat">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Title">
          <Input autoFocus value={title} maxLength={SIDE_CHAT_LIMITS.maxTitle} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <ErrorNotice message={error} />
        <ModalFooter>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !title.trim()}>
            Rename
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

function DeleteDialog({ chat, ctx, close }: { chat: SideChat; ctx: PanelContext; close: () => void }) {
  const { busy, error, run } = useGuarded();
  const running = useLive((s) => s.turns.some((t) => t.initiativeId === chat.id), sideLiveStore);
  const unsent = getComposerDraft(chat.id).text.trim() !== '' || outgoing.get().some((e) => e.threadId === chat.id);

  function remove() {
    void run(async () => {
      await unsentThreads.discard(chat.id, () => api.deleteSideChat(chat.id));
      sideThreads.drop(chat.id);
      close();
      // Its tabs close with it.
      ctx.updateSideChats(chat.projectId, (chats) => chats.filter((c) => c.id !== chat.id));
    });
  }

  return (
    <Modal
      open
      onClose={close}
      title="Delete side chat?"
      description={`“${chat.title}” and its ${plural(chat.messageCount, 'message')} will be deleted${unsent ? ', with the text that is not sent yet' : ''}. This can’t be undone.`}
    >
      <ErrorNotice className="mb-4" message={error} />
      <ModalFooter start={running ? 'Wait for the current reply' : undefined}>
        <Button onClick={close}>Cancel</Button>
        <Button variant="danger" disabled={busy || running} onClick={remove}>
          Delete
        </Button>
      </ModalFooter>
    </Modal>
  );
}
