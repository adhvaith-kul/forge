// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/StyledDiffCodeView.tsx
import type { FileDiffMetadata, VirtualFileMetrics } from '@pierre/diffs';
import { processFile } from '@pierre/diffs';

/** What every diff is highlighted with; both themes are always there, so a mode switch needs no new highlighting. */
export const DIFF_THEMES = { dark: 'pierre-dark', light: 'pierre-light' } as const;

export const HEADER_HEIGHT = 36;
const SEPARATOR_HEIGHT = 24;

/** Sizes the CSS below fixes; the virtualized viewer places its rows by them. */
export const DIFF_METRICS: Partial<VirtualFileMetrics> = {
  diffHeaderHeight: HEADER_HEIGHT,
  hunkSeparatorHeight: SEPARATOR_HEIGHT,
  lineHeight: 20,
  spacing: 0,
  paddingTop: 0,
  paddingBottom: 8,
};

/** The viewer in Assembly Line's colours and fonts. Custom properties reach into its shadow root. */
const DIFF_CSS = `
:host {
  --diffs-font-family: 'Geist Mono Variable', ui-monospace, SFMono-Regular, Menlo, monospace;
  --diffs-header-font-family: 'Geist Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --diffs-font-size: 12px;
  --diffs-line-height: 20px;
  --diffs-bg: var(--canvas);
  --diffs-fg: var(--ink);
  --diffs-fg-number: var(--ink-3);
  --diffs-addition-base: var(--approved);
  --diffs-deletion-base: var(--danger);
  --diffs-modified-base: var(--info);
  --diffs-bg-context: var(--canvas);
  --diffs-bg-context-gutter: var(--canvas);
  --diffs-bg-separator: var(--surface);
  --diffs-bg-addition-emphasis: var(--diff-add-gutter);
  --diffs-bg-deletion-emphasis: var(--diff-del-gutter);
}
[data-line-type='change-addition']:is([data-line], [data-no-newline]) { --diffs-computed-diff-line-bg: var(--diff-add-bg); }
[data-line-type='change-deletion']:is([data-line], [data-no-newline]) { --diffs-computed-diff-line-bg: var(--diff-del-bg); }
[data-line-type='change-addition']:is([data-column-number], [data-gutter-buffer]) { --diffs-computed-diff-line-bg: var(--diff-add-gutter); color: var(--ink-3); }
[data-line-type='change-deletion']:is([data-column-number], [data-gutter-buffer]) { --diffs-computed-diff-line-bg: var(--diff-del-gutter); color: var(--ink-3); }
/* The tints are translucent in dark mode: they sit on the canvas, not on each other. */
:is([data-line], [data-column-number], [data-gutter-buffer], [data-no-newline]) {
  background-color: var(--canvas);
  background-image: linear-gradient(var(--diffs-line-bg), var(--diffs-line-bg));
}
:is([data-line], [data-line-annotation], [data-column-number], [data-gutter-buffer])[data-selected-line] { --diffs-line-bg: var(--info-bg); }
[data-column-number]:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; z-index: 5; }
[data-separator='line-info-basic'] { height: ${SEPARATOR_HEIGHT}px !important; }
[data-separator-content] { color: var(--ink-3) !important; font-size: 11px; }
[data-utility-button] { background-color: var(--ink); color: var(--canvas); }
[data-utility-button]:focus-visible { outline: 2px solid var(--focus); }
[data-line-annotation] { --diffs-computed-decoration-bg: var(--canvas); }
/* Both code columns of a wrapped split diff stay the same width, whatever lines are mounted. */
[data-diff-type='split'][data-overflow='wrap'] { --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr); }
/* The change bars are colour alone; this names each changed line for screen readers. */
[data-indicators='bars'] [data-line][data-line-type='change-deletion']::before { content: '' / 'Removed'; }
[data-indicators='bars'] [data-line][data-line-type='change-addition']::before { content: '' / 'Added'; }
`;

export function baseDiffOptions(mode: 'dark' | 'light', style: 'unified' | 'split', wrap: boolean) {
  return {
    theme: DIFF_THEMES,
    themeType: mode,
    diffStyle: style,
    overflow: wrap ? 'wrap' : 'scroll',
    hunkSeparators: 'line-info-basic',
    unsafeCSS: DIFF_CSS,
  } as const;
}

/** One file's patch as the viewer reads it: the patch's own lines, in its own order. `cacheKey` names its content. */
export function readPatch(path: string, patch: string, cacheKey: string): FileDiffMetadata | null {
  const file = processFile(patch, { isGitDiff: true, disableLineMatching: true, cacheKey });
  if (!file) return null;
  // The server's own reading of the path; the patch may spell it quoted.
  file.name = path;
  return file;
}
