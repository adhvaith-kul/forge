import type { ReactNode } from 'react';
import { Upload } from 'lucide-react';
import { useFileDrop } from '@namay-foundry/chat';
import { composerAttachments } from '../../shell/composerAttachments.ts';
import type { ThreadHome } from '../../shell/composerDrafts.ts';

/**
 * A thread and its message box as one drop zone: files dropped anywhere on it are attached to the thread's message
 * box, under the overlay `ChatSurface` draws. Off (`disabled`) where no message box is shown.
 */
export function AttachmentDropZone({
  threadId,
  home,
  disabled = false,
  className,
  children,
}: {
  threadId: string;
  /** Where the thread belongs: its attachments say so (see `unsentThreads.ts`). */
  home: ThreadHome;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const drop = useFileDrop({ onFiles: (files) => composerAttachments.addFiles(threadId, files, home), disabled });
  return (
    <div className={className ? `relative ${className}` : 'relative'} data-dropping={drop.dragging || undefined} {...drop.dropProps}>
      {children}
      {drop.dragging && (
        // `.cc-drop` reads its colours from a `.cc-root`; this one only covers the zone.
        <div className="cc-root al-chat" style={{ position: 'absolute', inset: 0, zIndex: 20, pointerEvents: 'none' }}>
          <div className="cc-drop" aria-hidden="true">
            <Upload size={20} />
            <span>Drop files to attach</span>
          </div>
        </div>
      )}
    </div>
  );
}
