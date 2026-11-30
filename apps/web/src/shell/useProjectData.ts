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
  Task,
  Turn,
} from '#shared';
import { api, connectEvents, type LiveStatus } from '../api.ts';
import { liveStore } from '../live.ts';
import { callSeqs } from './callSeqs.ts';
import { reloadsProject } from './liveTurns.ts';
import { LoadGuard, LoadOrder } from './loadGuard.ts';

/** Everything loaded for one project. */
export interface ProjectData {
  initiatives: Initiative[];
  tasks: Task[];
  inbox: InboxItem[];
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  sessions: ContextSnapshot[];
  observability: ProjectObservabilitySummary | null;
}

const NO_DATA: ProjectData = { initiatives: [], tasks: [], inbox: [], docs: [], mockups: [], sessions: [], observability: null };

async function fetchProjectData(projectId: string): Promise<{ data: ProjectData; turns: Turn[] }> {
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
      sessions: ses.sessions,
      observability: obs.summary,
    },
    turns: ini.turns,
  };
}

/** Projects, providers, and the active project's data, kept current by server events. */
export function useProjectData(onError: (message: string) => void) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [github, setGithub] = useState<{ available: boolean; reason?: string }>({ available: false });
  const [live, setLive] = useState<LiveStatus>('connecting');
  /** Loaded data and the project it belongs to; null until the active project's first load. */
  const [loaded, setLoaded] = useState<{ projectId: string; data: ProjectData; turns: Turn[]; load: number } | null>(null);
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
  }, [globalOrder]);

  /** Loads a project's data; a failure is passed to `failed` while that project visit is still current. */
  const load = useCallback(
    (id: string, failed?: (message: string) => void) => {
      const ticket = guard.begin(id);
      if (!ticket) return;
      const since = liveStore.get().seq;
      const callLoad = callSeqs.asking();
      fetchProjectData(id)
        .then(({ data, turns }) => {
          if (!guard.accept(ticket)) return;
          liveStore.dispatch({ type: 'loaded', projectId: id, turns, since });
          setLoaded({ projectId: id, data, turns, load: callLoad });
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
    if (loaded) callSeqs.loaded(loaded.load, loaded.data.initiatives, loaded.turns);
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
          if (event.projectId === activeId.current && reloadsProject(event)) load(event.projectId);
        },
        (status) => {
          setLive(status);
          if (status === 'offline') liveStore.dispatch({ type: 'gap' });
          // Whatever changed before the stream (re)opened was not announced here.
          else if (status === 'live' && activeId.current !== null) load(activeId.current);
        },
      ),
    [load],
  );

  /** Reloads everything. `load` ignores a project that is no longer active. */
  const refresh = useCallback(() => {
    loadGlobal().catch(() => {});
    if (projectId !== null) load(projectId);
  }, [loadGlobal, load, projectId]);

  /** The active project's data has loaded; until then nothing from another project may render. */
  const scoped = loaded !== null && loaded.projectId === projectId;

  return {
    projects,
    project,
    setActiveProjectId,
    providers,
    github,
    live,
    data: scoped ? loaded.data : NO_DATA,
    scoped,
    loadError,
    retry,
    refresh,
  };
}
