// The Run panel's state for the active project (docs/ARCHITECTURE.md §9a): GET /projects/:id/run, each target's log, and
// whether the panel is open on which target. Kept apart from the main store: it is refetched on run_config.updated,
// product_run.updated replaces a target's status, product_run.log appends lines (store.ts onSideEvent).
import { useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { onSideEvent } from './store.ts';
import { appendLines } from './runModel.ts';
import type { ProductRunStatus, RunLogLine, RunTarget, RunView } from './types.ts';

export interface RunState {
  projectId: string | null;
  view: RunView | null;
  /** Lines per target, for the run whose id is in logRun. */
  logs: Partial<Record<RunTarget, RunLogLine[]>>;
  logRun: Partial<Record<RunTarget, string | null>>;
  panel: { open: boolean; target: RunTarget };
}

let state: RunState = { projectId: null, view: null, logs: {}, logRun: {}, panel: { open: false, target: 'main' } };
const listeners = new Set<() => void>();
const set = (patch: Partial<RunState> | ((s: RunState) => Partial<RunState>)) => {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function useRun<T>(sel: (s: RunState) => T): T { return useSyncExternalStore(subscribe, () => sel(state)); }
export const runState = () => state;

/** Loads the project's run view (config, open proposals, every target's status); a new project starts afresh. */
export async function loadRun(projectId: string) {
  if (state.projectId !== projectId) set({ projectId, view: null, logs: {}, logRun: {}, panel: { open: false, target: 'main' } });
  try {
    const view = await api.run(projectId);
    if (state.projectId === projectId) set({ view });
  } catch { /* the control shows nothing it cannot read */ }
}

/** Loads a target's log (the newest lines) when its run differs from the one held. */
export async function loadLog(target: RunTarget, force = false) {
  const pid = state.projectId;
  if (!pid) return;
  const runId = statusOf(target)?.runId ?? null;
  if (!force && state.logRun[target] === runId && state.logs[target]) return;
  try {
    const r = await api.runLogs(pid, target, { limit: 1000 });
    if (state.projectId !== pid) return;
    set(s => ({ logs: { ...s.logs, [target]: r.lines }, logRun: { ...s.logRun, [target]: r.runId } }));
  } catch { /* keep what is shown */ }
}

export const statusOf = (target: RunTarget): ProductRunStatus | undefined => state.view?.targets.find(t => t.target === target);

export function openRunPanel(target: RunTarget = state.panel.target) {
  set({ panel: { open: true, target } });
  void loadLog(target);
}
export function closeRunPanel() { set(s => ({ panel: { ...s.panel, open: false } })); }
export function setRunTarget(target: RunTarget) { set(s => ({ panel: { ...s.panel, target } })); void loadLog(target); }

/** Applies a status the server returned (start/stop/restart) or streamed. */
export function putStatus(run: ProductRunStatus) {
  set(s => {
    if (!s.view) return {};
    const targets = s.view.targets.some(t => t.target === run.target)
      ? s.view.targets.map(t => (t.target === run.target ? run : t)) : [...s.view.targets, run];
    // A new run starts a new log.
    const fresh = s.logRun[run.target] !== undefined && run.runId !== s.logRun[run.target];
    return {
      view: { ...s.view, targets },
      ...(fresh ? { logs: { ...s.logs, [run.target]: [] }, logRun: { ...s.logRun, [run.target]: run.runId } } : {}),
    };
  });
}

let refetch: ReturnType<typeof setTimeout> | undefined;
onSideEvent(e => {
  if (!state.projectId || e.projectId !== state.projectId) return;
  if (e.type === 'run_config.updated') { clearTimeout(refetch); refetch = setTimeout(() => void loadRun(state.projectId!), 150); return; }
  if (e.type === 'product_run.updated') { putStatus(e.run); return; }
  if (e.type === 'product_run.log') {
    set(s => {
      const held = s.logRun[e.target];
      // Lines of another run than the one held: that run's log starts here.
      const base = held === e.runId ? s.logs[e.target] ?? [] : [];
      return { logs: { ...s.logs, [e.target]: appendLines(base, e.lines) }, logRun: { ...s.logRun, [e.target]: e.runId } };
    });
  }
});
