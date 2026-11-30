import type { ArchitectureDraft, BlueprintDoc, ContextSnapshot, InboxItem, Initiative, MockupScreen, Project, SideChat, Task } from '#shared';
import type { SubjectPanel, Surface } from './panelState.ts';

/** The spaces that have a side panel. */
export type PanelSpace = 'studio' | 'build' | 'inbox' | 'blueprint';

/** What a panel belongs to: the selected initiative, task or Inbox item, or the project's Blueprint. */
export interface PanelSubject {
  space: PanelSpace;
  /** `initiative:<id>`, `task:<id>`, `inbox:<id>` or `blueprint`. */
  key: string;
  /** The initiative, task, Inbox item or (Blueprint) project id. */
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
  /** Every initiative's side chats, last used first. */
  sideChats: SideChat[];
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
  /**
   * Goes to Blueprint with this selection (`doc:<id>` / `mockup:<id>`). From Blueprint's own panel it swaps: what
   * the main column showed takes the tab's place.
   */
  openInBlueprint: (selection: string) => void;
  /** Blueprint: what its main column shows (`doc:<id>` / `mockup:<id>`); null elsewhere. */
  mainSelection: string | null;
  /** A change this client made to a project's side chats, shown before the next load. */
  updateSideChats: UpdateSideChats;
  /** The panel fills the main column's place (xl and up). */
  maximized: boolean;
  setMaximized: (maximized: boolean) => void;
}

export type UpdateSideChats = (projectId: string, change: (chats: SideChat[]) => SideChat[]) => void;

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
  mainSelection: string | null;
  updateSideChats: UpdateSideChats;
  /** Set in Studio: its plan surfaces edit through it. Elsewhere plan surfaces are read-only. */
  plan: StudioPlanHost | null;
}

export type Availability = 'hidden' | { disabledReason: string } | 'available';
