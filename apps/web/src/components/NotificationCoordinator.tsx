import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { InboxItem } from '#shared';
import {
  isAway,
  notificationPermission,
  observeInbox,
  planNotification,
  playChime,
  sacredOpen,
  setFaviconBadge,
  showInboxNotification,
  unlockAudio,
  type SeenInbox,
} from '../shell/notifications.ts';
import { notificationMode } from '../shell/prefs.ts';

/**
 * Tells the owner, outside the page, when something new needs them: a browser notification (page hidden or unfocused)
 * and/or a chime for each newly opened Sacred Inbox item, and the open count on the favicon. The first load of a
 * project, and a switch to another, only record what is already waiting. Renders nothing.
 */
export function NotificationCoordinator({
  projectId,
  items,
  onOpenItem,
}: {
  /** The project whose Inbox `items` is; null while it is not loaded (nothing is recorded or shown). */
  projectId: string | null;
  items: InboxItem[];
  /** Goes to this Inbox item (a clicked notification). */
  onOpenItem: (item: InboxItem) => void;
}) {
  const mode = useSyncExternalStore(notificationMode.subscribe, notificationMode.get);
  const seen = useRef<SeenInbox | null>(null);
  const open = useRef(onOpenItem);
  open.current = onOpenItem;

  // A click or key press anywhere lets later chimes play with the tab in the background.
  useEffect(() => {
    if (mode !== 'sound' && mode !== 'both') return;
    const events = ['pointerdown', 'keydown'] as const;
    const stop = () => {
      for (const type of events) document.removeEventListener(type, unlock);
    };
    const unlock = () => {
      stop();
      void unlockAudio();
    };
    for (const type of events) document.addEventListener(type, unlock);
    return stop;
  }, [mode]);

  useEffect(() => {
    if (projectId === null) {
      seen.current = null;
      return;
    }
    const { seen: next, fresh } = observeInbox(seen.current, projectId, items);
    seen.current = next;
    const plan = planNotification({ mode, permission: notificationPermission(), away: isAway(), fresh });
    if (plan.notify.length > 0) showInboxNotification(plan.notify, (item) => open.current(item));
    if (plan.chime) void playChime();
    // `mode` is read for this render's decision only: changing it must not replay items already observed.
  }, [projectId, items]); // eslint-disable-line react-hooks/exhaustive-deps

  const count = projectId === null ? 0 : sacredOpen(items).length;
  useEffect(() => {
    setFaviconBadge(count);
  }, [count]);
  useEffect(() => () => setFaviconBadge(0), []);

  return null;
}
