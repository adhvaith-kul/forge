import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { EditorInfo, InboxItem, PreviewInfo, ReviewComment, ServerEvent, Task } from '#shared';
import { ApiError, api, type TaskDiff } from '../api.ts';
import { liveStore } from '../live.ts';
import { createCommentDrafts, hasDraftText, type CommentDraft } from '../shell/commentDrafts.ts';
import { createEmitter } from '../shell/emitter.ts';
import { createKeyedLoads, type KeyedLoads, type Loaded } from '../shell/keyedLoads.ts';
import { createRequests, type RequestState } from '../shell/requests.ts';
import { createTaskEvents, type TaskLog } from '../shell/taskEvents.ts';
import { createTaskPages } from '../shell/taskPages.ts';
import { createTextDrafts } from '../shell/textDrafts.ts';
import { commentPlace, withComment } from './comments.ts';
import { diffStep } from './diff.ts';

// One of each for the whole app, so what is loaded, typed and asked for outlives every view.

const MAX_RECORDS = 40;

export const taskLogs = createTaskEvents((taskId, page) => api.listTaskEvents(taskId, page), { page: 500, maxTasks: 20 });
export const taskPages = createTaskPages();
export const commentDrafts = createCommentDrafts();
export const textDrafts = createTextDrafts();
export const requests = createRequests();

/** By task id. */
export const diffs = createKeyedLoads<TaskDiff>((taskId) => api.getTaskDiff(taskId), MAX_RECORDS);
export const comments = createKeyedLoads<ReviewComment[]>(async (taskId) => (await api.listComments(taskId)).comments, MAX_RECORDS);
export const previews = createKeyedLoads<PreviewInfo>(async (taskId) => (await api.getPreview(taskId)).preview, MAX_RECORDS);
/** By project id. */
export const inboxHistory = createKeyedLoads<InboxItem[]>(async (projectId) => (await api.listInbox(projectId, true)).items, MAX_RECORDS);
export const overlaps = createKeyedLoads(async (projectId) => (await api.getOrchestrator(projectId)).fileOverlaps, MAX_RECORDS);
/** The one key is `EDITORS`. */
export const editors = createKeyedLoads<EditorInfo[]>(async () => (await api.listEditors()).editors, 1);
export const EDITORS = 'editors';
/** Captured check output, by `vaultKey`. */
export const vaultOutput = createKeyedLoads<string>(async (key) => {
  const [projectId, handle] = JSON.parse(key) as [string, string];
  return (await api.queryVault(projectId, { handle, startLine: 1, endLine: MAX_OUTPUT_LINES })).result;
}, MAX_RECORDS);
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

/** Text is being written on the task's shown diff: a new comment, or an edit of one that is on it. */
function isWriting(taskId: string): boolean {
  if (hasDraftText(commentDrafts.list(taskId))) return true;
  const shown = diffs.get(taskId).value;
  return (
    comments.get(taskId).value?.some((c) => textDrafts.get(commentKey(c.id)) !== undefined && commentPlace(c, shown) === 'current') === true
  );
}

function subscribeWriting(onChange: () => void): () => void {
  const stops = [commentDrafts, comments, textDrafts, diffs].map((store) => store.subscribe(onChange));
  return () => stops.forEach((stop) => stop());
}

/** The task's diff: loaded when it is not the task's (any more), but kept, as `stale`, while text is written on it. */
export function useTaskDiff(task: Task): Loaded<TaskDiff> & { stale: boolean } {
  const key = task.branch === null ? null : task.id;
  const loaded = useLoaded(diffs, key);
  const writing = useSyncExternalStore(subscribeWriting, () => isWriting(task.id));
  const step = key === null ? 'keep' : diffStep(loaded.value, task, writing);
  const load = step === 'load';
  useEffect(() => {
    // Text may have been begun on the shown diff by the time the other one is here.
    if (load) void diffs.load(task.id, (_next, shown) => shown === null || !isWriting(task.id));
  }, [load, task.id, task.branch, task.status, task.headSha, task.baseSha]);
  const stale = step === 'stale';
  return useMemo(() => ({ ...loaded, stale }), [loaded, stale]);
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

export type TaskAction = 'run' | 'merge' | 'changes';
export const TASK_ACTIONS: readonly TaskAction[] = ['run', 'merge', 'changes'];
export const actionKey = (action: TaskAction | 'editor' | 'preview', taskId: string) => `${action}:${taskId}`;
export const noteKey = (taskId: string) => `note:${taskId}`;
export const commentKey = (commentId: string) => `comment:${commentId}`;

/** Which of the task's actions is in flight; only one is at a time. */
export function useTaskAction(taskId: string): TaskAction | null {
  return useSyncExternalStore(requests.subscribe, () => TASK_ACTIONS.find((a) => requests.get(actionKey(a, taskId)).pending) ?? null);
}

/** A Run request of any task is in flight. */
export function useAnyRun(): boolean {
  return useSyncExternalStore(requests.subscribe, () => requests.anyPending('run:'));
}

/** Runs one of a task's actions, unless another one of it is in flight. */
export function taskAction(action: TaskAction, taskId: string, call: () => Promise<unknown>): Promise<boolean> {
  if (TASK_ACTIONS.some((a) => requests.get(actionKey(a, taskId)).pending)) return Promise.resolve(false);
  for (const a of TASK_ACTIONS) requests.dismiss(actionKey(a, taskId));
  return requests.run(actionKey(action, taskId), call);
}

/** Sends the task back with the note that is written for it. The note goes once it was sent. */
export async function requestChanges(task: Pick<Task, 'id'>): Promise<boolean> {
  const note = textDrafts.get(noteKey(task.id)) ?? '';
  const sent = await taskAction('changes', task.id, () => api.requestChanges(task.id, { note: note.trim() || null }));
  if (sent) textDrafts.drop(noteKey(task.id), note);
  return sent;
}

// ---- Comments ----------------------------------------------------------------

/** Shows a write's answer at once, then reads the list again: a load that was dropped for it may have had more. */
function changeComments(taskId: string, change: (list: ReviewComment[]) => ReviewComment[]): void {
  comments.set(taskId, (list) => (list === null ? null : change(list)));
  void comments.load(taskId);
}

function showComment(comment: ReviewComment): void {
  changeComments(comment.taskId, (list) => withComment(list, comment));
}

/** Sends a draft as a comment on the shown diff (`onSaved`: just before its editor goes). A failure keeps its text. */
export async function sendDraft(taskId: string, key: string, shown: Pick<TaskDiff, 'baseSha' | 'headSha'>, onSaved: () => void): Promise<void> {
  if (shown.baseSha === null || shown.headSha === null) return;
  const draft = commentDrafts.send(taskId, key);
  if (!draft) return;
  try {
    const { comment } = await api.createComment(taskId, {
      baseSha: shown.baseSha,
      headSha: shown.headSha,
      file: draft.file,
      side: draft.side,
      lineStart: draft.lineStart,
      lineEnd: draft.lineEnd,
      body: draft.body.trim(),
    });
    onSaved();
    commentDrafts.drop(taskId, key);
    showComment(comment);
  } catch (e) {
    commentDrafts.failed(taskId, key, { message: (e as Error).message, diffChanged: e instanceof ApiError && e.code === 'DIFF_CHANGED' });
  }
}

/** Loads the task's diff again; drafts whose lines are unchanged go on from there. */
export async function reloadDiff(taskId: string): Promise<void> {
  if (await diffs.load(taskId)) commentDrafts.diffReloaded(taskId);
}

export async function saveCommentEdit(comment: ReviewComment): Promise<void> {
  const key = commentKey(comment.id);
  const text = textDrafts.get(key);
  if (text === undefined || text.trim() === '') return;
  const saved = await requests.run(key, async () => showComment((await api.updateComment(comment.id, { body: text.trim() })).comment));
  if (saved) textDrafts.drop(key, text);
}

export function setCommentStatus(comment: ReviewComment, status: 'open' | 'resolved'): Promise<boolean> {
  return requests.run(commentKey(comment.id), async () => showComment((await api.updateComment(comment.id, { status })).comment));
}

export function deleteComment(comment: ReviewComment): Promise<boolean> {
  return requests.run(commentKey(comment.id), async () => {
    await api.deleteComment(comment.id);
    changeComments(comment.taskId, (list) => list.filter((c) => c.id !== comment.id));
    textDrafts.drop(commentKey(comment.id));
  });
}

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
