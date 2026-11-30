import type { ReviewCommentSide } from '#shared';
import { nearestRow, type LinePoint } from '../../pr/patch.ts';

// Line numbers of the viewer (in its shadow root) as keyboard targets.

const CELL = '[data-column-number]';

/** The line a number cell stands for. A line that is on both sides counts as the new one, except in the old column. */
export function pointOf(cell: Element): LinePoint | null {
  const line = Number(cell.getAttribute('data-column-number'));
  if (!Number.isInteger(line) || line <= 0) return null;
  const old = cell.getAttribute('data-line-type') === 'change-deletion' || cell.closest('[data-code]')?.hasAttribute('data-deletions') === true;
  const side: ReviewCommentSide = old ? 'deletions' : 'additions';
  return { line, side };
}

/** Makes one file's mounted line numbers focusable: one tab stop, the arrow keys move from there. */
export function prepareCells(host: HTMLElement, commentable: boolean): void {
  const root = host.shadowRoot;
  if (!root) return;
  const focused = root.activeElement;
  let stop = focused?.matches(CELL) === true;
  for (const cell of root.querySelectorAll<HTMLElement>(CELL)) {
    const point = commentable ? pointOf(cell) : null;
    if (!point) {
      for (const name of ['tabindex', 'role', 'aria-label']) cell.removeAttribute(name);
      continue;
    }
    const first = !stop || cell === focused;
    stop = true;
    cell.tabIndex = first ? 0 : -1;
    cell.setAttribute('role', 'button');
    cell.setAttribute('aria-label', `Comment on ${point.side === 'deletions' ? 'old' : 'new'} line ${point.line}`);
  }
}

/** The number cell an event came from (or from its "+"), seen through the shadow root. */
export function cellOf(event: Event): HTMLElement | null {
  const target = event.composedPath()[0];
  return target instanceof HTMLElement ? target.closest<HTMLElement>(CELL) : null;
}

/** The viewer's "+" answers the pointer only: the keyboard has the line number it is on. */
export function leavePlusToPointer(cell: HTMLElement): void {
  const plus = cell.querySelector<HTMLElement>('[data-utility-button]');
  if (!plus) return;
  plus.tabIndex = -1;
  plus.setAttribute('aria-hidden', 'true');
}

/** Gives a line number the keyboard, when the editor below it is done with it. */
export function focusLineOf(editor: HTMLElement | null, point: LinePoint): void {
  const host = editor?.closest('diffs-container');
  if (host instanceof HTMLElement && editor!.contains(document.activeElement)) findCell(host, point)?.focus({ preventScroll: true });
}

/** The mounted number cell of a line. */
export function findCell(host: HTMLElement, point: LinePoint): HTMLElement | null {
  const cells = host.shadowRoot?.querySelectorAll<HTMLElement>(`[data-column-number="${point.line}"]`) ?? [];
  return [...cells].find((c) => pointOf(c)?.side === point.side) ?? null;
}

/** The number cell `step` lines further in the same column, if it is mounted. */
export function nextCell(cell: HTMLElement, step: 1 | -1): HTMLElement | null {
  const column = cell.closest('[data-code]') ?? cell.parentElement;
  const cells = [...(column?.querySelectorAll<HTMLElement>(CELL) ?? [])].filter((c) => c.hasAttribute('tabindex'));
  return cells[cells.indexOf(cell) + step] ?? null;
}

/** The row of a split view a number is on: the viewer names it after the row of a unified one. */
const splitRow = (cell: Element): number => Number(cell.getAttribute('data-line-index')?.split(',')[1] ?? NaN);

/** The number cell beside this one in a split view's other column: on its row, or on the nearest row with a line. */
export function cellBeside(cell: HTMLElement, column: 'deletions' | 'additions'): HTMLElement | null {
  const own = cell.closest('[data-code]');
  const other = own?.parentElement?.querySelector(`[data-code][data-${column}]`);
  if (!other || other === own) return null;
  const cells = [...other.querySelectorAll<HTMLElement>(CELL)].filter((c) => c.hasAttribute('tabindex'));
  const at = nearestRow(cells.map(splitRow), splitRow(cell));
  return at === null ? null : cells[at]!;
}
