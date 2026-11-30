import { useCallback, useEffect, useState } from 'react';
import type { Project } from '#shared';
import type { ProjectData } from '../shell/useProjectData.ts';
import type { NavSpace } from '../shell/spaces.ts';
import {
  BLUEPRINT_SUBJECT,
  EMPTY_PANEL,
  PANEL_STORAGE_KEY,
  activate,
  closeOthers,
  blueprintSurface,
  closeSurface,
  ensureSubject,
  inboxSubject,
  initiativeSubject,
  openProactive,
  openSurface,
  parsePanelStore,
  planSurface,
  pruneMissing,
  replaceSurface,
  serializePanelStore,
  setOpen,
  surfaceExists,
  taskSubject,
  type PanelState,
  type PanelStore,
  type SubjectPanel,
} from './panelState.ts';
import type { PanelHandle, PanelHost, PanelSubject, UpdateSideChats } from './types.ts';
import { isWide, useWide } from './useWide.ts';

function loadPanelStore(): PanelStore {
  try {
    return parsePanelStore(localStorage.getItem(PANEL_STORAGE_KEY));
  } catch {
    return {};
  }
}

/** The current view's panel subject, and the panel it has before any saved state. */
function subjectFor(
  projectId: string,
  space: NavSpace,
  id: string | null,
  data: ProjectData,
  wide: boolean,
): { subject: PanelSubject; fallback: SubjectPanel } | null {
  // One panel for the whole Blueprint: it stays as it is while the main column goes from document to document.
  if (space === 'blueprint') return { subject: { space, key: BLUEPRINT_SUBJECT, entityId: projectId }, fallback: EMPTY_PANEL };
  if (id === null) return null;
  switch (space) {
    case 'studio': {
      const ini = data.initiatives.find((i) => i.id === id);
      if (!ini) return null;
      // Studio: open at xl and up, one tab: Scope while scoping, else Spec.
      const surface = planSurface(ini.id, ini.phase);
      return {
        subject: { space, key: initiativeSubject(ini.id), entityId: ini.id },
        fallback: { open: wide, activeId: surface.id, surfaces: [surface], userActionSeq: 0 },
      };
    }
    case 'build':
      return { subject: { space, key: taskSubject(id), entityId: id }, fallback: EMPTY_PANEL };
    case 'inbox':
      return { subject: { space, key: inboxSubject(id), entityId: id }, fallback: EMPTY_PANEL };
    default:
      return null;
  }
}

/** Saved side panels, and the host of the current view's one (null when the view has no subject). */
export function usePanels({
  project,
  scoped,
  data,
  space,
  selectedId,
  goToBlueprint,
  updateSideChats,
}: {
  project: Project | null;
  /** The project's data has loaded. */
  scoped: boolean;
  data: ProjectData;
  space: NavSpace;
  /** The current space's resolved selection. */
  selectedId: string | null;
  goToBlueprint: (selection: string) => void;
  updateSideChats: UpdateSideChats;
}): PanelHost | null {
  const [store, setStore] = useState<PanelStore>(loadPanelStore);
  /** Project and subject of the maximized panel. Not saved. */
  const [maximizedFor, setMaximizedFor] = useState<string | null>(null);
  const wide = useWide();
  const projectId = project?.id ?? null;

  useEffect(() => {
    try {
      localStorage.setItem(PANEL_STORAGE_KEY, serializePanelStore(store));
    } catch {
      // storage unavailable: panels simply aren't remembered
    }
  }, [store]);

  const update = useCallback((id: string, fn: (s: PanelState) => PanelState) => {
    setStore((all) => {
      const cur = all[id] ?? {};
      const next = fn(cur);
      return next === cur ? all : { ...all, [id]: next };
    });
  }, []);

  // On load and on every data refresh: drop tabs whose record is gone.
  const { initiatives, docs, mockups, sessions, tasks, sideChats } = data;
  useEffect(() => {
    if (projectId === null || !scoped) return;
    const records = {
      initiativeIds: new Set(initiatives.map((i) => i.id)),
      docIds: new Set(docs.map((d) => d.id)),
      mockupIds: new Set(mockups.map((m) => m.id)),
      sessionIds: new Set(sessions.map((s) => s.sessionId)),
      taskIds: new Set(tasks.map((t) => t.id)),
      sideChatIds: new Set(sideChats.map((c) => c.id)),
    };
    update(projectId, (s) => pruneMissing(s, (surface) => surfaceExists(surface, records)));
  }, [projectId, scoped, initiatives, docs, mockups, sessions, tasks, sideChats, update]);

  const current = scoped && projectId !== null ? subjectFor(projectId, space, selectedId, data, wide) : null;
  const saved = (projectId !== null && store[projectId]) || {};
  const studioDefaultMissing = current?.subject.space === 'studio' && !(current.subject.key in saved);

  // Studio's default panel is saved the first time its subject is shown, so later phase changes add to it.
  useEffect(() => {
    if (!studioDefaultMissing || projectId === null || !current) return;
    const { subject, fallback } = current;
    update(projectId, (s) => ensureSubject(s, subject.key, fallback));
  }, [studioDefaultMissing, current?.subject.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // Maximizing lasts until the subject changes or its panel closes.
  const shownKey = projectId !== null && current ? `${projectId}/${current.subject.key}` : null;
  const shownOpen = current !== null && (saved[current.subject.key] ?? current.fallback).open;
  useEffect(() => {
    setMaximizedFor((cur) => (cur === shownKey && shownOpen ? cur : null));
  }, [shownKey, shownOpen]);

  if (project === null || projectId === null || !current) return null;
  const { subject, fallback } = current;
  const { key } = subject;
  const apply = (fn: (s: PanelState) => PanelState) => update(projectId, (s) => fn(ensureSubject(s, key, fallback)));
  const handle: PanelHandle = {
    subject,
    panel: saved[key] ?? fallback,
    open: (surface) => apply((s) => openSurface(s, key, surface)),
    openProactive: (surface, expectedSeq) => apply((s) => openProactive(s, key, surface, expectedSeq)),
    close: (id) => apply((s) => closeSurface(s, key, id)),
    closeOthers: (id) => apply((s) => closeOthers(s, key, id)),
    activate: (id) => apply((s) => activate(s, key, id)),
    setOpen: (open) => apply((s) => setOpen(s, key, open)),
  };
  return {
    handle,
    data: { ...data, project },
    mainSelection: space === 'blueprint' ? selectedId : null,
    updateSideChats,
    maximized: maximizedFor !== null && maximizedFor === shownKey && shownOpen && wide,
    setMaximized: (maximized) => setMaximizedFor(maximized ? shownKey : null),
    openInBlueprint: (selection) => {
      if (space === 'blueprint') {
        if (selectedId !== null) apply((s) => replaceSurface(s, key, blueprintSurface(selection).id, blueprintSurface(selectedId)));
        setMaximizedFor(null);
      }
      // Below xl the panel is a sheet over the view being left; close it so it does not reopen on return.
      if (!isWide()) handle.setOpen(false);
      goToBlueprint(selection);
    },
  };
}
