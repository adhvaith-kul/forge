// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/rightPanelStore.ts

/** One tab in the side panel. The id is unique per record, so opening the same record twice reuses its tab. */
export type Surface =
  | { id: `scope:${string}`; kind: 'scope'; initiativeId: string }
  | { id: `spec:${string}`; kind: 'spec'; initiativeId: string }
  | { id: `doc:${string}`; kind: 'doc'; docId: string }
  | { id: `mockup:${string}`; kind: 'mockup'; mockupId: string }
  | { id: `session:${string}`; kind: 'session'; sessionId: string }
  | { id: `log:${string}`; kind: 'log'; taskId: string }
  | { id: `preview:${string}`; kind: 'preview'; taskId: string }
  | { id: `pr:${string}`; kind: 'pr'; taskId: string }
  | { id: `sidechat:${string}`; kind: 'sidechat'; sideChatId: string };

export type SurfaceKind = Surface['kind'];

/** The panel of one subject (an initiative in Studio, a task in Build, an item in Inbox, the whole Blueprint). */
export interface SubjectPanel {
  open: boolean;
  activeId: string | null;
  surfaces: Surface[];
  /** Bumped by every user action on this panel; a proactive open is refused once it moved. */
  userActionSeq: number;
}

/** Panels by subject key: `initiative:<id>` (Studio), `task:<id>` (Build), `inbox:<id>` (Inbox), `blueprint` (one per project). */
export type PanelState = Record<string, SubjectPanel>;

/** Panel states by project id, as persisted. */
export type PanelStore = Record<string, PanelState>;

export const PANEL_STORAGE_KEY = 'al.panel.v1';
const STORAGE_VERSION = 1;

export const EMPTY_PANEL: SubjectPanel = { open: false, activeId: null, surfaces: [], userActionSeq: 0 };

export const initiativeSubject = (id: string) => `initiative:${id}`;
export const taskSubject = (id: string) => `task:${id}`;
export const inboxSubject = (id: string) => `inbox:${id}`;
export const BLUEPRINT_SUBJECT = 'blueprint';

export const scopeSurface = (initiativeId: string): Surface => ({ id: `scope:${initiativeId}`, kind: 'scope', initiativeId });
export const specSurface = (initiativeId: string): Surface => ({ id: `spec:${initiativeId}`, kind: 'spec', initiativeId });
export const docSurface = (docId: string): Surface => ({ id: `doc:${docId}`, kind: 'doc', docId });
export const mockupSurface = (mockupId: string): Surface => ({ id: `mockup:${mockupId}`, kind: 'mockup', mockupId });
export const sessionSurface = (sessionId: string): Surface => ({ id: `session:${sessionId}`, kind: 'session', sessionId });
export const logSurface = (taskId: string): Surface => ({ id: `log:${taskId}`, kind: 'log', taskId });
export const previewSurface = (taskId: string): Surface => ({ id: `preview:${taskId}`, kind: 'preview', taskId });
export const prSurface = (taskId: string): Surface => ({ id: `pr:${taskId}`, kind: 'pr', taskId });
export const sideChatSurface = (sideChatId: string): Surface => ({ id: `sidechat:${sideChatId}`, kind: 'sidechat', sideChatId });

/** The surface of a Blueprint selection: `doc:<id>` or `mockup:<id>`. */
export function blueprintSurface(selection: string): Surface {
  const id = selection.slice(selection.indexOf(':') + 1);
  return selection.startsWith('mockup:') ? mockupSurface(id) : docSurface(id);
}

/** Studio's plan surface for an initiative phase: Scope while scoping, Spec from Architecture on. */
export function planSurface(initiativeId: string, phase: string): Surface {
  return phase === 'scope' ? scopeSurface(initiativeId) : specSurface(initiativeId);
}

function panelOf(state: PanelState, key: string): SubjectPanel {
  return state[key] ?? EMPTY_PANEL;
}

function withPanel(state: PanelState, key: string, panel: SubjectPanel): PanelState {
  return { ...state, [key]: panel };
}

/** The subject's saved panel, or `fallback` stored as its first state when it has none. */
export function ensureSubject(state: PanelState, key: string, fallback: SubjectPanel): PanelState {
  return key in state ? state : withPanel(state, key, fallback);
}

function upsert(panel: SubjectPanel, surface: Surface): SubjectPanel {
  if (panel.surfaces.some((s) => s.id === surface.id)) return { ...panel, open: true, activeId: surface.id };
  const at = panel.surfaces.findIndex((s) => s.id === panel.activeId);
  const surfaces = at === -1 ? [...panel.surfaces, surface] : [...panel.surfaces.slice(0, at + 1), surface, ...panel.surfaces.slice(at + 1)];
  return { ...panel, open: true, activeId: surface.id, surfaces };
}

/** Opens a surface: activates its existing tab, or adds one right after the active tab. Opens the panel. */
export function openSurface(state: PanelState, key: string, surface: Surface): PanelState {
  const panel = panelOf(state, key);
  return withPanel(state, key, { ...upsert(panel, surface), userActionSeq: panel.userActionSeq + 1 });
}

/** `openSurface` for a change the user did not ask for: refused (state unchanged) once the user acted since `expectedSeq`. */
export function openProactive(state: PanelState, key: string, surface: Surface, expectedSeq: number): PanelState {
  const panel = panelOf(state, key);
  if (panel.userActionSeq !== expectedSeq) return state;
  return withPanel(state, key, upsert(panel, surface));
}

/** Closes one tab; the right neighbour becomes active, else the left one, else none. */
export function closeSurface(state: PanelState, key: string, id: string): PanelState {
  const panel = panelOf(state, key);
  const at = panel.surfaces.findIndex((s) => s.id === id);
  if (at === -1) return state;
  const surfaces = panel.surfaces.filter((s) => s.id !== id);
  const activeId = panel.activeId === id ? (surfaces[at]?.id ?? surfaces[at - 1]?.id ?? null) : panel.activeId;
  return withPanel(state, key, { ...panel, surfaces, activeId, userActionSeq: panel.userActionSeq + 1 });
}

/** Puts `next` in the place of tab `id` and activates it. When `next` already has a tab, that one is activated and `id` closes. */
export function replaceSurface(state: PanelState, key: string, id: string, next: Surface): PanelState {
  const panel = panelOf(state, key);
  if (!panel.surfaces.some((s) => s.id === id)) return state;
  const present = panel.surfaces.some((s) => s.id === next.id);
  const surfaces = present && next.id !== id ? panel.surfaces.filter((s) => s.id !== id) : panel.surfaces.map((s) => (s.id === id ? next : s));
  return withPanel(state, key, { ...panel, surfaces, activeId: next.id, userActionSeq: panel.userActionSeq + 1 });
}

/** Closes every tab except `id`, which becomes active. */
export function closeOthers(state: PanelState, key: string, id: string): PanelState {
  const panel = panelOf(state, key);
  const keep = panel.surfaces.find((s) => s.id === id);
  if (!keep) return state;
  return withPanel(state, key, { ...panel, surfaces: [keep], activeId: id, userActionSeq: panel.userActionSeq + 1 });
}

/** Activates a tab; `null` shows the launcher while the tabs stay. */
export function activate(state: PanelState, key: string, id: string | null): PanelState {
  const panel = panelOf(state, key);
  if (id !== null && !panel.surfaces.some((s) => s.id === id)) return state;
  return withPanel(state, key, { ...panel, activeId: id, userActionSeq: panel.userActionSeq + 1 });
}

export function setOpen(state: PanelState, key: string, open: boolean): PanelState {
  const panel = panelOf(state, key);
  return withPanel(state, key, { ...panel, open, userActionSeq: panel.userActionSeq + 1 });
}

/**
 * Drops surfaces whose record no longer exists. An active surface that is dropped hands over like `closeSurface`
 * (right neighbour, else left, else none). Returns `state` itself when nothing was dropped.
 */
export function pruneMissing(state: PanelState, exists: (s: Surface) => boolean): PanelState {
  let next: PanelState | null = null;
  for (const [key, panel] of Object.entries(state)) {
    if (panel.surfaces.every(exists)) continue;
    let activeId = panel.activeId;
    const at = panel.surfaces.findIndex((s) => s.id === activeId);
    if (at !== -1 && !exists(panel.surfaces[at]!)) {
      const right = panel.surfaces.slice(at + 1).find(exists);
      const left = panel.surfaces.slice(0, at).reverse().find(exists);
      activeId = right?.id ?? left?.id ?? null;
    }
    next ??= { ...state };
    next[key] = { ...panel, surfaces: panel.surfaces.filter(exists), activeId };
  }
  return next ?? state;
}

/** The records a surface can point at, by kind. */
export interface SurfaceRecords {
  initiativeIds: ReadonlySet<string>;
  docIds: ReadonlySet<string>;
  mockupIds: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
  taskIds: ReadonlySet<string>;
  sideChatIds: ReadonlySet<string>;
}

/** Whether the record behind a surface is in the loaded data. */
export function surfaceExists(surface: Surface, records: SurfaceRecords): boolean {
  switch (surface.kind) {
    case 'scope':
    case 'spec':
      return records.initiativeIds.has(surface.initiativeId);
    case 'doc':
      return records.docIds.has(surface.docId);
    case 'mockup':
      return records.mockupIds.has(surface.mockupId);
    case 'session':
      return records.sessionIds.has(surface.sessionId);
    case 'log':
    case 'preview':
    case 'pr':
      return records.taskIds.has(surface.taskId);
    case 'sidechat':
      return records.sideChatIds.has(surface.sideChatId);
  }
}

// ---- Persistence ---------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseSurface(v: unknown): Surface | null {
  if (!isRecord(v) || typeof v.kind !== 'string') return null;
  const build = (field: string, make: (id: string) => Surface): Surface | null => {
    const id = v[field];
    return typeof id === 'string' && id !== '' ? make(id) : null;
  };
  let surface: Surface | null = null;
  switch (v.kind) {
    case 'scope':
      surface = build('initiativeId', scopeSurface);
      break;
    case 'spec':
      surface = build('initiativeId', specSurface);
      break;
    case 'doc':
      surface = build('docId', docSurface);
      break;
    case 'mockup':
      surface = build('mockupId', mockupSurface);
      break;
    case 'session':
      surface = build('sessionId', sessionSurface);
      break;
    case 'log':
      surface = build('taskId', logSurface);
      break;
    case 'preview':
      surface = build('taskId', previewSurface);
      break;
    case 'pr':
      surface = build('taskId', prSurface);
      break;
    case 'sidechat':
      surface = build('sideChatId', sideChatSurface);
      break;
  }
  // The id is derived from the record; a stored id that disagrees is an unknown shape.
  return surface && surface.id === v.id ? surface : null;
}

function parsePanel(v: unknown): SubjectPanel | null {
  if (!isRecord(v) || typeof v.open !== 'boolean' || !Array.isArray(v.surfaces)) return null;
  if (typeof v.userActionSeq !== 'number' || !Number.isInteger(v.userActionSeq) || v.userActionSeq < 0) return null;
  if (v.activeId !== null && typeof v.activeId !== 'string') return null;
  const surfaces: Surface[] = [];
  for (const raw of v.surfaces) {
    const s = parseSurface(raw);
    if (!s || surfaces.some((x) => x.id === s.id)) return null;
    surfaces.push(s);
  }
  const activeId = v.activeId !== null && surfaces.some((s) => s.id === v.activeId) ? (v.activeId as string) : null;
  if (v.activeId !== null && activeId === null) return null;
  return { open: v.open, activeId, surfaces, userActionSeq: v.userActionSeq };
}

/** Reads the persisted store. A missing, older, newer or malformed value yields an empty store; a malformed subject is dropped. */
export function parsePanelStore(raw: string | null): PanelStore {
  if (raw === null) return {};
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(data) || data.version !== STORAGE_VERSION || !isRecord(data.projects)) return {};
  const store: PanelStore = {};
  for (const [projectId, subjects] of Object.entries(data.projects)) {
    if (!isRecord(subjects)) continue;
    const state: PanelState = {};
    for (const [key, panel] of Object.entries(subjects)) {
      const parsed = parsePanel(panel);
      if (parsed) state[key] = parsed;
    }
    store[projectId] = state;
  }
  return store;
}

export function serializePanelStore(store: PanelStore): string {
  return JSON.stringify({ version: STORAGE_VERSION, projects: store });
}
