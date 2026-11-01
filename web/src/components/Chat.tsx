// A room's page (Define, Design, and Plan's Chat view): the shared PageHeader over the stage body.
//  - Define is built on the shell's building blocks (the reference example in docs/DESIGN.md → How to build a stage
//    body): view switch Spec | Chat; Spec = the spec workspace (Spec.tsx: outline, changed sections, approval bar) as the
//    main surface and the conversation in a StageWorkspace column; Chat = the conversation full width.
//  - Plan is its own body (components/Plan.tsx): Roadmap (the tree-table, details / Engineering chat / technical design in
//    the column) | Chat.
//  - Design is its own body (components/design/DesignRoom.tsx): Screens · Document · Chat.
//  No room uses the legacy side pane any more.
import { activeProject, openRoomView, openStage, setDefineView, toggleDocs, useStore, type StageId } from '../store.ts';
import { PlanRoom } from './Plan.tsx';
import { STAGE_NAME, STAGE_NUMBER } from '../routes.ts';
import { Button, ColumnToggle, EmptyState, HeaderActivity, IconButton, PageHeader, StageWorkspace, type PageHeaderViews } from '../ui/index.ts';
import { ChapterMenu, RoomConversation, RoomParticipants, roomMenuItems, useRoomActivity, useRoomShortcuts } from './RoomConversation.tsx';
import { DEFINE_COLUMN, DefineWelcome, SpecWorkspace } from './Spec.tsx';
import { UsageMeter } from './Usage.tsx';
import { DesignRoom } from './design/DesignRoom.tsx';
import type { ReactNode } from 'react';

export interface ChatActions {
  /** Open the room's settings; with a participant id, focused on that participant. */
  onSettings: (participantId?: string) => void;
  onBriefing: () => void;
  onProviders: () => void;
  onNewProject?: () => void;
}

export function Chat(actions: ChatActions) {
  const groupView = useStore(s => s.groupView);
  const room = useStore(s => openRoomView(s));
  useRoomShortcuts();
  if (!groupView) return <EmptyMain onNewProject={actions.onNewProject} />;
  const stage: StageId = room?.stage ?? groupView.group.stage ?? 'define';
  if (stage === 'define') return <DefineRoom {...actions} />;
  if (stage === 'plan') return <PlanRoom {...actions} />;
  if (stage === 'design') return <DesignRoom {...actions} />;
  return <LegacyRoom {...actions} stage={stage} />;
}

/**
 * The room's header: "n Stage › Chapter n" (the room's own name in the tooltip), an optional view switch, the replies in
 * progress (Stop only when the conversation is not on screen; otherwise its activity line has it), the participants,
 * the chapter menu, and ⋯ with the room's own actions.
 */
export function RoomHeader({ stage, actions, views, conversationVisible, extra, meta }: {
  stage: StageId; actions: ChatActions; views?: PageHeaderViews<string>; conversationVisible: boolean; extra?: ReactNode; meta?: string;
}) {
  const room = useStore(s => openRoomView(s));
  const groupView = useStore(s => s.groupView);
  const d = useStore(s => s.discussionView?.discussion);
  const chapter = room?.chapters.find(c => c.id === d?.id);
  const activity = useRoomActivity();
  return (
    <PageHeader n={STAGE_NUMBER[stage]} title={STAGE_NAME[stage]} titleTip={`${room?.name ?? groupView?.group.name ?? ''} chat`}
      object={chapter ? `Chapter ${chapter.n}` : undefined} objectTip={chapter ? `The current chapter of the ${room?.name} chat` : undefined}
      views={views} meta={meta}
      activity={<HeaderActivity count={activity.count} label={activity.count === 1 ? 'reply' : 'replies'}
        onStop={conversationVisible ? undefined : activity.stop} />}
      actions={<>{extra}<RoomParticipants onSettings={actions.onSettings} /><ChapterMenu /></>}
      menuLabel="Chat actions"
      menu={() => roomMenuItems({ onBriefing: actions.onBriefing, onSettings: () => actions.onSettings() })} />
  );
}

/** Define: Spec (the spec main, the conversation in a column) or Chat (the conversation full width). */
function DefineRoom(actions: ChatActions) {
  const view = useStore(s => s.defineView);
  const room = useStore(s => openRoomView(s));
  const d = useStore(s => s.discussionView?.discussion);
  const chapter = room?.chapters.find(c => c.id === d?.id);
  const views: PageHeaderViews<'spec' | 'chat'> = {
    label: 'Define view', value: view, onChange: setDefineView,
    options: [{ value: 'spec', label: 'Spec' }, { value: 'chat', label: 'Chat' }],
  };
  return (
    <main className="chat page-main" aria-label="Define">
      <RoomHeader stage="define" actions={actions} views={views as PageHeaderViews<string>} conversationVisible={view === 'chat'}
        extra={view === 'spec' ? <ColumnToggle id="define" label="Conversation" /> : undefined} />
      {view === 'chat'
        ? <RoomConversation variant="full" onProviders={actions.onProviders} welcome={<DefineWelcome />} />
        : <StageWorkspace id={DEFINE_COLUMN.id} mainLabel="Spec" columnLabel="Conversation" defaultWidth={DEFINE_COLUMN.width}
            columnHeader={<><span className="ws-column-name">Chat</span>{chapter && <span className="ws-column-meta">Chapter {chapter.n}</span>}</>}
            main={<SpecWorkspace />}
            column={<RoomConversation variant="column" onProviders={actions.onProviders} welcome={<DefineWelcome />} />} />}
    </main>
  );
}

/** LEGACY (until the Design stage body replaces it): the conversation full width, the old side pane beside it. */
function LegacyRoom({ stage, ...actions }: ChatActions & { stage: StageId }) {
  return (
    <main className="chat page-main" aria-label={STAGE_NAME[stage]}>
      <RoomHeader stage={stage} actions={actions} conversationVisible extra={<LegacyPaneToggle />} />
      <RoomConversation variant="full" onProviders={actions.onProviders} />
    </main>
  );
}

/** LEGACY: shows or hides the old side pane (the Design room only, until its stage body replaces it). */
function LegacyPaneToggle() {
  const open = useStore(s => s.docsOpen);
  return <IconButton icon="pane" className="pane-toggle" onClick={toggleDocs} pressed={open} label={`${open ? 'Hide' : 'Show'} the side pane`} />;
}

/** No project open (or still loading): the welcome. Every project has its rooms, so there is always one to open. */
export function EmptyMain({ onNewProject }: { onNewProject?: () => void }) {
  const project = useStore(activeProject);
  const loaded = useStore(s => s.loaded);
  return (
    <main className="chat page-main">
      <PageHeader title={project?.name ?? 'Assembly Line'} actions={<UsageMeter />} />
      {!loaded || project ? <EmptyState>Loading…</EmptyState>
        : <EmptyState icon="plus" title="Welcome to Assembly Line">
            Each project is a separate workspace with its own chats, documents and knowledge.
            {onNewProject && <div><Button variant="primary" onClick={onNewProject}>New project</Button></div>}
          </EmptyState>}
    </main>
  );
}
