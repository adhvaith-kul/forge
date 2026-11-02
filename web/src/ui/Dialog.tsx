// Dialog (centred) and Sheet (right edge). Focus moves in on open (an element marked `data-autofocus`, else the first
// control in the body, else the dialog itself), stays trapped, Escape closes the topmost layer only, and focus returns
// to where it was on close.
import { useEffect, useRef, type ReactNode } from 'react';
import { cx } from './Button.tsx';
import { IconButton } from './Button.tsx';
import { FOCUSABLE, LayerContext, isTopLayer, pushLayer, useLayerOwnership } from './overlay/layers.ts';

export interface DialogProps {
  title: ReactNode;
  /** Plain-text name for assistive tech when `title` is not a string. */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  /** 'sheet' slides in from the right edge (long review content); 'dialog' is centred. */
  variant?: 'dialog' | 'sheet';
  role?: 'dialog' | 'alertdialog';
  /** No title bar (the command palette: its input is the top of the dialog); `title` still names it for assistive tech. */
  bare?: boolean;
  className?: string;
}

export function Dialog({ title, label, onClose, children, footer, size = 'md', variant = 'dialog', role = 'dialog', bare, className }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const layer = useRef(Symbol('dialog')).current;
  const { owner } = useLayerOwnership(ref, true);
  useEffect(() => {
    const pop = pushLayer(layer);
    const prev = document.activeElement as HTMLElement | null;
    const box = ref.current!;
    const first = box.querySelector<HTMLElement>('[data-autofocus]')
      ?? box.querySelector('.dialog-body')?.querySelector<HTMLElement>(FOCUSABLE) ?? box;
    first.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(layer)) return;
      if (e.key === 'Escape') { e.stopImmediatePropagation(); onCloseRef.current(); return; }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
      if (!items.length) return;
      const firstEl = items[0], lastEl = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === firstEl || document.activeElement === box)) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { pop(); document.removeEventListener('keydown', onKey); if (prev?.isConnected) prev.focus({ preventScroll: true }); };
  }, [layer]);
  return (
    <LayerContext.Provider value={owner}>
      <div className={cx('dialog-backdrop', variant === 'sheet' && 'is-sheet')} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
        <div className={cx('dialog', `dialog-${size}`, variant === 'sheet' && 'sheet', bare && 'is-bare', className)} role={role} aria-modal="true"
          aria-label={label ?? (typeof title === 'string' ? title : undefined)} ref={ref} tabIndex={-1}>
          {!bare && (
            <header className="dialog-head">
              <h2 className="dialog-title">{title}</h2>
              <IconButton label="Close" icon="close" onClick={onClose} />
            </header>
          )}
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-foot">{footer}</footer>}
        </div>
      </div>
    </LayerContext.Provider>
  );
}
