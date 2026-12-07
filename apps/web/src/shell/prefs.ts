import { createEmitter } from './emitter.ts';

/** The part of `localStorage` a choice is kept in. */
type PrefStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * One choice kept in `localStorage` and shared by every view that reads it. A stored value that is not one of
 * `allowed` counts as absent; without storage the choice lasts for the visit. Pure (no React/DOM).
 */
export function createPref<V extends string>(key: string, allowed: readonly V[] | null, fallback: V, storage: () => PrefStorage) {
  let value: V | null = null;
  const { subscribe, emit } = createEmitter();

  function read(): V {
    try {
      const raw = storage().getItem(key);
      return raw !== null && (allowed === null || allowed.includes(raw as V)) ? (raw as V) : fallback;
    } catch {
      return fallback;
    }
  }

  return {
    subscribe,
    get: (): V => (value ??= read()),
    set(next: V): void {
      value = next;
      try {
        storage().setItem(key, next);
      } catch {
        // storage unavailable: the choice simply isn't remembered
      }
      emit();
    },
  };
}

export type Pref<V extends string> = ReturnType<typeof createPref<V>>;

const browserStorage = () => localStorage;

/** How a newly opened Sacred Inbox item reaches the owner outside the page. */
export const NOTIFICATION_MODES = ['off', 'notify', 'sound', 'both'] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];
export const notificationMode = createPref<NotificationMode>('al.notifications', NOTIFICATION_MODES, 'notify', browserStorage);

/** The owner chose to skip the first-run setup page; it is not shown again on this browser. */
export const onboardingDismissed = createPref('al.onboarding', ['', 'dismissed'], '', browserStorage);
