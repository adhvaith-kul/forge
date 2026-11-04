// A room's page (Define, Design, Plan): the shared PageHeader over the stage body.
//  - Define is built on the shell's building blocks (the reference example in docs/DESIGN.md → How to build a stage
//    body): a ChatLayout with the conversation and the spec (Spec.tsx: outline, changed sections, approval bar) in
//    chat, split or full view (ChatGPT's model), chat view first.
//  - Plan is its own body (components/Plan.tsx): Roadmap · Technical design, beside the Engineering chat.
//  - Design is its own body (components/design/DesignRoom.tsx): Screens · Document, beside the Design chat.
import { activeProject, openRoomView, useStore, type StageId } from '../store.ts';
import { PlanRoom } from './Plan.tsx';
import { STAGE_NAME, STAGE_NUMBER } from '../routes.ts';
import { Button, EmptyState, HeaderActivity, OutputChip, PageHeader, ChatLayout, useChatView, useWidth, type PageHeaderViews } from '../ui/index.ts';
import { ChapterActions, ChapterCrumb, RoomConversation, RoomParticipants, roomMenuItems, useRoomActivity, useRoomShortcuts } from './RoomConversation.tsx';
import { chapterActionsFolded } from '../layout.ts';
import { DefineWelcome, SpecWorkspace } from './Spec.tsx';
import { chatLayoutId } from '../chatLayouts.ts';
import { specChip } from '../outputChips.ts';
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
  if (stage === 'plan') return <PlanRoom {...actions} />;
  if (stage === 'design') return <DesignRoom {...actions} />;
  return <DefineRoom {...actions} />;
}

/**
 * The room's header: the breadcrumb `▢ Project ▾ / Stage / Chapter n ▾` (the room's own name in the stage's tooltip; the
 * chapter segment switches chapters), an optional view switch, the replies in progress (Stop only when the conversation
 * is not on screen; otherwise its activity line has it), the agents' avatar stack, the chapter actions (Wrap up, Close
 * chapter: icon buttons, in ⋯ below the fold width), and ⋯ with the room's own actions.
 */
export function RoomHeader({ stage, actions, views, conversationVisible, extra, meta }: {
  stage: StageId; actions: ChatActions; views?: PageHeaderViews<string>; conversationVisible: boolean; extra?: ReactNode; meta?: string;
}) {
  const room = useStore(s => openRoomView(s));
  const groupView = useStore(s => s.groupView);
  const activity = useRoomActivity();
  const [headRef, headW] = useWidth();
  const folded = chapterActionsFolded(headW);
  return (
    <PageHeader headRef={headRef} n={STAGE_NUMBER[stage]} title={STAGE_NAME[stage]} titleTip={`${room?.name ?? groupView?.group.name ?? ''} chat`}
      object={<ChapterCrumb />}
      views={views} meta={meta}
      activity={<HeaderActivity count={activity.count} label={activity.count === 1 ? 'reply' : 'replies'}
        onStop={conversationVisible ? undefined : activity.stop} />}
      actions={<>{extra}<RoomParticipants onSettings={actions.onSettings} />{!folded && <ChapterActions />}</>}
      menuLabel="Chat actions"
      menu={() => roomMenuItems({ onBriefing: actions.onBriefing, onSettings: () => actions.onSettings(), chapterActions: folded })} />
  );
}

/**
 * Define: the conversation and the spec, in chat, split or full view (ChatLayout). The spec's bar (its switcher, state,
 * changes and Approve vN) comes from the spec itself (OutputBar); in chat view the header's chip shows its state.
 */
function DefineRoom(actions: ChatActions) {
  const pid = useStore(s => s.activeProjectId);
  const id = chatLayoutId(pid, 'define');
  // Define's output is the spec: until any document exists, chat view (the explicit rule; nothing to open).
  const hasOutput = useStore(s => s.docs.length > 0);
  const layout = useChatView(id, hasOutput);
  const roomDoc = useStore(s => s.docs.find(d => d.id === s.roomDocId) ?? null);
  // The spec is prose (the box floats over it in full view); with the Notes panel beside it, it docks (A1).
  const notesOpen = useStore(s => s.sectionNotesOpen);
  const chip = specChip(roomDoc);
  return (
    <main className="chat page-main" aria-label="Define">
      <RoomHeader stage="define" actions={actions} conversationVisible={layout.shown !== 'output'} extra={<OutputChip id={id} hasOutput={hasOutput} {...chip} />} />
      <ChatLayout id={id} hasOutput={hasOutput} prose={!notesOpen} outputLabel="Spec"
        output={<SpecWorkspace />}
        conversation={<RoomConversation onProviders={actions.onProviders} welcome={<DefineWelcome />} />} />
    </main>
  );
}

/** No project open (or still loading): the welcome. Every project has its rooms, so there is always one to open. */
export function EmptyMain({ onNewProject }: { onNewProject?: () => void }) {
  const project = useStore(activeProject);
  const loaded = useStore(s => s.loaded);
  return (
    <main className="chat page-main">
      <PageHeader title={project ? undefined : 'Assembly Line'} actions={<UsageMeter />} />
      {!loaded || project ? <EmptyState>Loading…</EmptyState>
        : <EmptyState icon="plus" title="Welcome to Assembly Line">
            Each project is a separate workspace with its own chats, documents and knowledge.
            {onNewProject && <div><Button variant="primary" onClick={onNewProject}>New project</Button></div>}
          </EmptyState>}
    </main>
  );
}
