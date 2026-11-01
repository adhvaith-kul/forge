// A room's page (Define, Design, and Plan's Chat view): the shared PageHeader over the stage body.
//  - Define is built on the shell's building blocks (the reference example in docs/DESIGN.md → How to build a stage
//    body): view switch Spec | Chat; Spec = the spec as the main surface and the conversation in a StageWorkspace column;
//    Chat = the conversation full width.
//  - Design has its own body (components/design/DesignRoom.tsx): Screens · Document · Chat.
//  - Plan still shows the conversation full width with the LEGACY side pane beside it (App.tsx renders DocsPane for
//    it). Its stage builder replaces this with its own body; nothing new should use the side pane.
import { activeProject, openRoadmapView, openRoomView, openStage, setDefineView, toggleDocs, useStore, type StageId } from '../store.ts';
import { STAGE_NAME, STAGE_NUMBER } from '../routes.ts';
import { Button, ColumnToggle, EmptyState, HeaderActivity, IconButton, PageHeader, StageWorkspace, type PageHeaderViews } from '../ui/index.ts';
import { ChapterMenu, RoomConversation, RoomParticipants, roomMenuItems, useRoomActivity, useRoomShortcuts } from './RoomConversation.tsx';
import { DocumentsTab } from './DocsPane.tsx';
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
  if (stage === 'design') return <DesignRoom {...actions} />;
  return <LegacyRoom {...actions} stage={stage} />;
}

/**
 * The room's header: "n Stage › Chapter n" (the room's own name in the tooltip), an optional view switch, the replies in
 * progress (Stop only when the conversation is not on screen; otherwise its activity line has it), the participants,
 * the chapter menu, and ⋯ with the room's own actions.
 */
function RoomHeader({ stage, actions, views, conversationVisible, extra }: {
  stage: StageId; actions: ChatActions; views?: PageHeaderViews<string>; conversationVisible: boolean; extra?: ReactNode;
}) {
  const room = useStore(s => openRoomView(s));
  const groupView = useStore(s => s.groupView);
  const d = useStore(s => s.discussionView?.discussion);
  const chapter = room?.chapters.find(c => c.id === d?.id);
  const activity = useRoomActivity();
  return (
    <PageHeader n={STAGE_NUMBER[stage]} title={STAGE_NAME[stage]} titleTip={`${room?.name ?? groupView?.group.name ?? ''} chat`}
      object={chapter ? `Chapter ${chapter.n}` : undefined} objectTip={chapter ? `The current chapter of the ${room?.name} chat` : undefined}
      views={views}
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
        ? <RoomConversation variant="full" onProviders={actions.onProviders} />
        : <StageWorkspace id="define" mainLabel="Spec" columnLabel="Conversation" defaultWidth={520}
            columnHeader={<><span className="ws-column-name">Chat</span>{chapter && <span className="ws-column-meta">Chapter {chapter.n}</span>}</>}
            main={<div className="ws-doc"><DocumentsTab /></div>}
            column={<RoomConversation variant="column" onProviders={actions.onProviders} />} />}
    </main>
  );
}

/** LEGACY (until the Design and Plan stage bodies replace it): the conversation full width, the old side pane beside it. */
function LegacyRoom({ stage, ...actions }: ChatActions & { stage: StageId }) {
  return (
    <main className="chat page-main" aria-label={STAGE_NAME[stage]}>
      <RoomHeader stage={stage} actions={actions} views={stage === 'plan' ? planViews('room') as PageHeaderViews<string> : undefined}
        conversationVisible extra={<LegacyPaneToggle />} />
      <RoomConversation variant="full" onProviders={actions.onProviders} />
    </main>
  );
}

/**
 * Plan has one stage and two views: the Engineering chat, where the technical design is discussed and work is broken
 * into steps, and the Roadmap, the full editor. Both headers use this switch.
 */
export function planViews(value: 'room' | 'roadmap'): PageHeaderViews<'room' | 'roadmap'> {
  return {
    label: 'Plan view', value,
    options: [{ value: 'roadmap', label: 'Roadmap' }, { value: 'room', label: 'Chat' }],
    onChange: v => { if (v !== value) { if (v === 'roadmap') openRoadmapView(); else openStage('plan'); } },
  };
}

/** LEGACY: shows or hides the old side pane (Design and Plan rooms only, until their stage bodies replace it). */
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
