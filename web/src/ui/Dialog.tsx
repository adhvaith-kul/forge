// Dialog (centred) and Sheet (right edge). Focus moves in on open, stays trapped, Escape closes, focus returns on close.
import { useEffect, useRef, type ReactNode } from 'react';
import { cx } from './Button.tsx';
import { IconButton } from './Button.tsx';

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  title: ReactNode;
  /** Plain-text name for assistive tech when `title` is not a string. */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'md' | 'lg';
  /** 'sheet' slides in from the right edge (long review content); 'dialog' is centred. */
  variant?: 'dialog' | 'sheet';
}

export function Dialog({ title, label, onClose, children, footer, size = 'md', variant = 'dialog' }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const box = ref.current!;
    // First control in the body; otherwise the dialog itself (so the close button isn't focused by default).
    const first = box.querySelector('.dialog-body')?.querySelector<HTMLElement>(FOCUSABLE) ?? box;
    first.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current(); return; }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
      if (!items.length) return;
      const firstEl = items[0], lastEl = items[items.length - 1];
      if (e.shiftKey && document.activeElement === firstEl) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); prev?.focus(); };
  }, []);
  return (
    <div className={cx('dialog-backdrop', variant === 'sheet' && 'is-sheet')} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={cx('dialog', `dialog-${size}`, variant === 'sheet' && 'sheet')} role="dialog" aria-modal="true"
        aria-label={label ?? (typeof title === 'string' ? title : undefined)} ref={ref} tabIndex={-1}>
        <header className="dialog-head">
          <h2 className="dialog-title">{title}</h2>
          <IconButton label="Close" icon="close" className="dialog-close" onClick={onClose} />
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>
  );
}
