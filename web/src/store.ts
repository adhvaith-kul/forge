// Small external store (useSyncExternalStore) holding UI + server state, fed by REST and SSE.
import { useSyncExternalStore } from 'react';
import { api, token } from './api.ts';
import type {
  AppEvent, Discussion, DiscussionView, DocDetail, DocumentSummary, Effort, Group, GroupView, KbItem, Message, Project, ProviderStatus, Repo,
  ReviewData, Run, Source,
} from './types.ts';

export interface Optimistic { clientId: string; discussionId: string; text: string; targets: string[]; replyToId: string | null; error?: string }

export interface State {
  projects: Project[];
  groupsByProject: Record<string, Group[]>;
  expanded: Record<string, boolean>;
  selectedGroupId: string | null;
  selectedDiscussionId: string | null;
  groupView: GroupView | null;
  discussionView: DiscussionView | null;
  live: Record<string, string>;        // runId → streamed text
  optimistic: Optimistic[];
  providers: ProviderStatus[];
  connection: 'connecting' | 'open' | 'down';
  docsOpen: boolean;
  sidebarOpen: boolean;
  toast: { kind: 'error' | 'info'; text: string } | null;
  loaded: boolean;
  rightTab: 'review' | 'docs' | 'knowledge' | 'sources';
  /** D1: everything awaiting the owner's approval in the open project (server-computed). */
  review: ReviewData | null;
  sources: Source[];
  repos: Repo[];
  ghAvailable: boolean;
  docs: DocumentSummary[];
  selectedDocId: string | null;
  docDetail: DocDetail | null;
  kb: KbItem[];
  paneProjectId: string | null;
  paneGroupId: string | null;
  /** When set, the documents tab shows this version's changes (opened from a message's document chip). */
  docFocus: { artifactId: string; versionId: string } | null;
}

let state: State = {
  projects: [], groupsByProject: {}, expanded: {}, selectedGroupId: null, selectedDiscussionId: null,
  groupView: null, discussionView: null, live: {}, optimistic: [], providers: [], connection: 'connecting',
  // The pane is closed by default; it is opened per discussion (see paneFor / maybeAutoOpen).
  docsOpen: false, sidebarOpen: false, toast: null, loaded: false,
  rightTab: readPref('rightTab', 'docs'), review: null, sources: [], repos: [], ghAvailable: false, docs: [], selectedDocId: null, docDetail: null, kb: [], paneProjectId: null, paneGroupId: null,
  docFocus: null,
};
const listeners = new Set<() => void>();

function readPref<T>(k: string, d: T): T {
  try { const v = localStorage.getItem(`fo.${k}`); return v == null ? d : JSON.parse(v) as T; } catch { return d; }
}
function writePref(k: string, v: unknown) { try { localStorage.setItem(`fo.${k}`, JSON.stringify(v)); } catch { /* ignore */ } }

export function getState() { return state; }

/** E1: the model and effort the owner last chose per provider (explicit memory, used to preselect; never guessed). */
export function lastModelFor(provider: string): { model: string; effort: Effort | null } | null {
  return readPref<{ model: string; effort: Effort | null } | null>(`lastModel.${provider}`, null);
}
export function rememberModel(provider: string, model: string, effort: Effort | null) {
  if (provider && model) writePref(`lastModel.${provider}`, { model, effort });
}
export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  for (const l of listeners) l();
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => sel(state));
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string, kind: 'error' | 'info' = 'error') {
  setState({ toast: { kind, text } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setState({ toast: null }), 5000);
}
/** Run an action, surfacing failures as a toast. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn(); } catch (e) { toast((e as Error).message); return undefined; }
}

// ---------------------------------------------------------------- loading

export async function loadInitial() {
  const [{ projects }, prov] = await Promise.all([api.projects(), api.providers().catch(() => ({ providers: [] }))]);
  setState({ projects, providers: prov.providers, loaded: true });
  const lastGroup = readPref<string | null>('group', null);
  const lastDisc = readPref<string | null>('discussion', null);
  for (const p of projects) await loadGroups(p.id);
  const owner = Object.entries(state.groupsByProject).find(([, gs]) => gs.some(g => g.id === lastGroup));
  if (lastGroup && owner) {
    setState(s => ({ expanded: { ...s.expanded, [owner[0]]: true } }));
    await selectGroup(lastGroup, lastDisc ?? undefined);
  } else if (projects[0]) {
    // Open the most recently active group, like a messaging app.
    const recent = projects.flatMap(p => (state.groupsByProject[p.id] ?? []).map(g => ({ p, g })))
      .sort((x, y) => y.g.lastActivityAt.localeCompare(x.g.lastActivityAt))[0];
    const pid = recent?.p.id ?? projects[0].id;
    setState(s => ({ expanded: { ...s.expanded, [pid]: true } }));
    if (recent) await selectGroup(recent.g.id);
  }
}

export async function refreshProviders() {
  const prov = await api.providers().catch(() => ({ providers: [] as ProviderStatus[] }));
  setState({ providers: prov.providers });
}

export async function loadGroups(projectId: string) {
  const { groups } = await api.project(projectId);
  setState(s => ({ groupsByProject: { ...s.groupsByProject, [projectId]: groups } }));
}

export async function selectGroup(groupId: string, discussionId?: string) {
  const view = await api.group(groupId);
  const disc = view.discussions.find(d => d.id === discussionId) ?? view.discussions.find(d => d.status !== 'ended') ?? view.discussions[0];
  setState({ selectedGroupId: groupId, groupView: view, sidebarOpen: false });
  writePref('group', groupId);
  void loadPane(view.group.projectId, groupId);
  if (disc) await selectDiscussion(disc.id);
  else setState({ selectedDiscussionId: null, discussionView: null });
}

export async function refreshGroup() {
  const id = state.selectedGroupId;
  if (!id) return;
  const view = await api.group(id);
  if (state.selectedGroupId === id) setState({ groupView: view });
}

export async function selectDiscussion(id: string) {
  setState({ selectedDiscussionId: id, docsOpen: paneFor(id).open && wideScreen(), docFocus: null });
  writePref('discussion', id);
  const view = await api.discussion(id);
  if (state.selectedDiscussionId !== id) return;
  const live: Record<string, string> = {};
  for (const r of view.runs) if (r.status === 'running') live[r.id] = state.live[r.id] ?? '';
  setState({ discussionView: view, live });
  // Show this discussion's living document in the pane when it has one.
  if (view.document && state.selectedDocId !== view.document.id) void selectDoc(view.document.id).catch(() => {});
  maybeAutoOpen();
}

// ---------------------------------------------------------------- pane open/closed (per discussion)

interface PanePref { open: boolean; auto: boolean }
/** Per-discussion pane state: `open` follows the owner's toggle; `auto` = the one-time auto-open already happened. */
function paneFor(discussionId: string): PanePref {
  return readPref<PanePref>(`pane.${discussionId}`, { open: false, auto: false });
}
function writePane(discussionId: string, p: Partial<PanePref>) {
  writePref(`pane.${discussionId}`, { ...paneFor(discussionId), ...p });
}
const wideScreen = () => typeof window === 'undefined' || window.innerWidth >= 1180;

/**
 * Explicit rule (no guessing): the pane opens by itself once per discussion, the first time that discussion has a
 * document or a review item (a pending knowledge proposal from it). On narrow screens, where the pane would cover the
 * chat, it is not opened; the badge on the pane toggle shows the count instead.
 */
export function maybeAutoOpen() {
  const view = state.discussionView;
  const id = state.selectedDiscussionId;
  if (!view || !id || view.discussion.id !== id) return;
  if (paneFor(id).auto) return;
  const hasDoc = !!view.document || state.docs.some(d => d.discussionId === id);
  const hasReview = !!state.review && (state.review.knowledge.some(i => i.discussionId === id)
    || state.review.documents.some(d => d.document.discussionId === id));
  if (!hasDoc && !hasReview) return;
  if (!wideScreen()) { writePane(id, { auto: true }); return; }
  writePane(id, { auto: true, open: true });
  const tab: State['rightTab'] = hasDoc ? 'docs' : 'review';
  writePref('rightTab', tab);
  setState({ docsOpen: true, rightTab: tab });
  if (view.document && state.selectedDocId !== view.document.id) void selectDoc(view.document.id).catch(() => {});
}

/** Items waiting for the owner, as counted by the server (GET /projects/:id/review). */
export function reviewCount(s: State): number {
  return s.review?.count ?? 0;
}

/** Open the pane on a document version's changes (from a message's document chip). */
export async function openDocVersion(artifactId: string, versionId: string) {
  const id = state.selectedDiscussionId;
  if (id) writePane(id, { open: true });
  writePref('rightTab', 'docs');
  setState({ docsOpen: true, rightTab: 'docs', docFocus: { artifactId, versionId } });
  if (state.selectedDocId !== artifactId || !state.docDetail) await attempt(() => selectDoc(artifactId));
}
export function clearDocFocus() { setState({ docFocus: null }); }

let refetchTimer: ReturnType<typeof setTimeout> | undefined;
/** Debounced refetch of the open discussion (keeps budgets and runs exact). */
export function scheduleRefetch(delay = 250) {
  clearTimeout(refetchTimer);
  refetchTimer = setTimeout(async () => {
    const id = state.selectedDiscussionId;
    if (!id) return;
    try {
      const view = await api.discussion(id);
      if (state.selectedDiscussionId !== id) return;
      setState(s => ({ discussionView: { ...view, messages: mergeMessages(s.discussionView?.messages ?? [], view.messages) } }));
      maybeAutoOpen();
    } catch { /* transient */ }
  }, delay);
}

function mergeMessages(a: Message[], b: Message[]) {
  const map = new Map(a.map(m => [m.id, m]));
  for (const m of b) map.set(m.id, m);
  return [...map.values()].sort((x, y) => x.seq - y.seq);
}

// ---------------------------------------------------------------- right pane: documents & knowledge

export async function loadPane(projectId: string, groupId: string) {
  const changed = state.paneProjectId !== projectId || state.paneGroupId !== groupId;
  setState(changed ? { paneProjectId: projectId, paneGroupId: groupId, docs: [], kb: [], review: null, selectedDocId: null, docDetail: null, sources: [], repos: [] } : {});
  await Promise.all([loadDocs(), loadKb(), loadReview(), loadSources(), loadRepos()]).catch(e => toast((e as Error).message));
}

export async function loadDocs() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { documents } = await api.documents(pid, state.paneGroupId ?? undefined);
  if (state.paneProjectId !== pid) return;
  const lastDoc = readPref<string | null>(`doc.${state.paneGroupId}`, null);
  let sel = state.selectedDocId;
  if (!sel || !documents.some(d => d.id === sel)) sel = documents.find(d => d.id === lastDoc)?.id ?? documents[0]?.id ?? null;
  setState({ docs: documents });
  if (sel !== state.selectedDocId || (sel && !state.docDetail)) await selectDoc(sel);
  maybeAutoOpen();
}

export async function selectDoc(id: string | null) {
  setState({ selectedDocId: id, docDetail: id && state.docDetail?.document.id === id ? state.docDetail : null });
  if (state.paneGroupId) writePref(`doc.${state.paneGroupId}`, id);
  if (!id) return;
  const detail = await api.document(id);
  if (state.selectedDocId === id) setState({ docDetail: detail });
}

export async function loadKb() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { items } = await api.knowledge(pid);
  if (state.paneProjectId === pid) setState({ kb: items });
  maybeAutoOpen();
}

export async function loadReview() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const review = await api.review(pid);
  if (state.paneProjectId === pid) setState({ review });
  maybeAutoOpen();
}

export function setRightTab(tab: State['rightTab']) {
  writePref('rightTab', tab);
  if (state.selectedDiscussionId) writePane(state.selectedDiscussionId, { open: true });
  setState({ rightTab: tab, docsOpen: true, docFocus: null });
}

let docTimer: ReturnType<typeof setTimeout> | undefined;
let kbTimer: ReturnType<typeof setTimeout> | undefined;
let reviewTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleReview() {
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => void loadReview().catch(() => {}), 150);
}
function onArtifactUpdated(projectId: string, artifactId: string) {
  if (projectId !== state.paneProjectId) return;
  clearTimeout(docTimer);
  docTimer = setTimeout(() => {
    void loadDocs().catch(() => {});
    if (state.selectedDocId && (!artifactId || artifactId === state.selectedDocId)) void selectDoc(state.selectedDocId).catch(() => {});
  }, 150);
  scheduleReview();
}
let sourcesTimer: ReturnType<typeof setTimeout> | undefined;
function onSourcesUpdated(projectId: string) {
  if (projectId !== state.paneProjectId) return;
  clearTimeout(sourcesTimer);
  sourcesTimer = setTimeout(() => { void loadSources().catch(() => {}); void loadRepos().catch(() => {}); }, 150);
}

function onKbUpdated(projectId: string) {
  if (projectId !== state.paneProjectId) return;
  clearTimeout(kbTimer);
  kbTimer = setTimeout(() => void loadKb().catch(() => {}), 150);
  scheduleReview();
}

/** Navigate to any message: scroll if it is on screen, otherwise switch project/group/discussion first. */
export async function openMessage(messageId: string, discussionHint?: string) {
  const scroll = () => {
    const el = document.getElementById(`m-${messageId}`);
    if (!el) return false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1400);
    return true;
  };
  if (scroll()) return;
  await attempt(async () => {
    let discussionId = discussionHint;
    let groupId: string | undefined;
    let projectId: string | undefined;
    if (!discussionId || !state.groupView?.discussions.some(d => d.id === discussionId)) {
      const info = await api.message(messageId);
      discussionId = info.discussion.id;
      groupId = info.groupId;
      projectId = info.projectId;
    }
    if (groupId && groupId !== state.selectedGroupId) {
      if (projectId) {
        if (!state.groupsByProject[projectId]) await loadGroups(projectId);
        setState(s => ({ expanded: { ...s.expanded, [projectId!]: true } }));
      }
      await selectGroup(groupId, discussionId);
    } else if (discussionId !== state.selectedDiscussionId) {
      await selectDiscussion(discussionId!);
    }
    for (let i = 0; i < 25 && !scroll(); i++) await new Promise(r => setTimeout(r, 80));
  });
}

// ---------------------------------------------------------------- sources & repositories

let sourcePoll: ReturnType<typeof setTimeout> | undefined;
export async function loadSources() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { sources } = await api.sources(pid, state.paneGroupId ?? undefined);
  if (state.paneProjectId !== pid) return;
  setState({ sources });
  clearTimeout(sourcePoll);
  // Kept as a fallback: sources left 'pending' by an app restart are re-processed at server startup, which emits no
  // sources.updated event. Uploads, renames and deletes all emit one, so this only runs while something is pending.
  if (sources.some(s => s.status === 'pending')) sourcePoll = setTimeout(() => void loadSources().catch(() => {}), 1500);
}

export async function loadRepos() {
  const pid = state.paneProjectId;
  if (!pid) return;
  const { repos, github } = await api.repos(pid);
  if (state.paneProjectId !== pid) return;
  setState({ repos, ghAvailable: github.ghAvailable });
  // No polling: the server emits sources.updated when a clone or sync starts and again when it finishes.
  // Keep the discussion's repo chip current (e.g. new SHA after a sync).
  const view = state.discussionView;
  if (view?.repoId) {
    const r = repos.find(x => x.id === view.repoId) ?? null;
    if (r && (r.syncedSha !== view.repo?.syncedSha || r.status !== view.repo?.status)) setState({ discussionView: { ...view, repo: r } });
  }
}

export async function setDiscussionRepo(repoId: string | null) {
  const view = state.discussionView;
  if (!view) return;
  const res = await attempt(() => api.updateDiscussion(view.discussion.id, { repoId }));
  if (!res) return;
  setState(s => s.discussionView && s.discussionView.discussion.id === view.discussion.id
    ? { discussionView: { ...s.discussionView, repoId: res.repoId ?? null, repo: res.repo ?? null } } : {});
}

/** The server clears wrapError and enters 'wrapping' synchronously when it accepts a wrap-up; mirror that at once. */
export function markWrapAccepted(discussionId: string) {
  setState(s => s.discussionView && s.discussionView.discussion.id === discussionId
    ? { discussionView: { ...s.discussionView, discussion: { ...s.discussionView.discussion, wrapError: null,
        status: s.discussionView.discussion.status === 'ended' ? 'ended' : 'wrapping' } } } : {});
}

export function toggleDocs() {
  const open = !state.docsOpen;
  if (state.selectedDiscussionId) writePane(state.selectedDiscussionId, { open });
  setState({ docsOpen: open });
}

// ---------------------------------------------------------------- events

function applyEvent(e: AppEvent) {
  if (e.type === 'artifact.updated') { onArtifactUpdated(e.projectId, e.artifactId); return; }
  if (e.type === 'kb.updated') { onKbUpdated(e.projectId); return; }
  if (e.type === 'sources.updated') { onSourcesUpdated(e.projectId); return; }
  const view = state.discussionView;
  if (e.type === 'discussion.updated') {
    setState(s => ({
      discussionView: s.discussionView && s.discussionView.discussion.id === e.discussionId
        ? { ...s.discussionView, discussion: e.discussion } : s.discussionView,
      groupView: s.groupView && s.groupView.group.id === e.discussion.groupId
        ? { ...s.groupView, discussions: upsertDiscussion(s.groupView.discussions, e.discussion) } : s.groupView,
    }));
    return;
  }
  if (!view || view.discussion.id !== e.discussionId) return;
  switch (e.type) {
    case 'message.created':
    case 'message.updated': {
      const m = e.message;
      setState(s => {
        const live = { ...s.live };
        if (m.runId) delete live[m.runId];
        return {
          discussionView: { ...s.discussionView!, messages: mergeMessages(s.discussionView!.messages, [m]) },
          optimistic: m.clientId ? s.optimistic.filter(o => o.clientId !== m.clientId) : s.optimistic,
          live,
        };
      });
      scheduleRefetch();
      break;
    }
    case 'run.updated': {
      const r = e.run;
      setState(s => {
        const active = ['queued', 'awaiting_approval', 'running'].includes(r.status);
        const runs = s.discussionView!.runs.filter(x => x.id !== r.id);
        if (active) runs.push(r);
        runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const live = { ...s.live };
        if (r.status === 'running' && live[r.id] == null) live[r.id] = '';
        if (!active) delete live[r.id];
        return { discussionView: { ...s.discussionView!, runs }, live };
      });
      scheduleRefetch();
      break;
    }
    case 'run.delta':
      setState(s => ({ live: { ...s.live, [e.runId]: (s.live[e.runId] ?? '') + e.delta } }));
      break;
  }
}

function upsertDiscussion(list: Discussion[], d: Discussion) {
  const i = list.findIndex(x => x.id === d.id);
  if (i < 0) return [d, ...list];
  const copy = list.slice();
  copy[i] = d;
  return copy;
}

// Batch high-frequency deltas into one render per animation frame.
let pendingDeltas: AppEvent[] = [];
let frame = 0;
function enqueue(e: AppEvent) {
  if (e.type !== 'run.delta') { flush(); applyEvent(e); return; }
  pendingDeltas.push(e);
  if (!frame) frame = requestAnimationFrame(flush);
}
function flush() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  const batch = pendingDeltas;
  pendingDeltas = [];
  if (!batch.length) return;
  const add: Record<string, string> = {};
  for (const e of batch) if (e.type === 'run.delta' && e.discussionId === state.selectedDiscussionId) add[e.runId] = (add[e.runId] ?? '') + e.delta;
  setState(s => {
    const live = { ...s.live };
    for (const [k, v] of Object.entries(add)) live[k] = (live[k] ?? '') + v;
    return { live };
  });
}

let source: EventSource | null = null;
export function connectEvents() {
  source?.close();
  // EventSource resends Last-Event-ID automatically on reconnect; the server replays missed events.
  source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  setState({ connection: 'connecting' });
  source.addEventListener('hello', () => {
    const wasDown = state.connection === 'down';
    setState({ connection: 'open' });
    if (wasDown) { scheduleRefetch(0); void loadDocs().catch(() => {}); void loadKb().catch(() => {}); void loadReview().catch(() => {}); }
  });
  source.addEventListener('resync', () => { void resyncAll(); });
  // Provider sign-in/limit changes: refresh the status shown in the banner and the Providers dialog.
  source.addEventListener('provider.status', () => { void refreshProviders(); });
  for (const t of ['message.created', 'message.updated', 'run.updated', 'run.delta', 'discussion.updated', 'artifact.updated', 'kb.updated', 'sources.updated']) {
    source.addEventListener(t, ev => {
      try { enqueue(JSON.parse((ev as MessageEvent).data) as AppEvent); } catch { /* ignore malformed */ }
    });
  }
  source.onerror = () => { setState({ connection: 'down' }); };
}

async function resyncAll() {
  await attempt(async () => {
    if (state.selectedGroupId) await refreshGroup();
    if (state.selectedDiscussionId) await selectDiscussion(state.selectedDiscussionId);
    await Promise.all([loadDocs(), loadKb(), loadReview(), loadSources(), loadRepos()]);
  });
}

// ---------------------------------------------------------------- actions

export async function sendMessage(text: string, opts: { targets?: string[]; replyToId?: string | null }) {
  const id = state.selectedDiscussionId;
  if (!id) return;
  const clientId = crypto.randomUUID();
  const o: Optimistic = { clientId, discussionId: id, text, targets: opts.targets ?? [], replyToId: opts.replyToId ?? null };
  setState(s => ({ optimistic: [...s.optimistic, o] }));
  try {
    const res = await api.send(id, { text, clientId, replyToId: opts.replyToId ?? undefined, targets: opts.targets });
    setState(s => ({
      optimistic: s.optimistic.filter(x => x.clientId !== clientId),
      discussionView: s.discussionView && s.discussionView.discussion.id === id
        ? { ...s.discussionView, messages: mergeMessages(s.discussionView.messages, [res.message]) } : s.discussionView,
    }));
    scheduleRefetch(50);
  } catch (e) {
    setState(s => ({ optimistic: s.optimistic.map(x => x.clientId === clientId ? { ...x, error: (e as Error).message } : x) }));
  }
}

export async function retryOptimistic(clientId: string) {
  const o = state.optimistic.find(x => x.clientId === clientId);
  if (!o) return;
  setState(s => ({ optimistic: s.optimistic.filter(x => x.clientId !== clientId) }));
  await sendMessage(o.text, { targets: o.targets.length ? o.targets : undefined, replyToId: o.replyToId });
}

export function dismissOptimistic(clientId: string) {
  setState(s => ({ optimistic: s.optimistic.filter(x => x.clientId !== clientId) }));
}

export async function newDiscussion(topic = '') {
  const g = state.selectedGroupId;
  if (!g) return;
  const d = await attempt(() => api.createDiscussion(g, { topic }));
  if (!d) return;
  await refreshGroup();
  await selectDiscussion(d.id);
}

export function participantsById(): Map<string, NonNullable<State['groupView']>['participants'][number]> {
  return new Map((state.groupView?.participants ?? []).map(p => [p.id, p]));
}

export type { Run };
