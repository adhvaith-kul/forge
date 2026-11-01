// The room stages' chat layouts (ui/ChatLayout.tsx): the conversation with the stage's output in chat, split or full
// view (ChatGPT's model). Every stage starts in chat view (the owner's choice) and remembers its own view. The store and
// the stage bodies read the ids from here.
import { openConversation, openOutput, setChatView } from './ui/ChatLayout.tsx';

export const CHAT_LAYOUTS = { define: { id: 'define' }, design: { id: 'design' }, plan: { id: 'plan' } } as const;
export type RoomStage = keyof typeof CHAT_LAYOUTS;

/** Bring a stage's output on screen (a document chip, the Inbox, a link): chat view becomes split. */
export function revealOutput(stage: RoomStage) { openOutput(CHAT_LAYOUTS[stage].id); }
/** Bring a stage's conversation on screen (e.g. "Ask the Tech Lead"): full view becomes split. */
export function revealConversation(stage: RoomStage) { openConversation(CHAT_LAYOUTS[stage].id); }
/** A deliberate review (e.g. "Review changes"): the output in full view. */
export function reviewOutput(stage: RoomStage) { setChatView(CHAT_LAYOUTS[stage].id, 'output'); }
