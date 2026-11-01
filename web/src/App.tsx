import { useCallback, useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { DocsPane } from './components/DocsPane.tsx';
import { CreateProjectDialog, GroupSettingsDialog } from './components/Dialogs.tsx';
import { SettingsView } from './components/Settings.tsx';
import { ProjectSettingsDialog, usePaneShortcuts, useProjectShortcuts } from './components/Projects.tsx';
import { activeProject, connectEvents, hasLegacyPane, inboxCount, loadInitial, openSettings, setState, setWindowWidth, toast, toggleDocs, useStore } from './store.ts';
import { InboxPage } from './components/Inbox.tsx';
import { LibraryPage } from './components/Library.tsx';
import { CommandPalette } from './components/Palette.tsx';
import { paneLayout, sidebarMode } from './layout.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { UsageDashboard } from './components/Usage.tsx';
import { RoadmapFull } from './components/Roadmap.tsx';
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
  const docsOpen = useStore(s => s.docsOpen);
  const projectId = useStore(s => s.activeProjectId);
  const project = useStore(activeProject);
  const appView = useStore(s => s.appView);
  const paneWide = useStore(s => s.paneWide);
  const windowW = useStore(s => s.windowW);
  const pinned = useStore(s => s.panePinned);
  const pane = paneLayout(windowW, pinned);
  // LEGACY: the old side pane exists only beside the Design and Plan rooms until their stage bodies replace it.
  const legacyPane = useStore(s => hasLegacyPane(s));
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
    <div className={`app pane-${pane.mode} sidebar-${sidebarMode(windowW)}${pane.mode === 'docked' && pane.width === 360 ? ' pane-pinned' : ''}${docsOpen && legacyPane ? ' with-docs' : ''}${appView === 'usage' ? ' is-usage' : ''}${appView === 'roadmap' ? ' is-roadmap' : ''}${appView === 'work' ? ' is-work' : ''}${paneWide ? ' pane-wide' : ''}${appView === 'settings' ? ' is-settings' : ''}${appView === 'inbox' ? ' is-inbox' : ''}${appView === 'library' ? ' is-library' : ''}`}>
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
      ) : appView === 'roadmap' ? (
        // Stage 3 · Plan, its Roadmap view: the roadmap, full width (its Room view is the Engineering room).
        <RoadmapFull key={`roadmap-${projectId ?? 'none'}`} />
      ) : (<>
        {/* Keyed by project: local UI state (open forms, filters, expanded rows) never carries over to another project. */}
        <Chat key={`chat-${projectId ?? 'none'}`} onSettings={participantId => setDialog({ kind: 'settings', participantId })}
          onBriefing={() => setDialog({ kind: 'briefing' })} onProviders={openAccounts} onNewProject={() => setDialog({ kind: 'project' })} />
        {/* LEGACY side pane (Design and Plan rooms only; see hasLegacyPane). */}
        {legacyPane && docsOpen && <div className="pane-scrim" onClick={toggleDocs} aria-hidden="true" />}
        {legacyPane && <DocsPane key={`pane-${projectId ?? 'none'}`} />}
      </>)}
      {connection === 'down' && <div className="conn-banner" role="status">Reconnecting to the local server…</div>}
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
