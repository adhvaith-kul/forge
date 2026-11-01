import { useCallback, useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { DocsPane } from './components/DocsPane.tsx';
import { CreateProjectDialog, GroupSettingsDialog } from './components/Dialogs.tsx';
import { SettingsView } from './components/Settings.tsx';
import { ProjectSettingsDialog, QuickSwitcher, usePaneShortcuts, useProjectShortcuts } from './components/Projects.tsx';
import { activeProject, connectEvents, loadInitial, openSettings, setState, setWindowWidth, toast, toggleDocs, useStore } from './store.ts';
import { paneLayout, sidebarMode } from './layout.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { UsageDashboard } from './components/Usage.tsx';
import { RoadmapFull } from './components/Roadmap.tsx';
import { BuildView } from './components/Build.tsx';
import { token } from './api.ts';
import { ConfirmHost, Toast, TooltipLayer } from './ui/index.ts';

type Dialog = { kind: 'project' } | { kind: 'settings'; participantId?: string } | { kind: 'briefing' } | { kind: 'projectSettings' } | { kind: 'quick' } | null;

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

  const openQuick = useCallback(() => setDialog({ kind: 'quick' }), []);
  useProjectShortcuts(openQuick, dialog !== null);
  usePaneShortcuts(dialog !== null);

  const close = () => setDialog(null);
  // Provider sign-in and keys live in Settings → Accounts.
  const openAccounts = useCallback(() => openSettings('accounts'), []);
  return (
    <div className={`app pane-${pane.mode} sidebar-${sidebarMode(windowW)}${pane.mode === 'docked' && pane.width === 360 ? ' pane-pinned' : ''}${docsOpen && appView === 'main' ? ' with-docs' : ''}${appView === 'usage' ? ' is-usage' : ''}${appView === 'roadmap' ? ' is-roadmap' : ''}${appView === 'work' ? ' is-work' : ''}${paneWide ? ' pane-wide' : ''}${appView === 'settings' ? ' is-settings' : ''}`}>
      <Sidebar onNewProject={() => setDialog({ kind: 'project' })} onProviders={openAccounts}
        onProjectSettings={() => setDialog({ kind: 'projectSettings' })} onQuickSwitch={openQuick} />
      {sidebarOpen && <div className="scrim" onClick={() => setState({ sidebarOpen: false })} aria-hidden="true" />}
      {appView === 'settings' ? (
        // App-wide settings (/settings/<tab>); the project view underneath keeps its state.
        <SettingsView />
      ) : appView === 'usage' ? (
        // App-wide usage dashboard (not project-scoped); the project view underneath keeps its state.
        <UsageDashboard />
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
        {docsOpen && <div className="pane-scrim" onClick={toggleDocs} aria-hidden="true" />}
        <DocsPane key={`pane-${projectId ?? 'none'}`} />
      </>)}
      {connection === 'down' && <div className="conn-banner" role="status">Reconnecting to the local server…</div>}
      {toastMsg && <Toast kind={toastMsg.kind} text={toastMsg.text} />}
      {/* A new project opens in its Product room (its rooms are created with it). */}
      {dialog?.kind === 'project' && <CreateProjectDialog onClose={close} />}
      {dialog?.kind === 'settings' && <GroupSettingsDialog onClose={close} participantId={dialog.participantId} />}
      {dialog?.kind === 'briefing' && <BriefingDialog onClose={close} />}
      {dialog?.kind === 'projectSettings' && project && <ProjectSettingsDialog project={project} onClose={close} />}
      {dialog?.kind === 'quick' && <QuickSwitcher onClose={close} />}
      <ConfirmHost />
      <TooltipLayer />
    </div>
  );
}
