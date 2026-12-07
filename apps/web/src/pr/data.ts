import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { EditorInfo, InboxItem, MergeStepKind, PreviewInfo, ReviewComment, ServerEvent, Task, WorktreeContents } from '#shared';
import { ApiError, api, type TaskDiff } from '../api.ts';
import { liveStore } from '../live.ts';
import { createCommentDrafts, hasText, isOn, type CommentDraft } from '../shell/commentDrafts.ts';
import { DRAFTS_KEY } from '../shell/draftStorage.ts';
import { createEmitter } from '../shell/emitter.ts';
import { createKeyedLoads, type KeyedLoads, type Loaded } from '../shell/keyedLoads.ts';
import { createRequests, type RequestState } from '../shell/requests.ts';
import { createTaskActions, type TaskAction, type TaskActionState } from '../shell/taskActions.ts';
import { createTaskEvents, type TaskLog } from '../shell/taskEvents.ts';
import { createTaskPages } from '../shell/taskPages.ts';
import { createTextDrafts } from '../shell/textDrafts.ts';
import { commentKey, createCommentMutations } from './commentMutations.ts';
import { commentPlace } from './comments.ts';
import { diffStep, isTaskDiff, patchBytes } from './diff.ts';

// One of each for the whole app, so what is loaded, typed and asked for outlives every view.

const MAX_RECORDS = 40;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

export const taskLogs = createTaskEvents((taskId, page) => api.listTaskEvents(taskId, page), { page: 500, maxTasks: 20 });
export const taskPages = createTaskPages();
export const commentDrafts = createCommentDrafts({ storage: () => localStorage, newId: randomId, now: Date.now });
export const textDrafts = createTextDrafts();
export const requests = createRequests();
export const taskActions = createTaskActions();

/** Not `randomUUID`: it is missing where the app is not served as a secure context. */
function randomId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

window.addEventListener('storage', (e) => {
  if (e.key === DRAFTS_KEY || e.key === null) commentDrafts.storageChanged(e.key === null ? null : e.newValue);
});

/** Tasks whose page is on screen, and how often. */
const shownTasks = new Map<string, number>();

function keepShown(taskId: string): () => void {
  shownTasks.set(taskId, (shownTasks.get(taskId) ?? 0) + 1);
  return () => {
    const left = (shownTasks.get(taskId) ?? 1) - 1;
    if (left === 0) shownTasks.delete(taskId);
    else shownTasks.set(taskId, left);
  };
}

/** By task id, as everything here up to the next note. */
export const diffs = createKeyedLoads<TaskDiff>((taskId) => api.getTaskDiff(taskId), {
  max: MAX_RECORDS,
  maxBytes: MAX_DIFF_BYTES,
  bytesOf: patchBytes,
  isNeeded: (taskId) => shownTasks.has(taskId) || isWriting(taskId),
});
/** Which files changed, and how much; no patches. */
const diffFiles = createKeyedLoads<TaskDiff>((taskId) => api.getTaskDiff(taskId, { patches: false }), { max: MAX_RECORDS });
export const comments = createKeyedLoads<ReviewComment[]>(async (taskId) => (await api.listComments(taskId)).comments, { max: MAX_RECORDS });
export const previews = createKeyedLoads<PreviewInfo>(async (taskId) => (await api.getPreview(taskId)).preview, { max: MAX_RECORDS });
/** What removing a merged task's worktree would lose. */
export const worktrees = createKeyedLoads<WorktreeContents | 'gone'>(async (taskId) => (await api.getWorktree(taskId)).worktree ?? 'gone', { max: MAX_RECORDS });
/** By project id. */
export const inboxHistory = createKeyedLoads<InboxItem[]>(async (projectId) => (await api.listInbox(projectId, true)).items, { max: MAX_RECORDS });
export const overlaps = createKeyedLoads(async (projectId) => (await api.getOrchestrator(projectId)).fileOverlaps, { max: MAX_RECORDS });
/** The one key is `EDITORS`. */
export const editors = createKeyedLoads<EditorInfo[]>(async () => (await api.listEditors()).editors, { max: 1 });
export const EDITORS = 'editors';
/** Captured check output, by `vaultKey`. */
export const vaultOutput = createKeyedLoads<string>(
  async (key) => {
    const [projectId, handle] = JSON.parse(key) as [string, string];
    return (await api.queryVault(projectId, { handle, startLine: 1, endLine: MAX_OUTPUT_LINES })).result;
  },
  { max: MAX_RECORDS },
);
const MAX_OUTPUT_LINES = 2_000;
export const vaultKey = (projectId: string, handle: string) => JSON.stringify([projectId, handle]);

/** Records some view has asked for: their changes are followed. */
function isFollowed(loads: { get: (key: string) => Loaded<unknown> }, key: string): boolean {
  const state = loads.get(key);
  return state.value !== null || state.loading;
}

liveStore.onEvent((event: ServerEvent) => {
  switch (event.type) {
    case 'task.event':
      taskLogs.onEvent(event.event);
      break;
    case 'task.updated':
      if (isFollowed(comments, event.taskId)) void comments.load(event.taskId);
      break;
    case 'preview.updated':
      if (isFollowed(previews, event.taskId)) previews.set(event.taskId, () => event.preview);
      break;
  }
});

let streamOpens = 0;
const opens = createEmitter();

/** The event stream (re)opened: what was announced meanwhile was missed. */
export function streamOpened(): void {
  streamOpens += 1;
  taskLogs.reopened();
  opens.emit();
}

/** Counts how often the event stream opened: a load that depends on it runs again after a break. */
function useStreamOpens(): number {
  return useSyncExternalStore(opens.subscribe, () => streamOpens);
}

// ---- Reading -----------------------------------------------------------------

/** A record as it is now; `key` null reads nothing. */
export function useLoaded<T>(loads: KeyedLoads<T>, key: string | null): Loaded<T> {
  return useSyncExternalStore(loads.subscribe, () => loads.get(key ?? ''));
}

/** Loads a record when the view first needs it, and again whenever `signal` changes. */
export function useLoad<T>(loads: KeyedLoads<T>, key: string | null, signal: unknown = null): Loaded<T> {
  useEffect(() => {
    if (key !== null) void loads.load(key);
  }, [loads, key, signal]);
  return useLoaded(loads, key);
}

export function useComments(taskId: string | null): Loaded<ReviewComment[]> {
  return useLoad(comments, taskId, useStreamOpens());
}

export function usePreview(taskId: string): Loaded<PreviewInfo> {
  return useLoad(previews, taskId, useStreamOpens());
}

export function useCommentDrafts(taskId: string): readonly CommentDraft[] {
  return useSyncExternalStore(commentDrafts.subscribe, () => commentDrafts.list(taskId));
}

/** Whether a draft can take text, and whether what it has is kept when the window closes. */
export function useDraftRoom(id: string): { hasRoom: boolean; isStored: boolean } {
  const hasRoom = useSyncExternalStore(commentDrafts.subscribe, () => commentDrafts.hasRoom(id));
  const isStored = useSyncExternalStore(commentDrafts.subscribe, () => commentDrafts.isStored(id));
  return { hasRoom, isStored };
}

/** Text is being written on the task's loaded diff: a new comment, or an edit of one that is on it. */
function isWriting(taskId: string): boolean {
  const shown = diffs.get(taskId).value;
  if (shown === null) return false;
  if (commentDrafts.list(taskId).some((d) => (d.saving || hasText(d)) && isOn(d, shown))) return true;
  return comments.get(taskId).value?.some((c) => textDrafts.get(commentKey(c.id)) !== undefined && commentPlace(c, shown) === 'current') === true;
}

function subscribeWriting(onChange: () => void): () => void {
  const stops = [commentDrafts, comments, textDrafts, diffs].map((store) => store.subscribe(onChange));
  return () => stops.forEach((stop) => stop());
}

/** Loads the diff with its patches. Drafts on another one stay as they are; untouched editors there go. */
async function loadDiff(taskId: string, wanted?: (next: TaskDiff, shown: TaskDiff | null) => boolean): Promise<boolean> {
  const applied = await diffs.load(taskId, wanted);
  const { baseSha = null, headSha = null } = diffs.get(taskId).value ?? {};
  if (applied && baseSha !== null && headSha !== null) commentDrafts.diffReloaded(taskId, { baseSha, headSha });
  return applied;
}

/** Loads the task's diff again, also while text is written on the shown one. */
export async function reloadDiff(taskId: string): Promise<void> {
  await Promise.all([loadDiff(taskId), diffFiles.load(taskId)]);
}

interface TaskDiffs {
  /** With patches: loaded where they are shown. `stale`: not the task's any more, but text is being written on it. */
  readonly full: Loaded<TaskDiff> & { readonly stale: boolean };
  /** What is on screen: the full diff where there is one, else only which files changed. */
  readonly shown: TaskDiff | null;
  /** Why what is shown may not be the task's. */
  readonly error: string | null;
}

/** The task's diff. `patches`: something that shows them is on screen. */
export function useTaskDiff(task: Task, patches: boolean): TaskDiffs {
  const key = task.branch === null ? null : task.id;
  const full = useLoaded(diffs, key);
  const files = useLoaded(diffFiles, key);
  const writing = useSyncExternalStore(subscribeWriting, () => isWriting(task.id));
  useEffect(() => keepShown(task.id), [task.id]);

  const step = key === null ? 'keep' : diffStep(full.value, task, writing);
  const load = patches && step === 'load';
  const loadFiles = key !== null && diffStep(files.value, task, false) === 'load';
  useEffect(() => {
    // Text may have been begun on the shown diff by the time the other one is here.
    if (load) void loadDiff(task.id, (_next, shown) => shown === null || !isWriting(task.id));
  }, [load, task.id, task.branch, task.status, task.headSha, task.baseSha]);
  useEffect(() => {
    if (loadFiles) void diffFiles.load(task.id);
  }, [loadFiles, task.id, task.branch, task.status, task.headSha, task.baseSha]);

  const stale = step === 'stale';
  const usesFull = full.value !== null && (patches || stale || isTaskDiff(full.value, task));
  return {
    full: useMemo(() => ({ ...full, stale }), [full, stale]),
    shown: usesFull ? full.value : files.value,
    error: usesFull ? full.error : files.error,
  };
}

export function useTaskLog(taskId: string): TaskLog {
  useEffect(() => void taskLogs.open(taskId), [taskId]);
  return useSyncExternalStore(taskLogs.subscribe, () => taskLogs.get(taskId));
}

/** What was opened or closed by hand on a task's page. */
export function useFolds(pageKey: string): ReadonlyMap<string, boolean> {
  return useSyncExternalStore(taskPages.subscribe, () => taskPages.folds(pageKey));
}

/** Whether one thing on a task's page is open, and a way to change that. */
export function useFold(pageKey: string, id: string, initial: boolean): [open: boolean, set: (open: boolean) => void] {
  return [useFolds(pageKey).get(id) ?? initial, (open) => taskPages.setFold(pageKey, id, open)];
}

export function useRequest(key: string): RequestState {
  return useSyncExternalStore(requests.subscribe, () => requests.get(key));
}

export function useTextDraft(key: string): string | undefined {
  return useSyncExternalStore(textDrafts.subscribe, () => textDrafts.get(key));
}

// ---- Requests ----------------------------------------------------------------

export const actionKey = (action: 'editor' | 'preview' | 'worktree' | 'cancel' | 'ci' | `step ${MergeStepKind}`, taskId: string) => `${action}:${taskId}`;
export const noteKey = (taskId: string) => `note:${taskId}`;
export { commentKey };

/** What is being done with a task (or with an Inbox item that is about none), whichever view began it. */
export function useTaskAction(subject: string): TaskActionState {
  return useSyncExternalStore(taskActions.subscribe, () => taskActions.get(subject));
}

const HEAD_CHANGED = 'This change has a new commit. Review it before merging.';

const hasCode = (e: unknown, code: string): boolean => e instanceof ApiError && e.code === code;

export const isHeadChanged = (e: unknown): boolean => hasCode(e, 'HEAD_CHANGED');

/** Does one thing with a task, unless another one is in flight. False when it was not done. */
export function taskAction(subject: string, action: TaskAction, call: () => Promise<unknown>): Promise<boolean> {
  return taskActions.run(subject, action, async () => {
    try {
      await call();
    } catch (e) {
      // Whether it was merged is not known: the task says so, and why.
      if (hasCode(e, 'MERGE_UNKNOWN')) return;
      throw isHeadChanged(e) ? new Error(HEAD_CHANGED) : e;
    }
  });
}

/**
 * Stops the task's running build; the task, blocked, arrives as `task.updated`. `run` is the run that was shown:
 * when another one has started since, it is not stopped.
 */
export function cancelTask(taskId: string, run: number | null): Promise<boolean> {
  return requests.run(actionKey('cancel', taskId), () => api.cancelTask(taskId, run === null ? {} : { run }));
}

/** Reads the CI status of the task's PR from GitHub again; the task arrives as `task.updated`. */
export function refreshTaskCi(taskId: string): Promise<boolean> {
  return requests.run(actionKey('ci', taskId), () => api.refreshTaskCi(taskId));
}

/** Does a step after a merge again; whether it worked is on the task. */
export function retryMergeStep(taskId: string, kind: MergeStepKind): Promise<boolean> {
  return requests.run(actionKey(`step ${kind}`, taskId), () => api.retryMergeStep(taskId, kind));
}

/** Removes a merged task's worktree with what it was shown to hold. When that changed, what it holds now is loaded. */
export function removeWorktree(taskId: string, fingerprint: string): Promise<boolean> {
  return requests.run(actionKey('worktree', taskId), async () => {
    try {
      await api.removeWorktree(taskId, fingerprint);
    } catch (e) {
      if (hasCode(e, 'WORKTREE_CHANGED') || hasCode(e, 'WORKTREE_NOT_VERIFIED')) await worktrees.load(taskId);
      throw e;
    }
  });
}

/** Sends the task back with the note that is written for it. The note goes once it was sent. */
export async function requestChanges(task: Pick<Task, 'id'>): Promise<boolean> {
  const note = textDrafts.get(noteKey(task.id)) ?? '';
  const sent = await taskAction(task.id, 'changes', () => api.requestChanges(task.id, { note: note.trim() || null }));
  if (sent) textDrafts.drop(noteKey(task.id), note);
  return sent;
}

export const commentMutations = createCommentMutations({ api, comments, drafts: commentDrafts, texts: textDrafts, requests });

// ---- App preview -------------------------------------------------------------

/** Starts or stops the preview; what it does next arrives as `preview.updated`. */
export function setPreviewRunning(taskId: string, running: boolean): Promise<boolean> {
  return requests.run(actionKey('preview', taskId), async () => {
    let changedMeanwhile = false;
    const stop = liveStore.onEvent((e) => {
      if (e.type === 'preview.updated' && e.taskId === taskId) changedMeanwhile = true;
    });
    try {
      const { preview } = await (running ? api.startPreview(taskId) : api.stopPreview(taskId));
      // An event that came first is at least as new as this answer.
      if (!changedMeanwhile) previews.set(taskId, () => preview);
    } finally {
      stop();
    }
  });
}
