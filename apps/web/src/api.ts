import type {
  ArchitectureDraft,
  BlueprintDoc,
  BlueprintKind,
  BlueprintVersion,
  ChallengeReport,
  CommitDiff,
  ContextSnapshot,
  DeepenAnalysis,
  DiffFile,
  EditorInfo,
  HandoffPreview,
  InboxItem,
  Initiative,
  InitiativePatchInput,
  MessageAttachment,
  MergeStepKind,
  MockupScreen,
  PreviewInfo,
  Project,
  ProjectObservabilitySummary,
  ProjectSettings,
  ProviderAuthState,
  ProviderInstallState,
  ProviderInstallTarget,
  ProviderKind,
  ProviderStatus,
  ReviewComment,
  ReviewCommentInput,
  ReviewCommentPatch,
  ScopeBrief,
  SecondOpinion,
  ServerEvent,
  SideChat,
  SideChatMessage,
  SideMessageInput,
  SideMessageResult,
  SideTurn,
  StudioMessage,
  StudioMessageInput,
  StudioMessageResult,
  Task,
  TaskEventPage,
  TaskTrack,
  Turn,
  WorktreeContents,
} from '#shared';
import { parseUploaded } from './shell/messageAttachments.ts';

/** Mirrors `RepoInspection` from the git layer (the web app only imports `#shared`). */
export interface RepoInspection {
  exists: boolean;
  isGitRepo: boolean;
  currentBranch: string | null;
  branches: string[];
  defaultBranch: string | null;
  remoteUrl: string | null;
  githubRepo: string | null;
  dirty: boolean;
}

/** One file of {@link TaskDiff}. Lines of a `binary` or `tooLarge` file are not shown and cannot be commented on. */
export type TaskDiffFile = DiffFile;

/**
 * Mirrors `GET /api/tasks/:id/diff`. When `commentable`, `files` are exactly the diff of the recorded pair
 * `baseSha..headSha`, which a new comment has to name; otherwise it is the branch or working tree as it is now.
 */
export interface TaskDiff extends CommitDiff {
  totalAdditions: number;
  totalDeletions: number;
  baseRef: string;
  headRef: string | null;
  baseSha: string | null;
  headSha: string | null;
  commentable: boolean;
  /** Every file's `patch` is empty because it was not asked for. */
  patchesOmitted: boolean;
}

export type ProjectPatch = Partial<{
  name: string;
  description: string;
  githubRepo: string | null;
  settings: Partial<ProjectSettings>;
}>;

/** Mirrors `GET /api/providers/:id/auth`. */
export interface ProviderSetupSnapshot {
  auth: ProviderAuthState;
  install: ProviderInstallState;
  supportsAuth: boolean;
  supportsLogout: boolean;
  installCommands: { cli: string | null; adapter: string | null };
}

/** A request the server refused. `code` is the server's reason, when it gave one. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The error a refusal stands for: the server's text (its code comes on its own), or `fallback`. */
function refusal(data: unknown, status: number, fallback: string): ApiError {
  const fields = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  // Only what has the right type counts: anything else in an error body is no reason.
  const code = typeof fields.code === 'string' ? fields.code : null;
  const error = typeof fields.error === 'string' ? fields.error : '';
  return new ApiError(error.replace(`[Invariant:${code}] `, '') || fallback, status, code);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw refusal(data, res.status, `Request failed (${res.status})`);
  return data as T;
}

/** What an upload sends: a file (as it was picked, dropped or pasted), or a pasted text. */
export interface AttachmentUpload {
  readonly kind: string;
  readonly file?: File | undefined;
  readonly text?: string | undefined;
}

/** The body of `POST /api/attachments`: a file as form data (its one field `file`), a pasted text as JSON. */
export function uploadBody(item: AttachmentUpload): { body: FormData | string; contentType: string | null } {
  if (item.file !== undefined) {
    const form = new FormData();
    form.append('file', item.file, item.file.name);
    // The browser sets the multipart type with its boundary.
    return { body: form, contentType: null };
  }
  if (item.kind === 'pasted-text' && item.text !== undefined) {
    return { body: JSON.stringify({ kind: 'pasted-text', text: item.text }), contentType: 'application/json' };
  }
  throw new Error('Upload failed');
}

/** The part of `XMLHttpRequest` an upload uses. */
export type UploadRequest = Pick<XMLHttpRequest, 'open' | 'setRequestHeader' | 'send' | 'abort' | 'status' | 'responseText' | 'onload' | 'onerror' | 'onabort'> & {
  readonly upload: Pick<XMLHttpRequestUpload, 'onprogress'>;
};

/** An upload that hears nothing (no progress, no answer) for this long is stopped, to be retried. */
export const UPLOAD_STALL_MS = 60_000;
export const UPLOAD_STALLED = 'Upload stalled. Retry it.';

/** The timers an upload uses (the browser's by default). */
export interface UploadClock {
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (timer: unknown) => void;
}

const BROWSER_CLOCK: UploadClock = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Uploads one attachment, reporting how much of it is sent (0..1); `signal` stops it. Resolves with the attachment as
 * the server keeps it; rejects with the server's reason, or "Upload failed", or "Upload stopped", or (nothing heard for
 * `UPLOAD_STALL_MS`) "Upload stalled. Retry it.". It always settles.
 * (`XMLHttpRequest`, since `fetch` does not report the progress of what it sends.)
 */
export function uploadAttachment(
  item: AttachmentUpload,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
  open: () => UploadRequest = () => new XMLHttpRequest(),
  clock: UploadClock = BROWSER_CLOCK,
): Promise<MessageAttachment> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Upload stopped'));
      return;
    }
    let body: ReturnType<typeof uploadBody>;
    try {
      body = uploadBody(item);
    } catch (e) {
      reject(e as Error);
      return;
    }
    const xhr = open();
    let timer: unknown = null;
    let stalled = false;
    let settled = false;
    const stop = () => xhr.abort();
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clock.clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      outcome();
    };
    /** Heard from it: the stall timeout starts again. */
    const heard = () => {
      if (settled) return;
      if (timer !== null) clock.clearTimeout(timer);
      timer = clock.setTimeout(() => {
        stalled = true;
        xhr.abort();
        // An abort that reports nothing still ends it.
        finish(() => reject(new Error(UPLOAD_STALLED)));
      }, UPLOAD_STALL_MS);
    };
    xhr.open('POST', '/api/attachments');
    if (body.contentType !== null) xhr.setRequestHeader('Content-Type', body.contentType);
    xhr.upload.onprogress = (e) => {
      heard();
      try {
        if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
      } catch {
        // what shows the progress never stops the upload
      }
    };
    xhr.onload = () => {
      let outcome: () => void;
      try {
        let data: unknown = {};
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          // not JSON: nothing the server said
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          const error = refusal(data, xhr.status, 'Upload failed');
          outcome = () => reject(error);
        } else {
          // Exactly an attachment as the server keeps it; anything else is a failed upload.
          const attachment = parseUploaded(data);
          outcome = attachment === null ? () => reject(new Error('Upload failed')) : () => resolve(attachment);
        }
      } catch {
        outcome = () => reject(new Error('Upload failed'));
      }
      finish(outcome);
    };
    xhr.onerror = () => finish(() => reject(new Error('Upload failed')));
    xhr.onabort = () => finish(() => reject(new Error(stalled ? UPLOAD_STALLED : 'Upload stopped')));
    signal.addEventListener('abort', stop, { once: true });
    xhr.send(body.body);
    heard();
  });
}

export const api = {
  providers: () =>
    request<{ providers: ProviderStatus[]; github: { available: boolean; reason?: string } }>('/api/providers'),

  /** The provider's current sign-in flow and install, and what Settings can run for it. */
  providerSetup: (id: ProviderKind) => request<ProviderSetupSnapshot>(`/api/providers/${encodeURIComponent(id)}/auth`),
  /** Starts the vendor CLI's own sign-in; progress arrives as `provider.auth` events. */
  startProviderAuth: (id: ProviderKind, method?: 'browser' | 'deviceCode') =>
    request<{ auth: ProviderAuthState }>(`/api/providers/${encodeURIComponent(id)}/auth/start`, {
      method: 'POST',
      body: JSON.stringify(method ? { method } : {}),
    }),
  /** Passes the one-time code the vendor page shows to the CLI. */
  respondProviderAuth: (id: ProviderKind, flowId: string, code: string) =>
    request<{ auth: ProviderAuthState }>(`/api/providers/${encodeURIComponent(id)}/auth/respond`, {
      method: 'POST',
      body: JSON.stringify({ flowId, code }),
    }),
  cancelProviderAuth: (id: ProviderKind, flowId?: string) =>
    request<{ auth: ProviderAuthState }>(`/api/providers/${encodeURIComponent(id)}/auth/cancel`, {
      method: 'POST',
      body: JSON.stringify(flowId ? { flowId } : {}),
    }),
  logoutProvider: (id: ProviderKind) =>
    request<{ auth: ProviderAuthState }>(`/api/providers/${encodeURIComponent(id)}/auth/logout`, { method: 'POST' }),
  /** Runs the install command the user confirmed (`confirmCommand` is always sent as `true` from the confirm dialog). */
  installProvider: (id: ProviderKind, target: ProviderInstallTarget) =>
    request<{ install: ProviderInstallState }>(`/api/providers/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      body: JSON.stringify({ confirmCommand: true, target }),
    }),
  cancelProviderInstall: (id: ProviderKind) =>
    request<{ install: ProviderInstallState }>(`/api/providers/${encodeURIComponent(id)}/install/cancel`, { method: 'POST' }),

  getApiKeys: () => request<{ configured: Record<string, boolean> }>('/api/settings/api-keys'),
  saveApiKeys: (keys: Record<string, string | null>) =>
    request<{ configured: Record<string, boolean> }>('/api/settings/api-keys', {
      method: 'PUT',
      body: JSON.stringify(keys),
    }),

  listProjects: () => request<{ projects: Project[] }>('/api/projects'),
  inspectRepo: (repoPath: string) =>
    request<RepoInspection>('/api/projects/inspect-repo', {
      method: 'POST',
      body: JSON.stringify({ repoPath }),
    }),
  createProject: (input: { name: string; description?: string; repoPath: string; githubRepo?: string | null; settings?: Partial<ProjectSettings> }) =>
    request<{ project: Project }>('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
  updateProject: (id: string, patch: ProjectPatch) =>
    request<{ project: Project }>(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  /** Deletes the project from Assembly Line only: its repository's files are left as they are. */
  deleteProject: (id: string) => request<{ ok: true }>(`/api/projects/${id}`, { method: 'DELETE' }),

  listInitiatives: (projectId: string) =>
    request<{ initiatives: Initiative[]; turns: Turn[]; sideChats: SideChat[]; sideTurns: SideTurn[] }>(`/api/projects/${projectId}/initiatives`),
  createInitiative: (projectId: string, input: { title: string; intent: string }) =>
    request<{ initiative: Initiative }>(`/api/projects/${projectId}/initiatives`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getInitiative: (id: string) =>
    request<{ initiative: Initiative; messages: StudioMessage[] }>(`/api/initiatives/${id}`),
  sendStudioMessage: (id: string, message: StudioMessageInput) =>
    request<StudioMessageResult>(`/api/initiatives/${id}/messages`, { method: 'POST', body: JSON.stringify(message) }),
  /** Stops the agents answering or drafting for an initiative; `cancelled` is false when nothing was running. */
  cancelInitiativeTurn: (id: string) => request<{ cancelled: boolean }>(`/api/initiatives/${id}/cancel`, { method: 'POST' }),
  /** Stops the role answering in a side chat. */
  cancelSideChatTurn: (id: string) => request<{ cancelled: boolean }>(`/api/side-chats/${id}/cancel`, { method: 'POST' }),
  createSideChat: (initiativeId: string) =>
    request<{ sideChat: SideChat }>(`/api/initiatives/${initiativeId}/side-chats`, { method: 'POST' }),
  renameSideChat: (id: string, title: string) =>
    request<{ sideChat: SideChat }>(`/api/side-chats/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  deleteSideChat: (id: string) => request<{ ok: true }>(`/api/side-chats/${id}`, { method: 'DELETE' }),
  listSideMessages: (id: string) => request<{ messages: SideChatMessage[] }>(`/api/side-chats/${id}/messages`),
  sendSideMessage: (id: string, message: SideMessageInput) =>
    request<SideMessageResult>(`/api/side-chats/${id}/messages`, { method: 'POST', body: JSON.stringify(message) }),
  /** Uploads a file or a pasted text for the message box (see `uploadAttachment`). */
  uploadAttachment: (item: AttachmentUpload, signal: AbortSignal, onProgress: (progress: number) => void) => uploadAttachment(item, signal, onProgress),
  /** Deletes an upload no message holds (409 `ATTACHMENT_IN_USE` once one does, 404 when it is unknown). */
  /** Keeps uploads no message took a while longer (`KeepAttachmentsSchema`): answers `{ kept, claimed }`; any other id is gone. */
  keepAttachments: (ids: readonly string[], signal?: AbortSignal) =>
    request<unknown>('/api/attachments/keep', { method: 'POST', body: JSON.stringify({ ids }), ...(signal ? { signal } : {}) }),
  /**
   * Direct plan edits (phase, UI flag, Verification, brief / draft fields). Brief and draft patches are shallow-merged.
   * `planRevision` is the plan they were made on; the server refuses (409 `PLAN_CHANGED`) when it is another one now.
   */
  patchInitiative: (id: string, patch: InitiativePatchInput) =>
    request<{ initiative: Initiative }>(`/api/initiatives/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  /** Phase 1: exactly one PM call. */
  draftScope: (id: string) =>
    request<{ initiative: Initiative; brief: ScopeBrief; message: StudioMessage }>(`/api/initiatives/${id}/scope`, {
      method: 'POST',
    }),
  /** Phase 2: one Architect call, plus exactly one more with `secondOpinion: true`. */
  draftArchitecture: (id: string, opts?: { secondOpinion?: boolean }) =>
    request<{
      initiative: Initiative;
      draft: ArchitectureDraft;
      messages: StudioMessage[];
      secondOpinion: SecondOpinion | null;
    }>(`/api/initiatives/${id}/architecture`, { method: 'POST', body: JSON.stringify(opts ?? {}) }),
  /** One cross-family audit call over the current Architecture draft. */
  runSecondOpinion: (id: string) =>
    request<{ initiative: Initiative; secondOpinion: SecondOpinion; message: StudioMessage }>(
      `/api/initiatives/${id}/second-opinion`,
      { method: 'POST' },
    ),
  deepenInitiative: (id: string) =>
    request<{ initiative: Initiative; analysis: DeepenAnalysis }>(`/api/initiatives/${id}/deepen`, { method: 'POST' }),
  challengeInitiative: (id: string) =>
    request<{ initiative: Initiative; report: ChallengeReport }>(`/api/initiatives/${id}/challenge`, { method: 'POST' }),
  /** `planRevision` is the plan on screen; the server refuses (409 `PLAN_CHANGED`) when it is another one now. */
  approveInitiative: (id: string, planRevision: string) =>
    request<{ initiative: Initiative; tasks: Task[] }>(`/api/initiatives/${id}/approve`, { method: 'POST', body: JSON.stringify({ planRevision }) }),

  listBlueprint: (projectId: string) =>
    request<{ docs: BlueprintDoc[]; mockups: MockupScreen[]; pendingFiles: number }>(`/api/projects/${projectId}/blueprint`),
  /**
   * `baseVersion` is the version the content was made from; the server refuses (409) when there is a newer one. Without
   * it a new document is created, and refused (409) when there is one already.
   */
  saveBlueprintDoc: (
    projectId: string,
    input: {
      kind: BlueprintKind;
      slug: string;
      title: string;
      content: string;
      summary?: string;
      approve?: boolean;
      initiativeId?: string | null;
      baseVersion?: number;
    },
  ) =>
    request<{ doc: BlueprintDoc }>(`/api/projects/${projectId}/blueprint`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /** `version` is the version on screen; the server refuses (409) if a newer one was saved since. */
  approveBlueprintDoc: (docId: string, version?: number) =>
    request<{ doc: BlueprintDoc }>(`/api/blueprint/${docId}/approve`, {
      method: 'POST',
      body: version === undefined ? undefined : JSON.stringify({ version }),
    }),
  listBlueprintVersions: (docId: string) =>
    request<{ versions: BlueprintVersion[] }>(`/api/blueprint/${docId}/versions`),
  saveMockup: (
    projectId: string,
    input: { docId: string; slug: string; title: string; html: string; summary?: string; approved?: boolean },
  ) =>
    request<{ mockup: MockupScreen }>(`/api/projects/${projectId}/mockups`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  approveMockup: (mockupId: string) =>
    request<{ mockup: MockupScreen }>(`/api/mockups/${mockupId}/approve`, { method: 'POST' }),
  importRepoBlueprints: (projectId: string) =>
    request<{ docs: BlueprintDoc[] }>(`/api/projects/${projectId}/blueprint/import`, { method: 'POST' }),
  /** Writes approved files that are not in the repo yet; refused (409 `BLUEPRINT_FILES_PENDING`) while one cannot be. */
  writeBlueprintFiles: (projectId: string) =>
    request<{ pendingFiles: number }>(`/api/projects/${projectId}/blueprint/write-files`, { method: 'POST' }),
  getMockupFrame: (mockupId: string) =>
    request<{ url: string }>(`/api/mockups/${mockupId}/frame`, { method: 'POST' }),

  listTasks: (projectId: string) => request<{ tasks: Task[] }>(`/api/projects/${projectId}/tasks`),
  createTask: (
    projectId: string,
    input: { title: string; description?: string; track: TaskTrack; verificationOracle?: string },
  ) =>
    request<{ task: Task }>(`/api/projects/${projectId}/tasks`, { method: 'POST', body: JSON.stringify(input) }),
  /** Returns once the run is accepted; what happens next arrives as task events. */
  runTask: (taskId: string) => request<{ task: Task; run: number }>(`/api/tasks/${taskId}/run`, { method: 'POST' }),
  /**
   * Stops the task's running build; the task answered is blocked ("Cancelled by user"). With `run`, only that run:
   * refused with `TASK_RUN_CHANGED` when another one is running.
   */
  cancelTask: (taskId: string, opts: { run?: number } = {}) =>
    request<{ task: Task }>(`/api/tasks/${taskId}/cancel`, { method: 'POST', body: JSON.stringify(opts) }),
  /** Reads the CI status of the task's PR from GitHub again. */
  refreshTaskCi: (taskId: string) => request<{ task: Task }>(`/api/tasks/${taskId}/refresh-ci`, { method: 'POST' }),
  /** The last lines of the failed jobs of the failing GitHub Actions checks on the task's PR. */
  getTaskCiLogs: (taskId: string) =>
    request<{ prNumber: number; logs: string; runIds: string[]; checkNames: string[] }>(`/api/tasks/${taskId}/ci-logs`),
  /** Reruns the failed jobs of the failing GitHub Actions checks on the task's PR; its CI is pending after. */
  rerunTaskCi: (taskId: string) => request<{ rerunIds: string[]; task: Task }>(`/api/tasks/${taskId}/ci-rerun`, { method: 'POST' }),
  /** Merges exactly the reviewed commit (null: the task has none); refused with `HEAD_CHANGED` when another one is recorded. */
  mergeTask: (taskId: string, headSha: string | null) =>
    request<{ task: Task }>(`/api/tasks/${taskId}/merge`, { method: 'POST', body: JSON.stringify({ headSha }) }),
  /** Finds out what came of a merge whose outcome is not known; refused with `MERGE_UNKNOWN` while it cannot. */
  checkMerge: (taskId: string) => request<{ task: Task }>(`/api/tasks/${taskId}/merge/check`, { method: 'POST' }),
  retryMergeStep: (taskId: string, kind: MergeStepKind) => request<{ task: Task }>(`/api/tasks/${taskId}/merge-steps/${kind}/retry`, { method: 'POST' }),
  getWorktree: (taskId: string) => request<{ worktree: WorktreeContents | null }>(`/api/tasks/${taskId}/worktree`),
  /** Removes a merged task's worktree with what `fingerprint` stands for. */
  removeWorktree: (taskId: string, fingerprint: string) =>
    request<{ task: Task }>(`/api/tasks/${taskId}/worktree/remove`, { method: 'POST', body: JSON.stringify({ force: true, fingerprint }) }),
  getTaskDiff: (taskId: string, { patches = true }: { patches?: boolean } = {}) => request<TaskDiff>(`/api/tasks/${taskId}/diff${patches ? '' : '?patches=0'}`),

  /** The task's event log after `after` (a `seq`), oldest first, at most 1,000 per page. */
  listTaskEvents: (taskId: string, opts: { after?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (opts.after !== undefined) query.set('after', String(opts.after));
    if (opts.limit !== undefined) query.set('limit', String(opts.limit));
    return request<TaskEventPage>(`/api/tasks/${taskId}/events${query.size > 0 ? `?${query}` : ''}`);
  },
  /**
   * Sends the task back to its worker with the note and every open comment. Returns once the run is accepted;
   * `started` is false when this call repeats one whose run is still in flight.
   */
  requestChanges: (taskId: string, input: { note?: string | null } = {}) =>
    request<{ task: Task; run: number; started: boolean }>(`/api/tasks/${taskId}/request-changes`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  listComments: (taskId: string) => request<{ comments: ReviewComment[] }>(`/api/tasks/${taskId}/comments`),
  createComment: (taskId: string, input: ReviewCommentInput) =>
    request<{ comment: ReviewComment }>(`/api/tasks/${taskId}/comments`, { method: 'POST', body: JSON.stringify(input) }),
  updateComment: (commentId: string, patch: ReviewCommentPatch) =>
    request<{ comment: ReviewComment }>(`/api/comments/${commentId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteComment: (commentId: string) => request<{ ok: true }>(`/api/comments/${commentId}`, { method: 'DELETE' }),
  listEditors: () => request<{ editors: EditorInfo[] }>('/api/editors'),
  openInEditor: (taskId: string, editor: string) =>
    request<{ ok: true }>(`/api/tasks/${taskId}/open-editor`, { method: 'POST', body: JSON.stringify({ editor }) }),
  getPreview: (taskId: string) => request<{ preview: PreviewInfo }>(`/api/tasks/${taskId}/preview`),
  startPreview: (taskId: string) => request<{ preview: PreviewInfo }>(`/api/tasks/${taskId}/preview/start`, { method: 'POST' }),
  stopPreview: (taskId: string) => request<{ preview: PreviewInfo }>(`/api/tasks/${taskId}/preview/stop`, { method: 'POST' }),

  getOrchestrator: (projectId: string) =>
    request<{
      orchestratorContext: ContextSnapshot;
      readyTasks: Task[];
      activeTasks: Task[];
      fileOverlaps: Array<{ file: string; taskIds: string[]; taskTitles: string[] }>;
      recommendation: string;
    }>(`/api/projects/${projectId}/orchestrator`),

  listInbox: (projectId: string, all = false) =>
    request<{ items: InboxItem[] }>(`/api/projects/${projectId}/inbox${all ? '?all=1' : ''}`),
  /** `headSha`: the reviewed commit, where the chosen option merges. */
  resolveInbox: (id: string, input: { chosenOption?: string; note?: string; dismiss?: boolean; headSha?: string | null }) =>
    request<{ item: InboxItem }>(`/api/inbox/${id}/resolve`, { method: 'POST', body: JSON.stringify(input) }),

  listSessions: (projectId: string) =>
    request<{ sessions: ContextSnapshot[] }>(`/api/projects/${projectId}/sessions`),
  pinContextItem: (sessionId: string, itemId: string, pinned: boolean) =>
    request<{ snapshot: ContextSnapshot }>(`/api/sessions/${sessionId}/context/pin`, {
      method: 'POST',
      body: JSON.stringify({ itemId, pinned }),
    }),
  pruneContextItem: (sessionId: string, itemId: string) =>
    request<{ snapshot: ContextSnapshot; tokensSaved: number }>(`/api/sessions/${sessionId}/context/prune-item`, {
      method: 'POST',
      body: JSON.stringify({ itemId }),
    }),
  runEpochPrune: (sessionId: string) =>
    request<{ snapshot: ContextSnapshot; tokensSaved: number; prunedItemIds: string[] }>(
      `/api/sessions/${sessionId}/context/epoch-prune`,
      { method: 'POST' },
    ),
  previewHandoff: (sessionId: string) =>
    request<{ preview: HandoffPreview }>(`/api/sessions/${sessionId}/context/handoff-preview`),
  rotateHandoff: (sessionId: string) =>
    request<{ preview: HandoffPreview; snapshot: ContextSnapshot }>(`/api/sessions/${sessionId}/context/handoff`, {
      method: 'POST',
    }),

  /** With `sessionId`, as that session reads the vault. */
  queryVault: (projectId: string, input: { handle?: string; query?: string; startLine?: number; endLine?: number; sessionId?: string }) =>
    request<{ result: string }>(`/api/projects/${projectId}/vault/query`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  observability: (projectId: string) =>
    request<{ summary: ProjectObservabilitySummary }>(`/api/projects/${projectId}/observability`),
};

/** State of the live WebSocket event stream, shown in the status bar. */
export type LiveStatus = 'connecting' | 'live' | 'offline';

/**
 * Subscribes to server events. Reconnects with capped exponential backoff (0.5s → 10s) after the
 * socket drops, reporting each state change through `onStatus`. Returns an unsubscribe function.
 */
export function connectEvents(onEvent: (ev: ServerEvent) => void, onStatus?: (status: LiveStatus) => void): () => void {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    onStatus?.('connecting');
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onopen = () => {
      attempt = 0;
      onStatus?.('live');
    };
    ws.onmessage = (msg) => {
      try {
        onEvent(JSON.parse(msg.data) as ServerEvent);
      } catch {
        // ignore malformed messages
      }
    };
    ws.onclose = () => {
      if (stopped) return;
      onStatus?.('offline');
      timer = setTimeout(open, Math.min(10_000, 500 * 2 ** attempt++));
    };
  };

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    ws?.close();
  };
}
