import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus, TriangleAlert, X } from 'lucide-react';
import type { InboxItem } from '#shared';
import { api } from './api.ts';
import { NewDocModal, NewMockupModal } from './components/BlueprintForms.tsx';
import { CommandPalette } from './components/CommandPalette.tsx';
import { NewProjectModal } from './components/NewProjectModal.tsx';
import { NotificationCoordinator } from './components/NotificationCoordinator.tsx';
import { OnboardingGate, dismissOnboarding, useOnboardingVisible } from './components/providers/OnboardingGate.tsx';
import { Sidebar } from './components/shell/Sidebar.tsx';
import { BlueprintList, BuildList, ContextList, InboxList, StudioList } from './components/shell/SpaceList.tsx';
import { hidePanel, panelHasContent } from './components/panel/SidePanel.tsx';
import { ShellChromeContext, ViewHeader, type ShellChrome } from './components/shell/ViewHeader.tsx';
import { BlueprintView } from './components/views/BlueprintView.tsx';
import { BuildView } from './components/views/BuildView.tsx';
import { ContextView } from './components/views/ContextView.tsx';
import { InboxView } from './components/views/InboxView.tsx';
import { PlanView } from './components/views/PlanView.tsx';
import { SettingsView } from './components/views/SettingsView.tsx';
import { NewInitiativeModal, StudioView } from './components/views/StudioView.tsx';
import { Button, EmptyState, Sheet, TooltipProvider } from './components/ui/index.ts';
import type { PanelHost } from './panel/types.ts';
import { usePanels } from './panel/usePanels.ts';
import { isWide } from './panel/useWide.ts';
import { streamOpened, taskAction, taskActions } from './pr/data.ts';
import { fullestSession } from './shell/contextFill.ts';
import { groupInitiatives, openInbox } from './shell/lists.ts';
import { paletteCommands } from './shell/paletteCommands.tsx';
import { docKey, resolveSelection, type Selection } from './shell/selection.ts';
import type { NavSpace } from './shell/spaces.ts';
import { useFormDialog } from './shell/useFormDialog.ts';
import { useProjectData } from './shell/useProjectData.ts';
import { useLive } from './live.ts';
import { SPACES, isTypingTarget } from './workbench.ts';

const THEME_KEY = 'al.theme';
const SIDEBAR_KEY = 'al.sidebar';
/** Tailwind's `md` breakpoint: the sidebar docks at and above it, and is a sheet below it. */
const DESKTOP_QUERY = '(min-width: 768px)';

function initialDark(): boolean {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light') return false;
    if (saved === 'dark') return true;
  } catch {
    // storage unavailable: fall through to the default
  }
  return true;
}

function initialSidebarOpen(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) !== 'closed';
  } catch {
    return true;
  }
}

function isDesktop(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(DESKTOP_QUERY).matches;
}

/** Assembly Line mark: three stacked rails converging on a line. */
function BrandMark() {
  return (
    <svg viewBox="0 0 16 16" className="size-4 shrink-0" aria-hidden>
      <rect x="1.5" y="2" width="13" height="3" rx="1.5" fill="var(--ink)" />
      <rect x="1.5" y="6.5" width="9" height="3" rx="1.5" fill="var(--ink)" opacity="0.6" />
      <rect x="1.5" y="11" width="5" height="3" rx="1.5" fill="var(--ink)" opacity="0.32" />
    </svg>
  );
}

export function App() {
  const [space, setSpace] = useState<NavSpace>('inbox');
  const [selection, setSelection] = useState<Selection>({});
  const [dark, setDark] = useState(initialDark);
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const projectForm = useFormDialog();
  const initiativeForm = useFormDialog();
  const docForm = useFormDialog();
  const mockupForm = useFormDialog();
  const [toast, setToast] = useState<string | null>(null);
  const {
    projects,
    project,
    setActiveProjectId,
    providers,
    globalLoaded,
    github,
    live,
    data,
    scoped,
    loadError,
    retry,
    refresh: refreshAll,
    updateSideChats,
  } = useProjectData(setToast);
  const { initiatives, tasks, inbox, docs, mockups, sessions, observability } = data;
  const projectId = project?.id ?? null;
  /** The first-run page replaces the app: nothing behind it is mounted, focusable or reachable by a shortcut. */
  const onboardingVisible = useOnboardingVisible({ globalLoaded, projects, providers });
  const turns = useLive((s) => s.turns);
  const { show: showProjectForm } = projectForm;
  const desktopSidebarRef = useRef<HTMLDivElement>(null);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const showSidebarButtonRef = useRef<HTMLButtonElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes after the desktop sidebar toggles, when the toggle removed the focused control. */
  const focusAfterToggle = useRef<'show-button' | 'collapse-button' | null>(null);

  useEffect(() => {
    document.documentElement.dataset.mode = dark ? 'dark' : 'light';
    try {
      localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
    } catch {
      // storage unavailable: theme simply isn't remembered
    }
  }, [dark]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, sidebarOpen ? 'open' : 'closed');
    } catch {
      // storage unavailable: sidebar state simply isn't remembered
    }
  }, [sidebarOpen]);

  // The sheet only exists below md; leaving that width closes it.
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => {
      if (mq.matches) setSheetOpen(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (live === 'live') streamOpened();
  }, [live]);

  const resolved = (target: NavSpace) => resolveSelection(target, selection[target], { ...data, turns });

  // Studio's default stays chosen once shown: its list is ordered by state, and a state change must not move
  // the view to another initiative.
  const studioShown = space === 'studio' && scoped ? resolved('studio') : null;
  useEffect(() => {
    if (studioShown !== null) setSelection((cur) => (cur.studio === studioShown ? cur : { ...cur, studio: studioShown }));
  }, [studioShown]);

  // ---- Workbench navigation -------------------------------------------------

  /** Go to a space. Closes the sidebar sheet. */
  const goSpace = useCallback((next: NavSpace) => {
    setSpace(next);
    setSheetOpen(false);
  }, []);

  /** Select one item in a space and go there (sidebar rows, palette jumps, cross-space links). */
  const select = useCallback((target: NavSpace, id: string | null) => {
    setSelection((cur) => {
      const next = { ...cur };
      if (id === null) delete next[target];
      else next[target] = id;
      return next;
    });
    setSpace(target);
    setSheetOpen(false);
  }, []);

  const panelHost = usePanels({
    project,
    scoped,
    data,
    space,
    selectedId: resolved(space),
    goToBlueprint: (key) => select('blueprint', key),
    updateSideChats,
  });
  /** What the keyboard handler and late completions need to know about the screen right now. */
  const screen = useRef<{ panel: PanelHost | null; space: NavSpace; projectId: string | null; itemId: string | null }>({
    panel: null,
    space,
    projectId: null,
    itemId: null,
  });
  useEffect(() => {
    screen.current = {
      panel: panelHost !== null && panelHasContent(panelHost) ? panelHost : null,
      space,
      projectId,
      itemId: resolved(space),
    };
  });

  /** Hides the docked sidebar; focus moves to the header's Show sidebar button if it was inside the sidebar. */
  const collapseSidebar = useCallback(() => {
    if (desktopSidebarRef.current?.contains(document.activeElement)) focusAfterToggle.current = 'show-button';
    setSidebarOpen(false);
  }, []);

  /** Shows the docked sidebar; focus moves to its collapse button if the Show sidebar button had it. */
  const showSidebar = useCallback(() => {
    const at = document.activeElement;
    if (at !== null && (at === showSidebarButtonRef.current || at.hasAttribute('data-panel-show-sidebar'))) {
      focusAfterToggle.current = 'collapse-button';
    }
    setSidebarOpen(true);
  }, []);

  useEffect(() => {
    const target = focusAfterToggle.current;
    focusAfterToggle.current = null;
    // A maximized panel covers the header and has its own button.
    if (target === 'show-button') (document.querySelector<HTMLElement>('[data-panel-show-sidebar]') ?? showSidebarButtonRef.current)?.focus();
    else if (target === 'collapse-button') collapseButtonRef.current?.focus();
  }, [sidebarOpen]);

  /** ⌘B: the docked sidebar at md and up, the sheet below. */
  const toggleSidebar = useCallback(() => {
    if (isDesktop()) {
      if (sidebarOpen) collapseSidebar();
      else showSidebar();
    } else setSheetOpen((o) => !o);
  }, [sidebarOpen, collapseSidebar, showSidebar]);

  const switchProject = useCallback((id: string) => {
    setSelection({});
    setActiveProjectId(id);
    setSheetOpen(false);
  }, [setActiveProjectId]);

  /** The palette replaces an open sheet (sidebar, or the panel below xl): one layer at a time. */
  const openPalette = useCallback(() => {
    setSheetOpen(false);
    const panel = screen.current.panel?.handle;
    if (panel?.panel.open && !isWide()) panel.setOpen(false);
    setPaletteOpen(true);
  }, []);

  /** A clicked notification: lands on its Inbox item, in its own project (the owner may be looking at another). */
  const openNotifiedItem = useCallback(
    (item: InboxItem) => {
      if (item.projectId !== screen.current.projectId) {
        setActiveProjectId(item.projectId);
        setSelection({ inbox: item.id });
        setSpace('inbox');
        setSheetOpen(false);
      } else select('inbox', item.id);
    },
    [select, setActiveProjectId],
  );

  const openNewProject = useCallback(() => {
    setSheetOpen(false);
    showProjectForm(projectId);
  }, [showProjectForm, projectId]);

  useEffect(() => {
    // One layer owns the shortcuts: a form takes none of them, and no shortcut stacks a second sheet on the first.
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      // Ours even where they do nothing: the browser's own ⌘J / ⌘K would leave the app.
      if (key === 'k' || key === 'b' || key === 'j') e.preventDefault();
      if (onboardingVisible || document.querySelector('[data-modal]')) return;
      if (key === 'k') {
        if (paletteOpen) setPaletteOpen(false);
        else openPalette();
        return;
      }
      if (paletteOpen) return;
      const panel = screen.current.panel?.handle ?? null;
      const panelSheetOpen = panel !== null && panel.panel.open && !isWide();
      if (key === 'b') {
        if (!panelSheetOpen) toggleSidebar();
      } else if (key === 'j') {
        // ⌘J: the current subject's panel; nothing where the view has no subject or nothing to show.
        if (!panel || sheetOpen) return;
        if (panel.panel.open) hidePanel(panel);
        else panel.setOpen(true);
      } else if (/^[1-6]$/.test(key) && !isTypingTarget(e.target)) {
        const def = SPACES.find((d) => d.digit === Number(key));
        if (def) {
          e.preventDefault();
          goSpace(def.id);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleSidebar, goSpace, openPalette, paletteOpen, sheetOpen, onboardingVisible]);

  /** This opening of the form is still on screen, over the project it belongs to. */
  function stillOpen(form: ReturnType<typeof useFormDialog>): boolean {
    const session = form.state?.session;
    return session !== undefined && form.isOpen(session) && screen.current.projectId === session.projectId;
  }

  /** What is on screen says itself why something asked of the task failed. */
  function showsTask(taskId: string): boolean {
    const at = screen.current;
    if (at.space === 'build') return at.itemId === taskId;
    if (at.space === 'inbox') return inbox.some((i) => i.id === at.itemId && i.entityId === taskId);
    return at.space === 'plan' && at.projectId === projectId;
  }

  /** Starts a task's build. A failure stays with the task: what shows the task says so, and a toast elsewhere. */
  async function runTask(taskId: string, started?: () => void) {
    const title = tasks.find((t) => t.id === taskId)?.title ?? 'Task';
    if (await taskAction(taskId, 'run', () => api.runTask(taskId))) {
      started?.();
      refreshAll();
      return;
    }
    const { failed } = taskActions.get(taskId);
    if (failed?.action === 'run' && !showsTask(taskId)) setToast(`${title}: ${failed.message}`);
  }

  const commands = useMemo(
    () =>
      paletteCommands({
        projects,
        project,
        data,
        dark,
        goSpace,
        select,
        switchProject,
        toggleSidebar,
        toggleTheme: () => setDark((d) => !d),
        newProject: openNewProject,
      }),
    [projects, project, data, dark, goSpace, select, switchProject, toggleSidebar, openNewProject],
  );

  // ---- Sidebar list for the current space --------------------------------------

  let list: ReactNode = null;
  if (project && scoped) {
    const choose = (id: string) => select(space, id);
    switch (space) {
      case 'studio':
        list = (
          <StudioList
            groups={groupInitiatives(initiatives, tasks, inbox, turns, docs)}
            turns={turns}
            selectedId={resolved('studio')}
            onSelect={choose}
            onNew={() => {
              setSheetOpen(false);
              initiativeForm.show(project.id);
            }}
          />
        );
        break;
      case 'build':
        list = <BuildList tasks={tasks} selectedId={resolved('build')} onSelect={choose} onRun={(id) => void runTask(id)} />;
        break;
      case 'blueprint':
        list = (
          <BlueprintList
            docs={docs}
            mockups={mockups}
            selectedId={resolved('blueprint')}
            onSelect={choose}
            onNewDoc={() => {
              setSheetOpen(false);
              docForm.show(project.id);
            }}
            onNewMockup={() => {
              setSheetOpen(false);
              mockupForm.show(project.id);
            }}
          />
        );
        break;
      case 'inbox':
        list = <InboxList items={inbox} lookup={{ tasks, initiatives }} project={project} selectedId={resolved('inbox')} onSelect={choose} />;
        break;
      case 'context':
        list = <ContextList sessions={sessions} tasks={tasks} selectedId={resolved('context')} onSelect={choose} />;
        break;
      case 'plan':
      case 'settings':
        break;
    }
  }

  const readyProviders = providers.filter((p) => p.available).length;
  const blueprintSelected = resolved('blueprint');

  const sidebarProps = {
    projects,
    project,
    onProjectChange: switchProject,
    onNewProject: openNewProject,
    onOpenPalette: openPalette,
    space,
    onSpace: goSpace,
    inboxCount: openInbox(inbox).length,
    awaitingCount: tasks.filter((t) => t.status === 'pr_open').length,
    fullest: fullestSession(sessions),
    readyProviders,
    totalProviders: providers.length,
    live,
    dark,
    onToggleTheme: () => setDark((d) => !d),
    list,
  };

  const chrome: ShellChrome = {
    onOpenTask: (taskId) => {
      // Below xl the panel is a sheet over the view being left; close it so it does not reopen on return.
      if (!isWide()) screen.current.panel?.handle.setOpen(false);
      select('build', taskId);
    },
    sidebarOpen,
    onShowSidebar: showSidebar,
    onOpenSidebarSheet: () => setSheetOpen(true),
    showSidebarButtonRef,
    menuButtonRef,
  };

  return (
    <TooltipProvider>
      <ShellChromeContext.Provider value={chrome}>
        <NotificationCoordinator
          projectId={scoped ? projectId : null}
          items={inbox}
          onOpenItem={openNotifiedItem}
        />
        {onboardingVisible && <OnboardingGate providers={providers} live={live} onRefresh={refreshAll} onCreateProject={openNewProject} />}
        {!onboardingVisible && (
          <>
            <div className="flex h-full bg-[var(--canvas)] text-[var(--ink)]">
              {sidebarOpen && (
                <div ref={desktopSidebarRef} className="hidden h-full md:flex">
                  <Sidebar {...sidebarProps} onCollapse={collapseSidebar} variant="docked" collapseButtonRef={collapseButtonRef} />
                </div>
              )}

              {/* Main content: each space owns its own scrolling panes */}
              <main className="flex min-h-0 min-w-0 flex-1 flex-col">
                {space === 'settings' ? (
                  <SettingsView project={project} providers={providers} github={github} observability={observability} live={live} onRefresh={refreshAll} />
                ) : project && !scoped ? (
                  <>
                    <ViewHeader breadcrumb={[project.name]} />
                    {loadError !== null && (
                      <EmptyState
                        className="flex-1"
                        icon={<TriangleAlert />}
                        title="Couldn’t load this project"
                        action={<Button onClick={retry}>Retry</Button>}
                      >
                        {loadError}
                      </EmptyState>
                    )}
                  </>
                ) : !project ? (
                  <>
                    <ViewHeader breadcrumb={['Assembly Line']} />
                    <EmptyState
                      className="flex-1"
                      icon={<BrandMark />}
                      title="Welcome to Assembly Line"
                      action={
                        <Button variant="primary" onClick={openNewProject}>
                          <Plus />
                          Create Your First Project
                        </Button>
                      }
                    >
                      Connect a local git repository to go from idea → challenged Blueprint → verified, merged PRs.
                    </EmptyState>
                  </>
                ) : space === 'inbox' ? (
                  <InboxView
                    project={project}
                    items={inbox}
                    tasks={tasks}
                    initiatives={initiatives}
                    selectedId={resolved('inbox')}
                    panel={panelHost}
                    onResolved={refreshAll}
                  />
                ) : space === 'studio' ? (
                  <StudioView
                    project={project}
                    initiatives={initiatives}
                    inbox={inbox}
                    selectedId={resolved('studio')}
                    panel={panelHost}
                    onNewInitiative={() => initiativeForm.show(project.id)}
                    onRefresh={refreshAll}
                    onGoToPlan={() => goSpace('plan')}
                    providers={providers}
                    onOpenSettings={() => goSpace('settings')}
                  />
                ) : space === 'plan' ? (
                  <PlanView
                    project={project}
                    tasks={tasks}
                    onRunTask={(taskId) =>
                      void runTask(taskId, () => {
                        // Only someone still in Plan follows it to Build.
                        if (screen.current.space === 'plan' && screen.current.projectId === project.id) select('build', taskId);
                      })
                    }
                    onRefresh={refreshAll}
                  />
                ) : space === 'build' ? (
                  <BuildView
                    project={project}
                    tasks={tasks}
                    inbox={inbox}
                    selectedId={resolved('build')}
                    panel={panelHost}
                    onRunTask={(id) => void runTask(id)}
                    onRefresh={refreshAll}
                    providers={providers}
                    onOpenSettings={() => goSpace('settings')}
                  />
                ) : space === 'context' ? (
                  <ContextView project={project} sessions={sessions} selectedId={resolved('context')} onRefresh={refreshAll} />
                ) : (
                  <BlueprintView
                    project={project}
                    docs={docs}
                    mockups={mockups}
                    pendingFiles={data.pendingFiles}
                    selectedId={blueprintSelected}
                    panel={panelHost}
                    onNewDoc={() => docForm.show(project.id)}
                    onRefresh={refreshAll}
                  />
                )}
              </main>
            </div>

            {/* Below md the sidebar is a left sheet. */}
            <Sheet
              open={sheetOpen}
              onOpenChange={setSheetOpen}
              side="left"
              label="Sidebar"
              finalFocus={menuButtonRef}
              className="w-64 max-w-[calc(100%-3rem)] border-r-0"
            >
              <Sidebar {...sidebarProps} className="w-full" onCollapse={() => setSheetOpen(false)} variant="sheet" />
            </Sheet>

            <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />
          </>
        )}

        {/* Each opening of a form is its own instance, bound to the project it was opened in. Its result only
            navigates while that opening is still on screen; a form closed meanwhile just refreshes the lists. */}
        {projectForm.state && (
          <NewProjectModal
            key={projectForm.state.session.seq}
            open={projectForm.state.open}
            providers={providers}
            onClose={() => projectForm.close(projectForm.state!.session)}
            onCreated={(id) => {
              // A first project ends setup at once, so the welcome page does not flash back while the lists reload.
              dismissOnboarding();
              if (stillOpen(projectForm)) switchProject(id);
              refreshAll();
            }}
          />
        )}
        {initiativeForm.state?.session.projectId && (
          <NewInitiativeModal
            key={initiativeForm.state.session.seq}
            open={initiativeForm.state.open}
            projectId={initiativeForm.state.session.projectId}
            onClose={() => initiativeForm.close(initiativeForm.state!.session)}
            onCreated={(id) => {
              if (stillOpen(initiativeForm)) select('studio', id);
              refreshAll();
            }}
          />
        )}
        {docForm.state?.session.projectId && (
          <NewDocModal
            key={docForm.state.session.seq}
            open={docForm.state.open}
            projectId={docForm.state.session.projectId}
            docs={docForm.state.session.projectId === projectId ? docs : []}
            onClose={() => docForm.close(docForm.state!.session)}
            onOpenDoc={(docId) => select('blueprint', docKey(docId))}
            onCreated={(doc) => {
              if (stillOpen(docForm)) select('blueprint', docKey(doc.id));
              refreshAll();
            }}
          />
        )}
        {mockupForm.state?.session.projectId && (
          <NewMockupModal
            key={mockupForm.state.session.seq}
            open={mockupForm.state.open}
            projectId={mockupForm.state.session.projectId}
            docs={mockupForm.state.session.projectId === projectId ? docs : []}
            defaultDocId={docs.find((d) => docKey(d.id) === blueprintSelected)?.id ?? null}
            onClose={() => mockupForm.close(mockupForm.state!.session)}
            onCreated={refreshAll}
          />
        )}

        {toast && (
          <div
            role="alert"
            className="fixed bottom-4 right-4 z-50 flex max-w-sm items-start gap-2 rounded-lg border border-[var(--line-strong)] bg-[var(--surface-elevated)] py-2 pl-3 pr-1.5 text-xs shadow-[var(--shadow-pop)]"
          >
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--danger)]" />
            <span className="min-w-0 flex-1 py-0.5 leading-snug text-[var(--ink)]">{toast}</span>
            <Button variant="ghost" size="icon-sm" className="h-6 w-6" aria-label="Dismiss" onClick={() => setToast(null)}>
              <X />
            </Button>
          </div>
        )}
      </ShellChromeContext.Provider>
    </TooltipProvider>
  );
}
