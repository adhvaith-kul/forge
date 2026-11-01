// The room stages' workspaces (StageWorkspace): the stage's output (`main`) and its conversation (`column`). Every
// stage starts with the conversation in the centre (the owner's choice; ⌘\ or the Swap button puts the output there,
// and each stage remembers its own layout). The store and the stage bodies read the ids and defaults from here.
import { centrePane, revealPane, type Centre } from './ui/StageWorkspace.tsx';

export interface WorkspaceDef { id: string; share: number; centre: Centre }
export const WORKSPACES = {
  define: { id: 'define', share: 0.382, centre: 'column' },
  design: { id: 'design', share: 0.382, centre: 'column' },
  plan: { id: 'plan', share: 0.382, centre: 'column' },
} as const satisfies Record<string, WorkspaceDef>;
export type RoomStage = keyof typeof WORKSPACES;

const defaults = (w: WorkspaceDef) => ({ share: w.share, centre: w.centre });
/** Bring a stage's output on screen without swapping (a document chip, the Inbox, a link). */
export function revealOutput(stage: RoomStage) { const w = WORKSPACES[stage]; revealPane(w.id, 'main', defaults(w)); }
/** Bring a stage's conversation on screen without swapping (e.g. "Ask the Tech Lead"). */
export function revealConversation(stage: RoomStage) { const w = WORKSPACES[stage]; revealPane(w.id, 'column', defaults(w)); }
/** Put a stage's output in the centre (a deliberate review action, e.g. "Review changes"). */
export function centreOutput(stage: RoomStage) { const w = WORKSPACES[stage]; centrePane(w.id, 'main', defaults(w)); }
