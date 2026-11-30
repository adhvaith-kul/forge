import type { SideChat } from '#shared';

/**
 * The shown side chats (last used first) with a record the server answered with. An answer may come late: only a
 * record newer than the one shown changes anything, and one of a chat that is not shown any more (deleted meanwhile)
 * does not bring it back, unless it was just `created`. Pure.
 */
export function applySideChat(chats: SideChat[], record: SideChat, created = false): SideChat[] {
  const shown = chats.find((c) => c.id === record.id);
  if (shown ? record.updatedAt <= shown.updatedAt : !created) return chats;
  return [record, ...chats.filter((c) => c !== shown)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
