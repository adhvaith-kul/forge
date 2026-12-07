import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BlueprintDoc,
  ContextSnapshot,
  InboxItem,
  Initiative,
  MockupScreen,
  Project,
  ProjectObservabilitySummary,
  ProviderStatus,
  SideChat,
  SideTurn,
  Task,
  Turn,
} from '#shared';
import { api, connectEvents, type LiveStatus } from '../api.ts';
import { liveStore, sideLiveStore } from '../live.ts';
import { callSeqs } from './callSeqs.ts';
import { reloadsProject } from './liveTurns.ts';
import { LoadGuard, LoadOrder } from './loadGuard.ts';
import { onProjectDeleted } from './projectDeleted.ts';
import { sideThreadTurn } from './sideLive.ts';
import { unsentThreads } from './unsentThreads.ts';

/** Everything loaded for one project. */
export interface ProjectData {
  initiatives: Initiative[];
  tasks: Task[];
  inbox: InboxItem[];
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  /** Approved Blueprint files that are not in the repo yet. */
  pendingFiles: number;
  sessions: ContextSnapshot[];
  /** Every initiative's side chats, last used first. */
  sideChats: SideChat[];
  observability: ProjectObservabilitySummary | null;
}

const NO_DATA: ProjectData = { initiatives: [], tasks: [], inbox: [], docs: [], mockups: [], pendingFiles: 0, sessions: [], sideChats: [], observability: null };

async function fetchProjectData(projectId: string): Promise<{ data: ProjectData; turns: Turn[]; sideTurns: SideTurn[] }> {
  const [ini, task, ibx, bp, ses, obs] = await Promise.all([
    api.listInitiatives(projectId),
    api.listTasks(projectId),
    api.listInbox(projectId),
    api.listBlueprint(projectId),
    api.listSessions(projectId),
    api.observability(projectId),
  ]);
  return {
    data: {
      initiatives: ini.initiatives,
      tasks: task.tasks,
      inbox: ibx.items,
      docs: bp.docs,
      mockups: bp.mockups,
      pendingFiles: bp.pendingFiles,
      sessions: ses.sessions,
      sideChats: ini.sideChats,
      observability: obs.summary,
    },
    turns: ini.turns,
    sideTurns: ini.sideTurns,
  };
}

/** Projects, providers, and the active project's data, kept current by server events. */
export function useProjectData(onError: (message: string) => void) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [github, setGithub] = useState<{ available: boolean; reason?: string }>({ available: false });
  const [live, setLive] = useState<LiveStatus>('connecting');
  /** The projects list and providers have loaded at least once (an empty list before that means "not loaded", not "none"). */
  const [globalLoaded, setGlobalLoaded] = useState(false);
  /** Loaded data and the project it belongs to; null until the active project's first load. */
  const [loaded, setLoaded] = useState<{
    projectId: string;
    data: ProjectData;
    turns: Turn[];
    load: number;
    /** Threads with unsent text when it was asked for. */
    unsent: ReadonlySet<string>;
  } | null>(null);
  /** Why the active project's first load failed; offers a retry instead of a blank page. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const guard = useRef(new LoadGuard()).current;
  const globalOrder = useRef(new LoadOrder()).current;

  const project = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const projectId = project?.id ?? null;

  const loadGlobal = useCallback(async () => {
    const seq = globalOrder.begin();
    const [projRes, provRes] = await Promise.all([api.listProjects(), api.providers()]);
    // An older list must not hide a project created since.
    if (!globalOrder.accept(seq)) return;
    setProjects(projRes.projects);
    setProviders(provRes.providers);
    setGithub(provRes.github);
    setActiveProjectId((cur) => cur ?? projRes.projects[0]?.id ?? null);
    setGlobalLoaded(true);
  }, [globalOrder]);

  /**
   * Checks the providers again (only them, not the projects or the active project's data). Calls close together are
   * merged into one, and an answer older than the latest one asked for is dropped.
   */
  const providerSeq = useRef(0);
  const providerTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refreshProviders = useCallback(() => {
    clearTimeout(providerTimer.current);
    providerTimer.current = setTimeout(() => {
      const seq = ++providerSeq.current;
      api
        .providers()
        .then((res) => {
          if (seq !== providerSeq.current) return;
          setProviders(res.providers);
          setGithub(res.github);
        })
        .catch(() => {});
    }, 300);
  }, []);
  useEffect(() => () => clearTimeout(providerTimer.current), []);

  // A project deleted here leaves the list at once, and no list loaded before that brings it back.
  useEffect(
    () =>
      onProjectDeleted((deletedId) => {
        globalOrder.supersede();
        setProjects((cur) => cur.filter((p) => p.id !== deletedId));
        setActiveProjectId((cur) => (cur === deletedId ? null : cur));
        setLoaded((cur) => (cur?.projectId === deletedId ? null : cur));
      }),
    [globalOrder],
  );

  /** Loads a project's data; a failure is passed to `failed` while that project visit is still current. */
  const load = useCallback(
    (id: string, failed?: (message: string) => void) => {
      const ticket = guard.begin(id);
      if (!ticket) return;
      const since = liveStore.get().seq;
      const callLoad = callSeqs.asking();
      const unsent = unsentThreads.known();
      const sideSince = sideLiveStore.get().seq;
      fetchProjectData(id)
        .then(({ data, turns, sideTurns }) => {
          if (!guard.accept(ticket)) return;
          liveStore.dispatch({ type: 'loaded', projectId: id, turns, since });
          sideLiveStore.dispatch({ type: 'loaded', projectId: id, turns: sideTurns.map(sideThreadTurn), since: sideSince });
          setLoaded({ projectId: id, data, turns, load: callLoad, unsent });
          setLoadError(null);
        })
        .catch((e) => {
          if (guard.isCurrent(ticket)) failed?.((e as Error).message);
        });
    },
    [guard],
  );

  const retry = useCallback(() => {
    if (projectId === null) return;
    setLoadError(null);
    load(projectId, setLoadError);
  }, [projectId, load]);

  useEffect(() => {
    loadGlobal().catch((e) => onError((e as Error).message));
  }, [loadGlobal]); // eslint-disable-line react-hooks/exhaustive-deps

  // A project became active: forget the previous one's data, then load this one.
  useEffect(() => {
    guard.activate(projectId);
    setLoaded(null);
    retry();
  }, [projectId, guard, retry]);

  // After the views have drawn a load and followed what it brought (their effects run before this one).
  useEffect(() => {
    if (!loaded) return;
    callSeqs.loaded(loaded.load, loaded.data.initiatives, loaded.turns);
    unsentThreads.loaded(loaded.projectId, loaded.data.initiatives, loaded.data.sideChats, loaded.unsent);
  }, [loaded]);

  // One event stream for the whole visit: turns of other projects stay current too.
  const activeId = useRef(projectId);
  useEffect(() => {
    activeId.current = projectId;
  }, [projectId]);
  useEffect(
    () =>
      connectEvents(
        (event) => {
          liveStore.dispatch({ type: 'event', event });
          // A sign-in, sign-out or install ended: provider readiness may have changed wherever it is shown.
          if (event.type === 'provider.updated') refreshProviders();
          else if (event.projectId === activeId.current && reloadsProject(event)) load(event.projectId);
        },
        (status) => {
          setLive(status);
          if (status === 'offline') for (const store of [liveStore, sideLiveStore]) store.dispatch({ type: 'gap' });
          // Whatever changed before the stream (re)opened was not announced here.
          else if (status === 'live') {
            refreshProviders();
            if (activeId.current !== null) load(activeId.current);
          }
        },
      ),
    [load, refreshProviders],
  );

  /** Reloads everything. `load` ignores a project that is no longer active. */
  const refresh = useCallback(() => {
    loadGlobal().catch(() => {});
    if (projectId !== null) load(projectId);
  }, [loadGlobal, load, projectId]);

  /** A change made here to the project's side chats shows at once; loads asked for before it are dropped. */
  const updateSideChats = useCallback(
    (id: string, change: (chats: SideChat[]) => SideChat[]) => {
      const ticket = guard.begin(id);
      if (!ticket || !guard.accept(ticket)) return;
      setLoaded((cur) => (cur?.projectId === id ? { ...cur, data: { ...cur.data, sideChats: change(cur.data.sideChats) } } : cur));
      load(id);
    },
    [guard, load],
  );

  /** The active project's data has loaded; until then nothing from another project may render. */
  const scoped = loaded !== null && loaded.projectId === projectId;

  return {
    projects,
    project,
    setActiveProjectId,
    providers,
    globalLoaded,
    refreshProviders,
    github,
    live,
    data: scoped ? loaded.data : NO_DATA,
    scoped,
    loadError,
    retry,
    refresh,
    updateSideChats,
  };
}
