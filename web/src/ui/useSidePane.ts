// The keyboard and full-width behaviour of a docked side pane (SidePane), shared by every view that opens one:
//  - Esc inside the pane returns focus to the item it shows (onReturnFocus); Esc elsewhere closes it (onClose).
//  - pane.full (⌥Enter) toggles full width.
// Nothing happens while a dialog, menu or listbox is open, or while a text field has focus (Esc belongs to them).
import { useEffect, useState, type RefObject } from 'react';
import { is } from '../shortcuts.ts';

const TEXT_FIELD = 'textarea, select, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"])';
const LAYER = '[role=dialog], [role=menu], [role=listbox]';

export function useSidePane(o: { open: boolean; pane: RefObject<HTMLElement | null>; onClose: () => void; onReturnFocus: () => void }) {
  const [full, setFull] = useState(false);
  const { open, pane, onClose, onReturnFocus } = o;
  useEffect(() => {
    if (!open) { setFull(false); return; }
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector(LAYER)) return;
      if (is('pane.full', e)) { e.preventDefault(); setFull(f => !f); return; }
      if (!is('view.close', e)) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest(TEXT_FIELD)) return;
      e.preventDefault();
      if (t && pane.current?.contains(t)) onReturnFocus(); else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pane, onClose, onReturnFocus]);
  return { full, toggleFull: () => setFull(f => !f) };
}
