import { useCallback, useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { CreateProjectDialog, GroupSettingsDialog } from './components/Dialogs.tsx';
import { SettingsView } from './components/Settings.tsx';
import { ProjectSettingsDialog, usePaneShortcuts, useProjectShortcuts } from './components/Projects.tsx';
import { activeProject, connectEvents, inboxCount, loadInitial, openSettings, setState, setWindowWidth, toast, useStore } from './store.ts';
import { InboxPage } from './components/Inbox.tsx';
import { LibraryPage } from './components/Library.tsx';
import { CommandPalette } from './components/Palette.tsx';
import { sidebarMode } from './layout.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { UsageDashboard } from './components/Usage.tsx';
import { BuildView } from './components/Build.tsx';
import { token } from './api.ts';
import { ConfirmHost, Toast, TooltipLayer, configurePageHeader } from './ui/index.ts';

// The page header's sidebar button (narrow windows) opens the sidebar overlay.
configurePageHeader({ openSidebar: () => setState({ sidebarOpen: true }) });

type Dialog = { kind: 'project' } | { kind: 'settings'; participantId?: string } | { kind: 'briefing' } | { kind: 'projectSettings' } | { kind: 'palette' } | null;

export function App() {
  const [dialog, setDialog] = useState<Dialog>(null);
  const toastMsg = useStore(s => s.toast);
  const connection = useStore(s => s.connection);
  const sidebarOpen = useStore(s => s.sidebarOpen);
  const projectId = useStore(s => s.activeProjectId);
  const project = useStore(activeProject);
  const appView = useStore(s => s.appView);
  const windowW = useStore(s => s.windowW);
  const waiting = useStore(s => inboxCount(s));

  // The browser tab says how many things wait for the owner: "(n) Project · Assembly Line".
  useEffect(() => {
    document.title = project ? `${waiting ? `(${waiting}) ` : ''}${project.name} · Assembly Line` : 'Assembly Line';
  }, [project, waiting]);

  // The layout follows the window width (layout.ts); one update per frame while resizing.
  useEffect(() => {
    let frame = 0;
    const onResize = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setWindowWidth(window.innerWidth)); };
    window.addEventListener('resize', onResize);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('resize', onResize); };
  }, []);

  useEffect(() => {
    if (!token) { toast('Assembly Line could not verify this window. Open it from the address shown when Assembly Line started.'); return; }
    connectEvents();
    loadInitial().catch(e => toast((e as Error).message));
  }, []);

  const openPalette = useCallback(() => setDialog({ kind: 'palette' }), []);
  useProjectShortcuts(openPalette, dialog !== null);
  usePaneShortcuts(dialog !== null);

  const close = () => setDialog(null);
  // Provider sign-in and keys live in Settings → Accounts.
  const openAccounts = useCallback(() => openSettings('accounts'), []);
  return (
    <div className={`app sidebar-${sidebarMode(windowW)}${appView === 'usage' ? ' is-usage' : ''}${appView === 'roadmap' ? ' is-roadmap' : ''}${appView === 'work' ? ' is-work' : ''}${appView === 'settings' ? ' is-settings' : ''}${appView === 'inbox' ? ' is-inbox' : ''}${appView === 'library' ? ' is-library' : ''}`}>
      <Sidebar onNewProject={() => setDialog({ kind: 'project' })}
        onProjectSettings={() => setDialog({ kind: 'projectSettings' })} onPalette={openPalette} />
      {sidebarOpen && <div className="scrim" onClick={() => setState({ sidebarOpen: false })} aria-hidden="true" />}
      {appView === 'settings' ? (
        // App-wide settings (/settings/<tab>); the project view underneath keeps its state.
        <SettingsView />
      ) : appView === 'usage' ? (
        // App-wide usage dashboard (not project-scoped); the project view underneath keeps its state.
        <UsageDashboard />
      ) : appView === 'inbox' ? (
        <InboxPage key={`inbox-${projectId ?? 'none'}`} />
      ) : appView === 'library' ? (
        <LibraryPage key={`library-${projectId ?? 'none'}`} />
      ) : appView === 'work' ? (
        // Stage 4 · Build: the CTO and its team, with sub-tabs.
        <BuildView key={`build-${projectId ?? 'none'}`} />
      ) : (
        // Keyed by project: local UI state (open forms, filters, expanded rows) never carries over to another project.
        <Chat key={`chat-${projectId ?? 'none'}`} onSettings={participantId => setDialog({ kind: 'settings', participantId })}
          onBriefing={() => setDialog({ kind: 'briefing' })} onProviders={openAccounts} onNewProject={() => setDialog({ kind: 'project' })} />
      )}
      {connection === 'down' && <div className="conn-banner" role="status"><span className="spinner" aria-hidden="true" />Reconnecting to the local server…</div>}
      {toastMsg && <Toast kind={toastMsg.kind} text={toastMsg.text} />}
      {/* A new project opens in its Product room (its rooms are created with it). */}
      {dialog?.kind === 'project' && <CreateProjectDialog onClose={close} />}
      {dialog?.kind === 'settings' && <GroupSettingsDialog onClose={close} participantId={dialog.participantId} />}
      {dialog?.kind === 'briefing' && <BriefingDialog onClose={close} />}
      {dialog?.kind === 'projectSettings' && project && <ProjectSettingsDialog project={project} onClose={close} />}
      {dialog?.kind === 'palette' && <CommandPalette onClose={close} onNewProject={() => setDialog({ kind: 'project' })}
        onProjectSettings={() => setDialog({ kind: 'projectSettings' })} />}
      <ConfirmHost />
      <TooltipLayer />
    </div>
  );
}
