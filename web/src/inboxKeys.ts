// The Inbox page's keys (Linear's Inbox): J / K move between rows, Enter opens the row, A runs its one inline action.
// Pure, so the rules are tested without a DOM (test/inbox.test.ts). Keys are read only through the registry.
import { is, type Keys } from './shortcuts.ts';

export type InboxCommand = 'next' | 'prev' | 'open' | 'act';

/** Where focus must not be for a page key to act: typing in a field, or inside a dialog, menu or list that owns its keys. */
export const INBOX_KEYS_IGNORE = 'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]';
/** Where Enter belongs to the focused control (it presses the button or follows the link), not to the row. */
export const INBOX_ENTER_IGNORE = 'button, a, summary';

/** What a key does on the Inbox page, or null. `target` answers `closest(selector)` for the event's target. */
export function inboxCommand(e: Keys, target: { closest: (selector: string) => unknown } | null): InboxCommand | null {
  if (e.isComposing) return null;
  if (target?.closest(INBOX_KEYS_IGNORE)) return null;
  if (is('inbox.next', e)) return 'next';
  if (is('inbox.prev', e)) return 'prev';
  if (is('inbox.act', e)) return 'act';
  if (is('inbox.open', e)) return target?.closest(INBOX_ENTER_IGNORE) ? null : 'open';
  return null;
}

/** The row J / K moves to: the next / previous id in list order, stopping at the ends; the first row when none is active. */
export function inboxStep(order: readonly string[], active: string | null, step: 1 | -1): string | null {
  if (!order.length) return null;
  const i = active === null ? -1 : order.indexOf(active);
  if (i < 0) return order[0];
  return order[Math.min(order.length - 1, Math.max(0, i + step))];
}
