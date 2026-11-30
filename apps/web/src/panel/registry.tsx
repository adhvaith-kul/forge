// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/RightPanelSurfaceContent.tsx
import { lazy, type ReactNode } from 'react';
import { ClipboardList, FileText, Frame, Grid3x3, Target, type LucideIcon } from 'lucide-react';
import type { ContextSnapshot, InboxItem } from '#shared';
import { formatSessionRole } from '../components/BrandIcons.tsx';
import { sessionTitle } from '../components/views/ContextView.tsx';
import { docSurface, planSurface, scopeSurface, sessionSurface, specSurface, type Surface, type SurfaceKind } from './panelState.ts';
import type { Availability, PanelContext, PanelData, PanelSpace, PanelSubject } from './types.ts';

const PlanSurface = lazy(() => import('./surfaces/PlanSurface.tsx'));
const DocSurface = lazy(() => import('./surfaces/DocSurface.tsx'));
const MockupSurface = lazy(() => import('./surfaces/MockupSurface.tsx'));
const SessionSurface = lazy(() => import('./surfaces/SessionSurface.tsx'));

type SurfaceOf<K extends SurfaceKind> = Extract<Surface, { kind: K }>;

/** One panel kind. Adding a viewer is one entry here; the panel components never switch on kind. */
export interface PanelKind<K extends SurfaceKind = SurfaceKind> {
  kind: K;
  label: string;
  icon: LucideIcon;
  /** Letter that opens this kind from the launcher. */
  shortcutKey: string;
  title(surface: SurfaceOf<K>, data: PanelData): string;
  availability(space: PanelSpace, subject: PanelSubject, data: PanelData): Availability;
  /** The surface the launcher opens, or null when there is not exactly one (see `choices`). */
  create(subject: PanelSubject, data: PanelData): Surface | null;
  /** When there are several surfaces to choose from, the launcher lists these in a menu. */
  choices?(subject: PanelSubject, data: PanelData): Surface[];
  /** Tells one choice from another in that menu (titles may be equal). */
  choiceDetail?(surface: SurfaceOf<K>, data: PanelData): string;
  render(surface: SurfaceOf<K>, ctx: PanelContext): ReactNode;
}

/** Worker sessions of a task: `agentRole` is `worker:<taskId>`. */
export function taskSessions(taskId: string, sessions: ContextSnapshot[]): ContextSnapshot[] {
  return sessions.filter((s) => formatSessionRole(s.agentRole).taskId === taskId);
}

/**
 * The initiative an Inbox item belongs to, from explicit links only: an initiative item is that initiative;
 * a task / PR item, a Blueprint item and a worker session item carry it on their task or doc.
 */
function inboxInitiativeId(item: InboxItem, data: PanelData): string | null {
  let id: string | null = null;
  switch (item.entityType) {
    case 'initiative':
      id = item.entityId;
      break;
    case 'task':
    case 'pr':
      id = data.tasks.find((t) => t.id === item.entityId)?.initiativeId ?? null;
      break;
    case 'blueprint':
      id = data.docs.find((d) => d.id === item.entityId)?.initiativeId ?? null;
      break;
    case 'session': {
      const session = data.sessions.find((s) => s.sessionId === item.entityId);
      const taskId = session ? formatSessionRole(session.agentRole).taskId : null;
      id = taskId ? (data.tasks.find((t) => t.id === taskId)?.initiativeId ?? null) : null;
      break;
    }
  }
  return id !== null && data.initiatives.some((i) => i.id === id) ? id : null;
}

/**
 * The surface an Inbox item's own entity opens: a Blueprint doc, an agent session, or an initiative's plan
 * (Scope while it is scoping, else Spec). Null for tasks / PRs and for records that are not loaded.
 */
export function inboxEntitySurface(item: InboxItem, data: PanelData): Surface | null {
  switch (item.entityType) {
    case 'blueprint':
      return data.docs.some((d) => d.id === item.entityId) ? docSurface(item.entityId) : null;
    case 'session':
      return data.sessions.some((s) => s.sessionId === item.entityId) ? sessionSurface(item.entityId) : null;
    case 'initiative': {
      const ini = data.initiatives.find((i) => i.id === item.entityId);
      return ini ? planSurface(ini.id, ini.phase) : null;
    }
    case 'task':
    case 'pr':
      return null;
  }
}

/** The initiative whose plan a subject shows. */
function subjectInitiativeId(subject: PanelSubject, data: PanelData): string | null {
  switch (subject.space) {
    case 'studio':
      return subject.entityId;
    case 'build': {
      const id = data.tasks.find((t) => t.id === subject.entityId)?.initiativeId ?? null;
      return id !== null && data.initiatives.some((i) => i.id === id) ? id : null;
    }
    case 'inbox': {
      const item = data.inbox.find((i) => i.id === subject.entityId);
      return item ? inboxInitiativeId(item, data) : null;
    }
  }
}

const scope: PanelKind<'scope'> = {
  kind: 'scope',
  label: 'Scope',
  icon: Target,
  shortcutKey: 'S',
  title: () => 'Scope',
  availability: (space) => (space === 'studio' ? 'available' : 'hidden'),
  create: (subject) => (subject.space === 'studio' ? scopeSurface(subject.entityId) : null),
  render: (surface, ctx) => <PlanSurface view="scope" initiativeId={surface.initiativeId} ctx={ctx} />,
};

const spec: PanelKind<'spec'> = {
  kind: 'spec',
  label: 'Spec',
  icon: ClipboardList,
  shortcutKey: 'P',
  title: () => 'Spec',
  // A task or item without an initiative can never have a Spec, so the kind is hidden rather than disabled.
  availability: (space, subject, data) =>
    space === 'studio' || subjectInitiativeId(subject, data) !== null ? 'available' : 'hidden',
  create: (subject, data) => {
    const id = subjectInitiativeId(subject, data);
    return id === null ? null : specSurface(id);
  },
  render: (surface, ctx) => <PlanSurface view="spec" initiativeId={surface.initiativeId} ctx={ctx} />,
};

const doc: PanelKind<'doc'> = {
  kind: 'doc',
  label: 'Document',
  icon: FileText,
  shortcutKey: 'D',
  title: (surface, data) => data.docs.find((d) => d.id === surface.docId)?.title ?? 'Document',
  availability: () => 'hidden',
  create: () => null,
  render: (surface, ctx) => <DocSurface docId={surface.docId} ctx={ctx} />,
};

const mockup: PanelKind<'mockup'> = {
  kind: 'mockup',
  label: 'Mockup',
  icon: Frame,
  shortcutKey: 'M',
  title: (surface, data) => data.mockups.find((m) => m.id === surface.mockupId)?.title ?? 'Mockup',
  availability: () => 'hidden',
  create: () => null,
  render: (surface, ctx) => <MockupSurface mockupId={surface.mockupId} ctx={ctx} />,
};

const session: PanelKind<'session'> = {
  kind: 'session',
  label: 'Context',
  icon: Grid3x3,
  shortcutKey: 'C',
  title: (surface, data) => {
    const s = data.sessions.find((x) => x.sessionId === surface.sessionId);
    return s ? sessionTitle(s, data.tasks).label : 'Session';
  },
  availability: (space, subject, data) => {
    if (space !== 'build') return 'hidden';
    if (taskSessions(subject.entityId, data.sessions).length > 0) return 'available';
    // A merged task will not run again; any other task gets its session when it runs.
    const status = data.tasks.find((t) => t.id === subject.entityId)?.status;
    return status === undefined || status === 'merged' ? 'hidden' : { disabledReason: 'No agent session for this task yet' };
  },
  create: (subject, data) => {
    if (subject.space !== 'build') return null;
    const found = taskSessions(subject.entityId, data.sessions);
    return found.length === 1 ? sessionSurface(found[0]!.sessionId) : null;
  },
  choices: (subject, data) => (subject.space === 'build' ? taskSessions(subject.entityId, data.sessions).map((s) => sessionSurface(s.sessionId)) : []),
  choiceDetail: (surface, data) => {
    const s = data.sessions.find((x) => x.sessionId === surface.sessionId);
    return s ? `${s.model} · ${s.sessionId}` : surface.sessionId;
  },
  render: (surface, ctx) => <SessionSurface sessionId={surface.sessionId} ctx={ctx} />,
};

/**
 * Every kind, in launcher order. Widened to `PanelKind` for the generic panel code: an entry is only ever
 * handed surfaces of its own kind (see `kindOf`).
 */
export const PANEL_KINDS = [scope, spec, session, doc, mockup] as unknown as PanelKind[];

const BY_KIND = Object.fromEntries(PANEL_KINDS.map((k) => [k.kind, k])) as Record<SurfaceKind, PanelKind>;

/** The registry entry of a surface's kind. */
export function kindOf(surface: Surface): PanelKind {
  return BY_KIND[surface.kind];
}

export function surfaceTitle(surface: Surface, data: PanelData): string {
  return kindOf(surface).title(surface, data);
}

export function choiceDetail(surface: Surface, data: PanelData): string | undefined {
  return kindOf(surface).choiceDetail?.(surface, data);
}

export function renderSurface(surface: Surface, ctx: PanelContext): ReactNode {
  return kindOf(surface).render(surface, ctx);
}
