// The keyboard and full-width behaviour of a side pane, shared by every view that opens one (Build › Team's SidePane and
// the discussion's right pane when it is a drawer):
//  - Esc inside the pane returns focus to the item it shows (onReturnFocus); Esc elsewhere closes it (onClose).
//  - pane.full (⌥Enter) toggles full width.
// Nothing happens while a dialog, menu or listbox is open, or while a text field has focus (Esc belongs to them).
import { useEffect, useState, type RefObject } from 'react';
import { is } from '../shortcuts.ts';

const TEXT_FIELD = 'textarea, select, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"])';
const LAYER = '[role=dialog], [role=menu], [role=listbox]';

export function useSidePane(o: {
  open: boolean; pane: RefObject<HTMLElement | null>; onClose: () => void; onReturnFocus: () => void;
  /** Controlled full width (e.g. the right pane's remembered wide mode); omitted, the hook keeps its own. */
  full?: boolean; onToggleFull?: () => void;
}) {
  const [ownFull, setFull] = useState(false);
  const { open, pane, onClose, onReturnFocus, onToggleFull } = o;
  const controlled = o.full !== undefined;
  useEffect(() => {
    if (!open) { if (!controlled) setFull(false); return; }
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector(LAYER)) return;
      if (is('pane.full', e)) { e.preventDefault(); if (onToggleFull) onToggleFull(); else setFull(f => !f); return; }
      if (!is('view.close', e)) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest(TEXT_FIELD)) return;
      e.preventDefault();
      if (t && pane.current?.contains(t)) onReturnFocus(); else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pane, onClose, onReturnFocus, onToggleFull, controlled]);
  return { full: controlled ? !!o.full : ownFull, toggleFull: () => (onToggleFull ? onToggleFull() : setFull(f => !f)) };
}
