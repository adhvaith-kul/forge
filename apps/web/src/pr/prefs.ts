import { useSyncExternalStore } from 'react';
import { createPref, type Pref } from '../shell/prefs.ts';

const storage = () => localStorage;

/** What the owner last chose on a task's page, the same for every task. */
export const timelineOrder = createPref('al.pr.timeline', ['oldest', 'newest'], 'newest', storage);
export const diffStyle = createPref('al.diff.style', ['unified', 'split'], 'unified', storage);
export const diffWrap = createPref('al.diff.wrap', ['off', 'on'], 'off', storage);
export const fileTree = createPref('al.diff.tree', ['open', 'closed'], 'open', storage);
/** The editor last opened (an id of `GET /api/editors`), or ''. */
export const lastEditor = createPref<string>('al.editor', null, '', storage);

export function usePref<V extends string>(pref: Pref<V>): V {
  return useSyncExternalStore(pref.subscribe, pref.get);
}
