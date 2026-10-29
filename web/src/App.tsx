import { useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { DocsPane } from './components/DocsPane.tsx';
import { CreateGroupDialog, CreateProjectDialog, GroupSettingsDialog, NewDiscussionDialog, ProvidersDialog } from './components/Dialogs.tsx';
import { connectEvents, loadInitial, setState, toast, toggleDocs, useStore } from './store.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { token } from './api.ts';
import { ConfirmHost, Toast, TooltipLayer } from './ui/index.ts';

type Dialog = { kind: 'project' } | { kind: 'group'; projectId: string } | { kind: 'settings'; participantId?: string } | { kind: 'providers' } | { kind: 'briefing' }
  | { kind: 'discussion' } | null;

export function App() {
  const [dialog, setDialog] = useState<Dialog>(null);
  const toastMsg = useStore(s => s.toast);
  const connection = useStore(s => s.connection);
  const sidebarOpen = useStore(s => s.sidebarOpen);
  const docsOpen = useStore(s => s.docsOpen);

  useEffect(() => {
    if (!token) { toast('Missing session token. Open the app from the URL printed by the server.'); return; }
    connectEvents();
    loadInitial().catch(e => toast((e as Error).message));
  }, []);

  const close = () => setDialog(null);
  return (
    <div className={`app${docsOpen ? ' with-docs' : ''}`}>
      <Sidebar onNewProject={() => setDialog({ kind: 'project' })} onNewGroup={projectId => setDialog({ kind: 'group', projectId })}
        onProviders={() => setDialog({ kind: 'providers' })} onNewDiscussion={() => setDialog({ kind: 'discussion' })} />
      {sidebarOpen && <div className="scrim" onClick={() => setState({ sidebarOpen: false })} aria-hidden="true" />}
      <Chat onSettings={participantId => setDialog({ kind: 'settings', participantId })} onBriefing={() => setDialog({ kind: 'briefing' })}
        onProviders={() => setDialog({ kind: 'providers' })} onNewDiscussion={() => setDialog({ kind: 'discussion' })} />
      {docsOpen && <div className="pane-scrim" onClick={toggleDocs} aria-hidden="true" />}
      <DocsPane />
      {connection === 'down' && <div className="conn-banner" role="status">Reconnecting to the local server…</div>}
      {toastMsg && <Toast kind={toastMsg.kind} text={toastMsg.text} />}
      {/* E4: a new project goes straight on to creating its first group. */}
      {dialog?.kind === 'project' && <CreateProjectDialog onClose={close} onCreated={projectId => setDialog({ kind: 'group', projectId })} />}
      {dialog?.kind === 'discussion' && <NewDiscussionDialog onClose={close} />}
      {dialog?.kind === 'group' && <CreateGroupDialog projectId={dialog.projectId} onClose={close} />}
      {dialog?.kind === 'settings' && <GroupSettingsDialog onClose={close} participantId={dialog.participantId} />}
      {dialog?.kind === 'providers' && <ProvidersDialog onClose={close} />}
      {dialog?.kind === 'briefing' && <BriefingDialog onClose={close} />}
      <ConfirmHost />
      <TooltipLayer />
    </div>
  );
}
