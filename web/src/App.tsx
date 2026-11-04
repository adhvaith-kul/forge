import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Chat } from './components/Chat.tsx';
import { CreateProjectDialog, GroupSettingsDialog } from './components/Dialogs.tsx';
import { SettingsView } from './components/Settings.tsx';
import { ProjectSettingsDialog, ProjectSwitcher, usePaneShortcuts, useProjectShortcuts } from './components/Projects.tsx';
import { activeProject, connectEvents, inboxCount, loadInitial, openSettings, setState, setWindowWidth, toast, toggleSidebar, useStore } from './store.ts';
import { InboxPage } from './components/Inbox.tsx';
import { LibraryPage } from './components/Library.tsx';
import { CommandPalette } from './components/Palette.tsx';
import { FindBar } from './components/FindBar.tsx';
import { sidebarCollapsed, sidebarMode } from './layout.ts';
import { BriefingDialog } from './components/Knowledge.tsx';
import { UsageDashboard } from './components/Usage.tsx';
import { NotFoundPage } from './components/NotFound.tsx';
import { BuildView } from './components/Build.tsx';
import { token } from './api.ts';
import { RunControl, RunSheet } from './components/Run.tsx';
import { ConfirmHost, HeaderEndSlot, ProjectCrumbSlot, Toast, TooltipLayer, configurePageHeader } from './ui/index.ts';

// The page header's sidebar button (shown while the sidebar is hidden) opens the overlay or shows the collapsed sidebar.
configurePageHeader({ openSidebar: toggleSidebar });

type Dialog = { kind: 'project' } | { kind: 'settings'; participantId?: string } | { kind: 'briefing' } | { kind: 'projectSettings' } | { kind: 'palette' } | null;

export function App() {
  const [dialog, setDialog] = useState<Dialog>(null);
  const toasts = useStore(s => s.toasts);
  const sidebar = useStore(s => s.sidebar);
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
  const mode = sidebarMode(windowW);
  // The breadcrumb's first segment: the project switcher, on every page inside a project (not on Settings or Usage).
  const projectCrumb = appView === 'settings' || appView === 'usage' || appView === 'notfound' ? null
    : <ProjectSwitcher onNewProject={() => setDialog({ kind: 'project' })} onSettings={() => setDialog({ kind: 'projectSettings' })} />;
  // The Run control on every project page's header (not on Settings or Usage).
  const headerEnd = projectCrumb && projectId ? <RunControl /> : null;
  return (
    // ui-allow: the sidebar's width is the owner's dragged value (dynamic geometry)
    <div style={{ '--sidebar-w': `${sidebar.w}px` } as CSSProperties}
      className={`app sidebar-${mode}${sidebarCollapsed(mode, sidebar) ? ' sidebar-collapsed' : ''}${appView === 'usage' ? ' is-usage' : ''}${appView === 'roadmap' ? ' is-roadmap' : ''}${appView === 'work' ? ' is-work' : ''}${appView === 'settings' ? ' is-settings' : ''}${appView === 'inbox' ? ' is-inbox' : ''}${appView === 'library' ? ' is-library' : ''}`}>
      <Sidebar onPalette={openPalette} />
      {sidebarOpen && <div className="scrim" onClick={() => setState({ sidebarOpen: false })} aria-hidden="true" />}
      <ProjectCrumbSlot.Provider value={projectCrumb}>
      <HeaderEndSlot.Provider value={headerEnd}>
      {appView === 'settings' ? (
        // App-wide settings (/settings/<tab>); the project view underneath keeps its state.
        <SettingsView />
      ) : appView === 'notfound' ? (
        // A URL that is none of the app's routes (routes.ts isKnownPath).
        <NotFoundPage />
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
      </HeaderEndSlot.Provider>
      </ProjectCrumbSlot.Provider>
      {headerEnd && <RunSheet />}
      {connection === 'down' && <div className="conn-banner" role="status"><span className="spinner" aria-hidden="true" />Reconnecting to the local server…</div>}
      {/* Toasts: bottom-right, stacked, newest at the bottom (Linear, Vercel); clear of the message box. */}
      {toasts.length > 0 && <div className="toasts">{toasts.map(t => <Toast key={t.id} kind={t.kind} text={t.text} onUndo={t.undo} />)}</div>}
      {/* A new project opens in its Product room (its rooms are created with it). */}
      {dialog?.kind === 'project' && <CreateProjectDialog onClose={close} />}
      {dialog?.kind === 'settings' && <GroupSettingsDialog onClose={close} participantId={dialog.participantId} />}
      {dialog?.kind === 'briefing' && <BriefingDialog onClose={close} />}
      {dialog?.kind === 'projectSettings' && project && <ProjectSettingsDialog project={project} onClose={close} />}
      {dialog?.kind === 'palette' && <CommandPalette onClose={close} onNewProject={() => setDialog({ kind: 'project' })}
        onProjectSettings={() => setDialog({ kind: 'projectSettings' })} />}
      <FindBar />
      <ConfirmHost />
      <TooltipLayer />
    </div>
  );
}
