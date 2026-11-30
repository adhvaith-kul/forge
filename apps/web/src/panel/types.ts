import type { ArchitectureDraft, BlueprintDoc, ContextSnapshot, InboxItem, Initiative, MockupScreen, Project, Task } from '#shared';
import type { SubjectPanel, Surface } from './panelState.ts';

/** The spaces that have a side panel. */
export type PanelSpace = 'studio' | 'build' | 'inbox';

/** What a panel belongs to: the selected initiative, task or Inbox item. */
export interface PanelSubject {
  space: PanelSpace;
  /** `initiative:<id>`, `task:<id>` or `inbox:<id>`. */
  key: string;
  /** The initiative, task or Inbox item id. */
  entityId: string;
}

/** The loaded project data panel surfaces read. */
export interface PanelData {
  project: Project;
  initiatives: Initiative[];
  tasks: Task[];
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  /** Open Inbox items. */
  inbox: InboxItem[];
  sessions: ContextSnapshot[];
}

/** The panel of the current subject plus its actions (each one applies a `panelState` function). */
export interface PanelHandle {
  subject: PanelSubject;
  panel: SubjectPanel;
  open: (surface: Surface) => void;
  openProactive: (surface: Surface, expectedSeq: number) => void;
  close: (id: string) => void;
  closeOthers: (id: string) => void;
  /** `null` shows the launcher while the tabs stay. */
  activate: (id: string | null) => void;
  setOpen: (open: boolean) => void;
}

/** What App hands a view that has a panel subject. */
export interface PanelHost {
  handle: PanelHandle;
  data: PanelData;
  /** Goes to Blueprint with this selection (`doc:<id>` / `mockup:<id>`). */
  openInBlueprint: (selection: string) => void;
}

export type ArchitecturePatch = Partial<Pick<ArchitectureDraft, 'verification' | 'proposedTasks' | 'simplicityCuts'>>;

/** Studio's live plan state for its selected initiative: optimistic writes, decisions and the composer. */
export interface StudioPlanHost {
  initiative: Initiative;
  /** This initiative's decisions, open and resolved. */
  decisions: InboxItem[];
  /** Absent while the plan must not change (its approval is in flight). */
  onPatchDraft?: (patch: ArchitecturePatch) => void;
  onResolveDecision: (id: string, optionId: string) => Promise<boolean>;
  onAskWhy: (text: string, target: 'pm' | 'architect') => void;
}

/** Everything a surface renders with. */
export interface PanelContext {
  project: Project;
  data: PanelData;
  onRefresh: () => void;
  /** Opens a surface in this panel (links inside surfaces). */
  open: (surface: Surface) => void;
  openInBlueprint: (selection: string) => void;
  /** Set in Studio: its plan surfaces edit through it. Elsewhere plan surfaces are read-only. */
  plan: StudioPlanHost | null;
}

export type Availability = 'hidden' | { disabledReason: string } | 'available';
