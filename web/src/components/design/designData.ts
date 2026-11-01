// Data for the Design stage: the room's design document (the server's explicit rule: the room's document of kind
// 'design'), its screens, the roadmap items Design works on, the owner's notes, and per-version page info and frame links
// (both cached: a screen version never changes; a frame link is re-requested before it expires).
import { useCallback, useEffect, useState } from 'react';
import { api, call } from '../../api.ts';
import { readPref, toast, useStore, writePref } from '../../store.ts';
import type { MockupsView } from '../../types.ts';
import { frameLinkFresh, seenBaseline, type ApprovalPreview, type SeenMap } from '../../designStage.ts';

export interface DesignItem { id: string; title: string; status: string; designDocuments: string[] }
export interface DesignItems { needsDesign: DesignItem[]; designed: DesignItem[] }
export type NoteDevice = 'mobile' | 'tablet' | 'desktop';
export interface MockupNote {
  id: string; documentId: string; screen: string; version: number; device: NoteDevice; text: string;
  status: 'draft' | 'sent'; messageId: string | null; createdAt: string; sentAt: string | null;
}
export interface VersionInfo { id: string; screen: string; title: string; version: number; summary: string; createdAt: string; authorKind: 'agent' | 'owner'; participantId: string | null }

export const designApi = {
  items: (projectId: string) => call<DesignItems>('GET', `/projects/${projectId}/design-items`),
  preview: (documentId: string) => call<ApprovalPreview>('GET', `/documents/${documentId}/design-approval`),
  approve: (documentId: string, b: { versionId: string; screens: { screen: string; version: number }[]; markDesigned: string[] }) =>
    call<{ set: { number: number }; designed: string[]; refused: { id: string; title: string; reason: string }[] }>('POST', `/documents/${documentId}/design-approval`, b),
  notes: (documentId: string) => call<{ notes: MockupNote[] }>('GET', `/documents/${documentId}/notes`),
  addNote: (documentId: string, b: { screen: string; version: number; device: NoteDevice; text: string }) => call<MockupNote>('POST', `/documents/${documentId}/notes`, b),
  editNote: (id: string, text: string) => call<MockupNote>('PATCH', `/notes/${id}`, { text }),
  deleteNote: (id: string) => call('DELETE', `/notes/${id}`),
  sendNotes: (documentId: string, noteIds: string[]) => call<{ messageId: string }>('POST', `/documents/${documentId}/notes/send`, { noteIds }),
};

/** The open room's design document (the server names the room's document; only a design document counts here). */
export function useDesignDocument() {
  return useStore(s => (s.discussionView?.document?.kind === 'design' ? s.discussionView.document : null));
}

/** Screens, items and notes of one design document, refetched on every document/mockup/roadmap event. */
export function useDesignData(documentId: string | null) {
  const tick = useStore(s => s.designTick);
  const stages = useStore(s => s.stageSummary);
  const projectId = useStore(s => s.activeProjectId);
  const [view, setView] = useState<MockupsView | null>(null);
  const [items, setItems] = useState<DesignItems | null>(null);
  const [notes, setNotes] = useState<MockupNote[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!documentId) return;
    try {
      const [v, n] = await Promise.all([api.mockups(documentId), designApi.notes(documentId)]);
      setView(v); setNotes(n.notes); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [documentId]);
  useEffect(() => { setView(null); setNotes([]); }, [documentId]);
  useEffect(() => { void load(); }, [load, tick]);
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    designApi.items(projectId).then(r => { if (live) setItems(r); }).catch(() => {});
    return () => { live = false; };
  }, [projectId, tick, stages]);
  return { view, items, notes, error, reload: load };
}

// ------------------------------------------------------------------------------------------------ version info

const versions = new Map<string, Promise<VersionInfo>>();
/** One screen version's page info (immutable, so cached for the session). */
export function versionInfo(documentId: string, screen: string, version: number): Promise<VersionInfo> {
  const key = `${documentId}\u0000${screen}\u0000${version}`;
  let p = versions.get(key);
  if (!p) {
    p = api.mockup(documentId, screen, version).then(({ html: _html, ...rest }) => rest as VersionInfo);
    p.catch(() => versions.delete(key));
    versions.set(key, p);
  }
  return p;
}
export function useVersionInfo(documentId: string | null, screen: string | null, version: number | null) {
  const [info, setInfo] = useState<VersionInfo | null>(null);
  useEffect(() => {
    if (!documentId || !screen || version === null) { setInfo(null); return; }
    let live = true;
    versionInfo(documentId, screen, version).then(i => { if (live) setInfo(i); }, e => toast((e as Error).message));
    return () => { live = false; };
  }, [documentId, screen, version]);
  return info;
}

// ------------------------------------------------------------------------------------------------ frame links

const links = new Map<string, { url: string; at: number }>();
const inflight = new Map<string, Promise<string>>();
/** A link for one mockup version's preview frame; reused while fresh, re-requested before the server's link expires. */
export function frameUrl(mockupId: string): Promise<string> {
  const have = links.get(mockupId);
  if (have && frameLinkFresh(have.at, Date.now())) return Promise.resolve(have.url);
  let p = inflight.get(mockupId);
  if (!p) {
    p = api.mockupFrame(mockupId).then(({ url }) => { links.set(mockupId, { url, at: Date.now() }); return url; })
      .finally(() => inflight.delete(mockupId));
    inflight.set(mockupId, p);
  }
  return p;
}

// ------------------------------------------------------------------------------------------------ seen versions

/** The versions the owner last opened, per design document (this browser); baseline on the first visit. */
export function useSeen(documentId: string | null, view: MockupsView | null) {
  const key = documentId ? `design.seen.${documentId}` : null;
  const [seen, setSeen] = useState<SeenMap | null>(null);
  useEffect(() => {
    if (!key || !view) { setSeen(null); return; }
    const stored = readPref<SeenMap | null>(key, null);
    if (stored) { setSeen(stored); return; }
    const base = seenBaseline(view.screens);
    writePref(key, base);
    setSeen(base);
  }, [key, view]);
  const markSeen = useCallback((screen: string, version: number) => {
    if (!key) return;
    setSeen(cur => {
      if (!cur || (cur[screen] ?? 0) >= version) return cur;
      const next = { ...cur, [screen]: version };
      writePref(key, next);
      return next;
    });
  }, [key]);
  return { seen, markSeen };
}
