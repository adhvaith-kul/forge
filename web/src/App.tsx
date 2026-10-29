import { useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { DocsPane } from './components/DocsPane.tsx';
import { CreateGroupDialog, CreateProjectDialog, GroupSettingsDialog, ProvidersDialog } from './components/Dialogs.tsx';
import { connectEvents, loadInitial, setState, toast, useStore } from './store.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { token } from './api.ts';

type Dialog = { kind: 'project' } | { kind: 'group'; projectId: string } | { kind: 'settings' } | { kind: 'providers' } | { kind: 'briefing' } | null;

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
        onProviders={() => setDialog({ kind: 'providers' })} />
      {sidebarOpen && <div className="scrim" onClick={() => setState({ sidebarOpen: false })} aria-hidden="true" />}
      <Chat onSettings={() => setDialog({ kind: 'settings' })} />
      <DocsPane onBriefing={() => setDialog({ kind: 'briefing' })} />
      {connection === 'down' && <div className="conn-banner" role="status">Reconnecting to the local server…</div>}
      {toastMsg && <div className={`toast ${toastMsg.kind}`} role="alert">{toastMsg.text}</div>}
      {dialog?.kind === 'project' && <CreateProjectDialog onClose={close} />}
      {dialog?.kind === 'group' && <CreateGroupDialog projectId={dialog.projectId} onClose={close} />}
      {dialog?.kind === 'settings' && <GroupSettingsDialog onClose={close} />}
      {dialog?.kind === 'providers' && <ProvidersDialog onClose={close} />}
      {dialog?.kind === 'briefing' && <BriefingDialog onClose={close} />}
    </div>
  );
}
