import { useCallback, useEffect, useMemo, useState } from 'react';
import { FileText, FolderGit2, Moon, PanelLeft, Plus, Sparkles as StudioIcon, Sun, X } from 'lucide-react';
import type {
  BlueprintDoc,
  ContextSnapshot,
  InboxItem,
  Initiative,
  MockupScreen,
  Project,
  ProjectObservabilitySummary,
  ProviderStatus,
  Task,
} from '#shared';
import { api, connectEvents, type LiveStatus } from './api.ts';
import { ActivityBar } from './components/ActivityBar.tsx';
import { FamilyIcon, PROVIDER_FAMILY, formatSessionRole } from './components/BrandIcons.tsx';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette.tsx';
import { NewProjectModal } from './components/NewProjectModal.tsx';
import { StatusBar } from './components/StatusBar.tsx';
import { TitleBar } from './components/TitleBar.tsx';
import { BlueprintView } from './components/views/BlueprintView.tsx';
import { BuildView } from './components/views/BuildView.tsx';
import { ContextView } from './components/views/ContextView.tsx';
import { InboxView } from './components/views/InboxView.tsx';
import { PlanView } from './components/views/PlanView.tsx';
import { SettingsView } from './components/views/SettingsView.tsx';
import { INITIATIVE_STATUS, StudioView } from './components/views/StudioView.tsx';
import { TASK_STATUS, type Reveal } from './components/views/common.tsx';
import { Button, EmptyState, TooltipProvider, cn, focusRing } from './components/ui/index.ts';
import { RAIL_SPACES, SETTINGS_SPACE, SPACES, isTypingTarget, shortcut, type NavSpace } from './workbench.ts';

const THEME_KEY = 'al.theme';
const LIST_KEY = 'al.listOpen';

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

function initialListOpen(): boolean {
  try {
    return localStorage.getItem(LIST_KEY) !== 'closed';
  } catch {
    return true;
  }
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

const MOBILE_SPACES = [...SPACES, { ...SETTINGS_SPACE, label: 'Settings' }];

export function App() {
  const [space, setSpace] = useState<NavSpace>('inbox');
  const [dark, setDark] = useState(initialDark);
  const [listOpen, setListOpen] = useState(initialListOpen);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [reveal, setReveal] = useState<(Reveal & { space: NavSpace }) | null>(null);
  const [live, setLive] = useState<LiveStatus>('connecting');
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [initiatives, setInitiatives] = useState<Initiative[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [docs, setDocs] = useState<BlueprintDoc[]>([]);
  const [mockups, setMockups] = useState<MockupScreen[]>([]);
  const [sessions, setSessions] = useState<ContextSnapshot[]>([]);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [github, setGithub] = useState<{ available: boolean; reason?: string }>({ available: false });
  const [observability, setObservability] = useState<ProjectObservabilitySummary | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const project = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;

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
      localStorage.setItem(LIST_KEY, listOpen ? 'open' : 'closed');
    } catch {
      // storage unavailable: pane state simply isn't remembered
    }
  }, [listOpen]);

  const loadGlobal = useCallback(async () => {
    const [projRes, provRes] = await Promise.all([api.listProjects(), api.providers()]);
    setProjects(projRes.projects);
    setProviders(provRes.providers);
    setGithub(provRes.github);
    setActiveProjectId((cur) => cur ?? projRes.projects[0]?.id ?? null);
  }, []);

  const loadProjectData = useCallback(async (projectId: string) => {
    const [iniRes, taskRes, ibxRes, bpRes, sesRes, obsRes] = await Promise.all([
      api.listInitiatives(projectId),
      api.listTasks(projectId),
      api.listInbox(projectId),
      api.listBlueprint(projectId),
      api.listSessions(projectId),
      api.observability(projectId),
    ]);
    setInitiatives(iniRes.initiatives);
    setTasks(taskRes.tasks);
    setInbox(ibxRes.items);
    setDocs(bpRes.docs);
    setMockups(bpRes.mockups);
    setSessions(sesRes.sessions);
    setObservability(obsRes.summary);
  }, []);

  useEffect(() => {
    loadGlobal().catch((e) => setToast((e as Error).message));
  }, [loadGlobal]);

  useEffect(() => {
    if (project) {
      loadProjectData(project.id).catch((e) => setToast((e as Error).message));
    }
  }, [project?.id, loadProjectData]);

  useEffect(() => {
    return connectEvents((ev) => {
      if (project && ev.projectId === project.id) {
        loadProjectData(project.id).catch(() => {});
      }
    }, setLive);
  }, [project?.id, loadProjectData]);

  const refreshAll = useCallback(() => {
    loadGlobal().catch(() => {});
    if (project) loadProjectData(project.id).catch(() => {});
  }, [loadGlobal, loadProjectData, project]);

  // ---- Workbench navigation -------------------------------------------------

  /** Go to a space and make sure its side bar is visible. Clears any pending palette reveal. */
  const goSpace = useCallback((next: NavSpace) => {
    setReveal(null);
    setSpace(next);
    setListOpen(true);
  }, []);

  /** Activity Bar click: the active space toggles its side bar; any other space switches to it. */
  const selectFromActivityBar = useCallback(
    (next: NavSpace) => {
      if (next === space) {
        if (RAIL_SPACES.has(next)) setListOpen((o) => !o);
        return;
      }
      goSpace(next);
    },
    [space, goSpace],
  );

  const toggleList = useCallback(() => {
    if (RAIL_SPACES.has(space)) setListOpen((o) => !o);
  }, [space]);

  /** Open one item in a space (Command Palette). */
  const revealIn = useCallback((target: NavSpace, id: string) => {
    setSpace(target);
    setListOpen(true);
    setReveal((r) => ({ space: target, id, seq: (r?.seq ?? 0) + 1 }));
  }, []);

  /** Studio receipts: jump to the Context space with that agent session selected. */
  const openContextSession = useCallback((sessionId: string) => revealIn('context', sessionId), [revealIn]);

  const switchProject = useCallback((id: string) => {
    setReveal(null);
    setActiveProjectId(id);
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (key === 'b') {
        e.preventDefault();
        toggleList();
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
  }, [toggleList, goSpace]);

  // ---- Command palette --------------------------------------------------------

  const commands = useMemo<PaletteCommand[]>(() => {
    const out: PaletteCommand[] = [];
    for (const def of [...SPACES, SETTINGS_SPACE]) {
      out.push({
        id: `space:${def.id}`,
        group: 'Spaces',
        label: def.label,
        icon: <def.Icon />,
        shortcut: def.digit ? shortcut(String(def.digit)) : undefined,
        keywords: 'go to open space',
        run: () => goSpace(def.id),
      });
    }
    out.push(
      {
        id: 'cmd:toggle-sidebar',
        group: 'Commands',
        label: 'Toggle Side Bar',
        icon: <PanelLeft />,
        shortcut: shortcut('B'),
        keywords: 'list pane rail collapse expand',
        run: toggleList,
      },
      {
        id: 'cmd:toggle-theme',
        group: 'Commands',
        label: 'Toggle Theme',
        detail: dark ? 'Switch to light' : 'Switch to dark',
        icon: dark ? <Sun /> : <Moon />,
        keywords: 'dark light mode appearance',
        run: () => setDark((d) => !d),
      },
      {
        id: 'cmd:new-project',
        group: 'Projects',
        label: 'New Project…',
        icon: <Plus />,
        keywords: 'create add repository',
        run: () => setNewProjectOpen(true),
      },
    );
    for (const p of projects) {
      out.push({
        id: `project:${p.id}`,
        group: 'Projects',
        label: p.name,
        detail: p.id === project?.id ? 'Current project' : p.githubRepo ?? undefined,
        icon: <FolderGit2 />,
        keywords: 'switch project',
        run: () => switchProject(p.id),
      });
    }
    if (project) {
      for (const ini of initiatives) {
        out.push({
          id: `initiative:${ini.id}`,
          group: 'Initiatives',
          label: ini.title,
          detail: INITIATIVE_STATUS[ini.status].label,
          icon: <StudioIcon />,
          keywords: 'initiative studio',
          run: () => revealIn('studio', ini.id),
        });
      }
      for (const t of tasks) {
        const st = TASK_STATUS[t.status];
        out.push({
          id: `task:${t.id}`,
          group: 'Tasks',
          label: t.title,
          detail: [st.label, t.prNumber ? `#${t.prNumber}` : null, t.branch].filter(Boolean).join(' · '),
          icon: <st.Icon style={{ color: st.color }} />,
          keywords: 'task build pr',
          run: () => revealIn('build', t.id),
        });
      }
      for (const d of docs) {
        out.push({
          id: `doc:${d.id}`,
          group: 'Blueprint',
          label: d.title,
          detail: `${d.kind} · v${d.version}`,
          icon: <FileText />,
          keywords: 'blueprint doc document',
          run: () => revealIn('blueprint', d.id),
        });
      }
      for (const s of sessions) {
        const f = formatSessionRole(s.agentRole);
        out.push({
          id: `session:${s.sessionId}`,
          group: 'Agent Sessions',
          label: f.label,
          detail: `${s.model} · ${(s.fillRatio * 100).toFixed(1)}% full`,
          icon: <FamilyIcon family={PROVIDER_FAMILY[s.provider]} />,
          keywords: `context session ${s.agentRole} ${s.provider}`,
          run: () => revealIn('context', s.sessionId),
        });
      }
    }
    return out;
  }, [projects, project, initiatives, tasks, docs, sessions, dark, goSpace, toggleList, revealIn, switchProject]);

  const readyProviders = providers.filter((p) => p.available).length;
  const revealFor = (target: NavSpace) => (reveal?.space === target ? reveal : null);

  return (
    <TooltipProvider>
      <div className="flex h-full flex-col bg-[var(--canvas)] text-[var(--ink)]">
        <TitleBar
          projects={projects}
          project={project}
          onProjectChange={switchProject}
          onNewProject={() => setNewProjectOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          listOpen={listOpen}
          listToggleEnabled={RAIL_SPACES.has(space)}
          onToggleList={toggleList}
          dark={dark}
          onToggleTheme={() => setDark((d) => !d)}
        />

        <div className="flex min-h-0 flex-1">
          <ActivityBar
            space={space}
            onSelect={selectFromActivityBar}
            inboxCount={project ? inbox.length : 0}
            readyProviders={readyProviders}
            totalProviders={providers.length}
          />

          {/* Main content: each space owns its own scrolling panes */}
          <main className="flex min-h-0 min-w-0 flex-1 flex-col pb-14 md:pb-0">
            {space === 'settings' ? (
              <SettingsView project={project} providers={providers} github={github} observability={observability} onRefresh={refreshAll} />
            ) : !project ? (
              <EmptyState
                className="flex-1"
                icon={<BrandMark />}
                title="Welcome to Assembly Line"
                action={
                  <Button variant="primary" onClick={() => setNewProjectOpen(true)}>
                    <Plus />
                    Create Your First Project
                  </Button>
                }
              >
                Connect a local git repository to go from idea → challenged Blueprint → verified, merged PRs.
              </EmptyState>
            ) : space === 'inbox' ? (
              <InboxView project={project} items={inbox} tasks={tasks} initiatives={initiatives} onResolved={refreshAll} listOpen={listOpen} />
            ) : space === 'studio' ? (
              <StudioView
                project={project}
                initiatives={initiatives}
                inbox={inbox}
                docs={docs}
                mockups={mockups}
                onRefresh={refreshAll}
                onGoToPlan={() => goSpace('plan')}
                onOpenContextSession={openContextSession}
                onOpenBlueprint={(docId) => revealIn('blueprint', docId)}
                listOpen={listOpen}
                reveal={revealFor('studio')}
              />
            ) : space === 'plan' ? (
              <PlanView
                project={project}
                tasks={tasks}
                onRunTask={async (taskId) => {
                  await api.runTask(taskId);
                  goSpace('build');
                  refreshAll();
                }}
                onRefresh={refreshAll}
              />
            ) : space === 'build' ? (
              <BuildView
                project={project}
                tasks={tasks}
                onRefresh={refreshAll}
                onOpenContext={() => goSpace('context')}
                listOpen={listOpen}
                reveal={revealFor('build')}
              />
            ) : space === 'context' ? (
              <ContextView
                project={project}
                sessions={sessions}
                tasks={tasks}
                onRefresh={refreshAll}
                listOpen={listOpen}
                reveal={revealFor('context')}
              />
            ) : (
              <BlueprintView
                project={project}
                docs={docs}
                mockups={mockups}
                onRefresh={refreshAll}
                listOpen={listOpen}
                reveal={revealFor('blueprint')}
              />
            )}
          </main>
        </div>

        <StatusBar
          project={project}
          tasks={tasks}
          sessions={sessions}
          providers={providers}
          inboxCount={inbox.length}
          live={live}
          onGo={goSpace}
        />

        {/* Mobile bottom bar */}
        <nav
          aria-label="Spaces"
          className="fixed inset-x-0 bottom-0 z-20 flex h-14 items-center justify-around border-t border-[var(--line)] bg-[var(--sidebar)] px-1 md:hidden"
        >
          {MOBILE_SPACES.map(({ id, label, Icon }) => {
            const count = id === 'inbox' && project ? inbox.length : 0;
            return (
              <button
                key={id}
                type="button"
                onClick={() => goSpace(id)}
                aria-current={space === id ? 'page' : undefined}
                aria-label={count > 0 ? `${label}, ${count} waiting` : label}
                className={cn(
                  'flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-md py-1 text-[10px]',
                  focusRing,
                  space === id ? 'font-medium text-[var(--ink)]' : 'text-[var(--ink-3)]',
                )}
              >
                <span className="relative">
                  <Icon aria-hidden className="size-4" />
                  {count > 0 && (
                    <span
                      aria-hidden
                      className="absolute -right-2 -top-1.5 min-w-[14px] rounded-full bg-[var(--badge)] px-1 text-center text-[9px] font-bold leading-[14px] text-[var(--on-badge)]"
                    >
                      {count}
                    </span>
                  )}
                </span>
                <span className="max-w-full truncate">{label}</span>
              </button>
            );
          })}
        </nav>

        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />

        <NewProjectModal
          open={newProjectOpen}
          onClose={() => setNewProjectOpen(false)}
          onCreated={(id) => {
            switchProject(id);
            refreshAll();
          }}
        />

        {toast && (
          <div
            role="alert"
            className="fixed bottom-16 right-4 z-50 flex max-w-sm items-start gap-2 rounded-lg border border-[var(--line-strong)] bg-[var(--surface-elevated)] py-2 pl-3 pr-1.5 text-xs shadow-[var(--shadow-pop)] md:bottom-9"
          >
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--danger)]" />
            <span className="min-w-0 flex-1 py-0.5 leading-snug text-[var(--ink)]">{toast}</span>
            <Button variant="ghost" size="icon-sm" className="h-6 w-6" aria-label="Dismiss" onClick={() => setToast(null)}>
              <X />
            </Button>
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
