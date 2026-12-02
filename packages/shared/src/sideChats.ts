import { z } from 'zod';
import type { StudioMessage, Turn } from './types.ts';
import { MessageAttachmentIdsSchema } from './attachments.ts';

// ---------------------------------------------------------------------------
// Side chats: asking one Studio role something without adding to the main thread
// ---------------------------------------------------------------------------

export const SIDE_CHAT_LIMITS = { maxPerInitiative: 50, maxMessages: 200, maxTitle: 60 } as const;

export const SideChatRoleSchema = z.enum(['pm', 'architect', 'designer']);
export type SideChatRole = z.infer<typeof SideChatRoleSchema>;

/** Its title until the first question, whose first characters become the title. */
export const NEW_SIDE_CHAT_TITLE = 'New side chat';

export interface SideChat {
  id: string;
  projectId: string;
  initiativeId: string;
  /** Who answers. Fixed by the first question. */
  role: SideChatRole;
  title: string;
  messageCount: number;
  createdAt: string;
  /** Last message or rename. */
  updatedAt: string;
}

export interface SideChatMessage extends StudioMessage {
  sideChatId: string;
}

/** One side-chat model call in flight. */
export interface SideTurn extends Turn {
  sideChatId: string;
}

/** `POST /api/initiatives/:id/side-chats`. Without a role, the lead of the initiative's phase answers. */
export const SideChatInputSchema = z.object({ role: SideChatRoleSchema.optional() }).strict();

/** `PATCH /api/side-chats/:id`. */
export const SideChatPatchSchema = z.object({ title: z.string().trim().min(1).max(SIDE_CHAT_LIMITS.maxTitle) }).strict();

/**
 * `POST /api/side-chats/:id/messages`. Sending the same `clientId` again never stores the message twice.
 * `role` is who the question is for: the first question decides it, a later one must name the same role.
 */
export const SideMessageInputSchema = z
  .object({
    text: z.string().trim().max(20_000),
    role: SideChatRoleSchema.optional(),
    clientId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    /** Ids from `POST /api/attachments`. A message has text, attachments, or both. */
    attachments: MessageAttachmentIdsSchema.optional(),
  })
  .strict()
  .refine((m) => m.text !== '' || (m.attachments?.length ?? 0) > 0, { message: 'Write a message or attach something', path: ['text'] });
export type SideMessageInput = z.infer<typeof SideMessageInputSchema>;

/** The message is stored; `failed` says why there is no reply. Repeating the request gives the missing reply. */
export interface SideMessageResult {
  /** As it is now: the first question names it and fixes its role. */
  sideChat: SideChat;
  userMessage: SideChatMessage;
  reply: SideChatMessage | null;
  failed: { authorId: string; error: string } | null;
}
