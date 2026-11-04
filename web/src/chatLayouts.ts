// The room stages' chat layouts (ui/ChatLayout.tsx): the conversation with the stage's output in chat, split or full
// view (ChatGPT's model). Every stage starts in chat view (the owner's choice) and each project's stage remembers its
// own view (one project's split never opens another's). The store and the stage bodies read the ids from here.
import { openConversation, openOutput, setChatView } from './ui/ChatLayout.tsx';

export const ROOM_STAGES = ['define', 'design', 'plan'] as const;
export type RoomStage = typeof ROOM_STAGES[number];

/** A project's stage layout id (`<project>.<stage>`; stored as `al.chat.<project>.<stage>`). */
export const chatLayoutId = (projectId: string | null, stage: RoomStage) => (projectId ? `${projectId}.${stage}` : stage);

/** Bring a stage's output on screen (a document chip, the Inbox, a link): chat view becomes split. */
export function revealOutput(projectId: string | null, stage: RoomStage) { openOutput(chatLayoutId(projectId, stage)); }
/** Bring a stage's conversation on screen (e.g. "Ask the Tech Lead"): full view becomes split. */
export function revealConversation(projectId: string | null, stage: RoomStage) { openConversation(chatLayoutId(projectId, stage)); }
/** A deliberate review (e.g. "Review changes"): the output in full view. */
export function reviewOutput(projectId: string | null, stage: RoomStage) { setChatView(chatLayoutId(projectId, stage), 'output'); }
