import { createEmitter } from './emitter.ts';

export type PrTab = 'summary' | 'diffmap' | 'timeline' | 'code';

/** A place in the Code tab, or in the Summary, someone asked to see. */
export type PrTarget =
  | { readonly tab: 'code'; readonly file: string; readonly side: 'additions' | 'deletions'; readonly line: number | null }
  | { readonly tab: 'summary'; readonly section: 'comments' }
  | { readonly tab: 'summary'; readonly section: 'review'; readonly reviewId: string };

/** How one task's page was left: its tab, the tabs already shown, and what each was asked to go to. */
export interface TaskPage {
  readonly tab: PrTab;
  readonly visited: readonly PrTab[];
  /** The Diffmap's selected stop (node id); null = its first one. */
  readonly stop: string | null;
  /** Where to go next; `seq` tells two requests for the same place apart. Taken by the tab once it can go there. */
  readonly target: { readonly seq: number; readonly to: PrTarget } | null;
}

const FIRST: TaskPage = { tab: 'summary', visited: ['summary'], stop: null, target: null };
const MAX_PAGES = 100;
const MAX_FOLDS = 500;
const NO_FOLDS: ReadonlyMap<string, boolean> = new Map();

/** Every task page's state, kept outside the views, so a task comes back as it was left. Pure (no React/DOM). */
export function createTaskPages() {
  const pages = new Map<string, TaskPage>();
  /** Scroll offsets by tab. Read when a tab is shown again; nothing re-renders for them. */
  const scroll = new Map<string, Map<PrTab, number>>();
  /** What was opened (true) or closed by hand, by its id within the page. */
  const folds = new Map<string, ReadonlyMap<string, boolean>>();
  const { subscribe, emit } = createEmitter();
  let seq = 0;

  const get = (key: string): TaskPage => pages.get(key) ?? FIRST;

  function set(key: string, page: TaskPage): void {
    pages.delete(key);
    pages.set(key, page);
    if (pages.size > MAX_PAGES) {
      const oldest = pages.keys().next().value!;
      pages.delete(oldest);
      scroll.delete(oldest);
      folds.delete(oldest);
    }
    emit();
  }

  function show(page: TaskPage, tab: PrTab): TaskPage {
    return { ...page, tab, visited: page.visited.includes(tab) ? page.visited : [...page.visited, tab] };
  }

  return {
    subscribe,
    /** Stable until it changes. */
    get,
    /** Shows a tab. Someone on their way to another place has changed their mind. */
    showTab(key: string, tab: PrTab): void {
      if (get(key).tab !== tab) set(key, { ...show(get(key), tab), target: null });
    },
    /** Shows a place: its tab now, the place itself once that tab can. */
    goTo(key: string, to: PrTarget): void {
      seq += 1;
      set(key, { ...show(get(key), to.tab), target: { seq, to } });
    },
    /** The target was reached (or can never be). A newer one stays. */
    arrived(key: string, target: NonNullable<TaskPage['target']>): void {
      const page = get(key);
      if (page.target?.seq === target.seq) set(key, { ...page, target: null });
    },
    selectStop(key: string, stop: string): void {
      if (get(key).stop !== stop) set(key, { ...get(key), stop });
    },
    /** Stable until it changes. */
    folds: (key: string): ReadonlyMap<string, boolean> => folds.get(key) ?? NO_FOLDS,
    setFold(key: string, id: string, open: boolean): void {
      const next = new Map(folds.get(key));
      next.delete(id);
      next.set(id, open);
      if (next.size > MAX_FOLDS) next.delete(next.keys().next().value!);
      folds.delete(key);
      folds.set(key, next);
      if (folds.size > MAX_PAGES) folds.delete(folds.keys().next().value!);
      emit();
    },
    scrollOf: (key: string, tab: PrTab): number => scroll.get(key)?.get(tab) ?? 0,
    keepScroll(key: string, tab: PrTab, top: number): void {
      const tabs = scroll.get(key) ?? new Map<PrTab, number>();
      scroll.set(key, tabs.set(tab, top));
      if (scroll.size > MAX_PAGES) scroll.delete(scroll.keys().next().value!);
    },
  };
}
