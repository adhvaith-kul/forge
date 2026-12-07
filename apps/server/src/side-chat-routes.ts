import type { Hono } from 'hono';
import { SideChatInputSchema, SideChatPatchSchema, SideMessageInputSchema } from '#shared';
import type { Store } from '#store';
import type { StudioService } from '#studio';
import { sendClaiming } from './attachment-routes.ts';
import { optionalJson } from './task-routes.ts';

/** Side chats: questions to one role beside an initiative's thread. */
export function mountSideChatRoutes(
  app: Hono,
  { store, studio, afterDelete }: { store: Store; studio: StudioService; /** After a side chat is deleted. */ afterDelete?: () => void },
): void {
  const notFound = { error: 'This side chat was deleted' };

  app.get('/api/initiatives/:id/side-chats', (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    return c.json({ sideChats: store.sideChats.list(c.req.param('id')) });
  });

  app.post('/api/initiatives/:id/side-chats', async (c) => {
    if (!store.getInitiative(c.req.param('id'))) return c.json({ error: 'Initiative not found' }, 404);
    const { role } = SideChatInputSchema.parse(await optionalJson(c));
    return c.json({ sideChat: studio.createSideChat(c.req.param('id'), role) }, 201);
  });

  app.patch('/api/side-chats/:id', async (c) => {
    const { title } = SideChatPatchSchema.parse(await optionalJson(c));
    if (!store.sideChats.get(c.req.param('id'))) return c.json(notFound, 404);
    return c.json({ sideChat: studio.renameSideChat(c.req.param('id'), title) });
  });

  app.delete('/api/side-chats/:id', (c) => {
    if (!store.sideChats.get(c.req.param('id'))) return c.json(notFound, 404);
    studio.deleteSideChat(c.req.param('id'));
    afterDelete?.();
    return c.json({ ok: true });
  });

  app.post('/api/side-chats/:id/cancel', (c) => {
    if (!store.sideChats.get(c.req.param('id'))) return c.json(notFound, 404);
    return c.json(studio.cancelSideChatTurn(c.req.param('id')));
  });

  app.get('/api/side-chats/:id/messages', (c) => {
    const sideChat = store.sideChats.get(c.req.param('id'));
    if (!sideChat) return c.json(notFound, 404);
    return c.json({ messages: store.sideChats.messages(sideChat.id) });
  });

  app.post('/api/side-chats/:id/messages', async (c) => {
    const body = SideMessageInputSchema.parse(await optionalJson(c));
    if (!store.sideChats.get(c.req.param('id'))) return c.json(notFound, 404);
    return c.json(await sendClaiming(c, body.attachments, () => studio.sendSideMessage({ sideChatId: c.req.param('id'), ...body })));
  });
}
