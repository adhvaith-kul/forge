import { BookOpen, Grid3x3, Hammer, Inbox, ListTodo, Settings, Sparkles, type LucideIcon } from 'lucide-react';
import type { NavSpace } from './shell/spaces.ts';


export interface SpaceDef {
  id: NavSpace;
  label: string;
  Icon: LucideIcon;
  /** Digit bound to ⌘/Ctrl + digit, for the six sidebar spaces. */
  digit?: number;
}

/** Sidebar order; index + 1 is the ⌘ digit. */
export const SPACES: SpaceDef[] = [
  { id: 'inbox', label: 'Inbox', Icon: Inbox, digit: 1 },
  { id: 'studio', label: 'Studio', Icon: Sparkles, digit: 2 },
  { id: 'plan', label: 'Plan', Icon: ListTodo, digit: 3 },
  { id: 'build', label: 'Build', Icon: Hammer, digit: 4 },
  { id: 'blueprint', label: 'Blueprint', Icon: BookOpen, digit: 5 },
  { id: 'context', label: 'Context', Icon: Grid3x3, digit: 6 },
];

export const SETTINGS_SPACE: SpaceDef = { id: 'settings', label: 'Settings & Observability', Icon: Settings };

/** Apple platforms label the modifier ⌘; everything else labels it Ctrl. */
export const IS_APPLE = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

/** Display label for a modifier shortcut, e.g. `shortcut('K')` → "⌘K" or "Ctrl+K". */
export function shortcut(key: string): string {
  return IS_APPLE ? `⌘${key}` : `Ctrl+${key}`;
}

/** Whether a key event target is a text-entry surface (shortcuts that would steal typing are skipped there). */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
