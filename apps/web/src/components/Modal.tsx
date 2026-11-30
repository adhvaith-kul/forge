import type { ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { buttonClass, cn } from './ui/index.ts';

/**
 * Accessible modal (focus trap, Escape to close, scroll lock) on Base UI Dialog.
 * Sized to its content: header, body, and (optionally) a footer rendered by the caller via
 * {@link ModalFooter}, so there is never dead space between the last field and the buttons.
 */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[1px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-4 py-[12vh]">
          <Dialog.Popup
            data-modal
            className={cn(
              'w-full max-h-[76vh] overflow-y-auto rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] p-5 text-[var(--ink)] shadow-[0_24px_64px_-12px_rgba(0,0,0,0.5)] outline-none',
              'transition-[opacity,scale] duration-150 ease-out data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0',
              wide ? 'max-w-2xl' : 'max-w-md',
            )}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <Dialog.Title className="text-sm font-semibold leading-5">{title}</Dialog.Title>
                {description && (
                  <Dialog.Description className="text-xs leading-snug text-[var(--ink-2)]">{description}</Dialog.Description>
                )}
              </div>
              <Dialog.Close aria-label="Close" className={buttonClass('ghost', 'icon-sm', '-mr-1.5 -mt-1 text-[var(--ink-3)]')}>
                <X />
              </Dialog.Close>
            </div>
            {children}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Right-aligned footer row separated by a hairline. */
export function ModalFooter({ children, start }: { children: ReactNode; start?: ReactNode }) {
  return (
    <div className="-mx-5 mt-1 flex items-center justify-between gap-2 border-t border-[var(--line)] px-5 pt-4">
      <div className="min-w-0 text-xs text-[var(--ink-3)]">{start}</div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}
