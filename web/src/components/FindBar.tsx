// Find in the page (⌘F): VS Code's and Chrome's find bar — a field, "n of m", ↑ ↓ and ✕ — at the top-right of the pane it
// searches (find.ts FIND_PANES: the pane holding the focus, else an open document, else the chat's transcript, else the
// page). An app-level overlay: it reads the pane's text and marks matches with the CSS Custom Highlight API, so it never
// changes the document's or the transcript's DOM. Enter / ⌘G next, ⇧Enter / ⇧⌘G previous, Esc closes (focus returns).
import { useCallback, useEffect, useRef, useState } from 'react';
import { FIND_BLOCKS, FIND_PANES, countLabel, findOffsets, joinRuns, locate, stepMatch, type TextRun } from '../find.ts';
import { is } from '../shortcuts.ts';
import { hasOpenLayer } from '../ui/overlay/layers.ts';
import { IconButton } from '../ui/index.ts';

/** The pane ⌘F searches now (find.ts FIND_PANES), or null when none is on screen. */
function findPane(): HTMLElement | null {
  const panes = FIND_PANES.flatMap(s => [...document.querySelectorAll<HTMLElement>(s)]).filter(e => e.getClientRects().length > 0);
  const focus = document.activeElement;
  return panes.find(p => focus && p.contains(focus)) ?? panes[0] ?? null;
}

/** The pane's visible text runs, in document order, each with its block (find.ts FIND_BLOCKS). */
function textRuns(pane: HTMLElement): TextRun<Text>[] {
  const runs: TextRun<Text>[] = [];
  const walk = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT, {
    acceptNode: n => {
      const el = n.parentElement;
      if (!n.nodeValue || !el || el.closest('.find-bar, script, style, textarea, input')) return NodeFilter.FILTER_REJECT;
      return el.getClientRects().length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) runs.push({ node: n, text: n.nodeValue!, block: n.parentElement!.closest(FIND_BLOCKS) });
  return runs;
}

/** Every match in the pane as a DOM Range. */
function matchRanges(pane: HTMLElement, query: string): Range[] {
  const runs = textRuns(pane);
  const { text, starts } = joinRuns(runs);
  return findOffsets(text, query).map(start => {
    const { from, to } = locate(starts, start, start + query.length);
    const r = document.createRange();
    r.setStart(runs[from.run].node, from.offset);
    r.setEnd(runs[to.run].node, to.offset);
    return r;
  });
}

const highlights = () => (typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights : null);

export function FindBar() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState(-1);
  const [ranges, setRanges] = useState<Range[]>([]);
  const [box, setBox] = useState<{ top: number; right: number } | null>(null);
  const pane = useRef<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<Element | null>(null);

  const place = () => {
    const r = pane.current?.getBoundingClientRect();
    setBox(r ? { top: r.top + 8, right: window.innerWidth - r.right + 16 } : null);
  };
  /** Search again (the query changed, or the pane's text did); keeps the current match's place when it still exists. */
  const search = useCallback((q: string, keep: number) => {
    const p = pane.current;
    const next = p && p.isConnected && q ? matchRanges(p, q) : [];
    setRanges(next);
    setCurrent(next.length ? Math.min(Math.max(keep, 0), next.length - 1) : -1);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    highlights()?.delete('find-match');
    highlights()?.delete('find-current');
    if (back.current instanceof HTMLElement) back.current.focus({ preventScroll: true });
  }, []);

  // ⌘F opens the bar on the current pane (or focuses it); ⌘G / ⇧⌘G step while it is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (is('app.find', e)) {
        if (hasOpenLayer()) return;
        const p = findPane();
        if (!p) return;
        e.preventDefault();
        if (!open) back.current = document.activeElement;
        pane.current = p;
        setOpen(true);
        place();
        search(query, current);
        requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
        return;
      }
      if (open && (is('find.next', e) || is('find.prev', e))) { e.preventDefault(); setCurrent(c => stepMatch(c, ranges.length, is('find.prev', e) ? -1 : 1)); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, query, current, ranges.length, search]);

  // The pane's text changes (a reply streams in, a section unfolds): search again, debounced; the bar follows the pane.
  useEffect(() => {
    if (!open || !pane.current) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => search(query, current), 200); });
    obs.observe(pane.current, { subtree: true, childList: true, characterData: true });
    window.addEventListener('resize', place);
    return () => { obs.disconnect(); clearTimeout(t); window.removeEventListener('resize', place); };
  }, [open, query, current, search]);

  // Paint the matches; bring the current one into view.
  useEffect(() => {
    const h = highlights();
    if (!open || !h) return;
    h.set('find-match', new Highlight(...ranges));
    const cur = ranges[current];
    if (cur) {
      h.set('find-current', new Highlight(cur));
      (cur.startContainer.parentElement)?.scrollIntoView({ block: 'center', inline: 'nearest' });
    } else h.delete('find-current');
  }, [open, ranges, current]);

  if (!open || !box) return null;
  const step = (dir: 1 | -1) => setCurrent(c => stepMatch(c, ranges.length, dir));
  return (
    // ui-allow: the bar sits at the searched pane's top-right corner (its measured rectangle, like a tooltip's anchor)
    <div className="find-bar" role="search" aria-label="Find in this pane" style={{ top: box.top, right: box.right }}>
      <input ref={input} className="find-input" value={query} placeholder="Find" aria-label="Find" spellCheck={false}
        onChange={e => { setQuery(e.target.value); search(e.target.value, 0); }}
        onKeyDown={e => {
          if (is('find.close', e)) { e.preventDefault(); e.stopPropagation(); close(); }
          else if (is('find.fieldNext', e) || is('find.fieldPrev', e)) { e.preventDefault(); step(is('find.fieldPrev', e) ? -1 : 1); }
        }} />
      <span className="find-count" aria-live="polite">{query ? countLabel(current, ranges.length) : ''}</span>
      <IconButton icon="arrowUp" size="sm" label="Previous match (⇧Enter)" disabled={!ranges.length} onClick={() => step(-1)} />
      <IconButton icon="arrowDown" size="sm" label="Next match (Enter)" disabled={!ranges.length} onClick={() => step(1)} />
      <IconButton icon="close" size="sm" label="Close (Esc)" onClick={close} />
    </div>
  );
}
