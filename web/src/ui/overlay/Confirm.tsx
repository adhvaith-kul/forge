// confirmAction(): the app's confirmation dialog (replaces window.confirm). Render <ConfirmHost /> once.
// The safe button (Cancel) has focus by default; destructive confirmations use the danger style.
import { useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '../Button.tsx';
import { Dialog } from '../Dialog.tsx';

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  /** Verb phrase for the confirming button, e.g. "Delete source". */
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface Pending { opts: ConfirmOptions; resolve: (ok: boolean) => void }
let pending: Pending | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  pending?.resolve(false);
  return new Promise(resolve => {
    pending = { opts, resolve };
    emit();
  });
}

function settle(ok: boolean) {
  const p = pending;
  pending = null;
  emit();
  p?.resolve(ok);
}

export function ConfirmHost() {
  const p = useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => pending);
  if (!p) return null;
  const { title, body, confirmLabel, cancelLabel = 'Cancel', danger } = p.opts;
  return (
    <Dialog title={title} onClose={() => settle(false)} size="sm" role="alertdialog" footer={<>
      <Button variant="ghost" onClick={() => settle(false)} data-autofocus>{cancelLabel}</Button>
      <Button variant={danger ? 'danger' : 'primary'} onClick={() => settle(true)}>{confirmLabel}</Button>
    </>}>
      {body != null && <div className="confirm-body">{body}</div>}
    </Dialog>
  );
}
