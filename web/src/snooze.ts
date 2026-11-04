// Inbox snooze times (Linear's Inbox): fixed choices with fixed rules, in local time. Pure — tested in
// test/inbox-web.test.ts.
import { clockTime, weekday } from './lib.ts';

/** "Later today" is this many hours from now; it is offered only while that is still today. */
export const LATER_HOURS = 3;
/** Tomorrow, next week and a picked date snooze until this hour (9:00 AM). */
export const MORNING_HOUR = 9;

export type SnoozeChoice = 'later' | 'tomorrow' | 'week';
export interface SnoozeOption { choice: SnoozeChoice; label: string; until: Date; hint: string }

const morning = (d: Date) => { const x = new Date(d); x.setHours(MORNING_HOUR, 0, 0, 0); return x; };
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

/** When each choice snoozes until (null: Later today after the day has fewer than LATER_HOURS left). */
export function snoozeUntil(choice: SnoozeChoice, now = new Date()): Date | null {
  if (choice === 'later') {
    const t = new Date(now.getTime() + LATER_HOURS * 3600_000);
    return t.toDateString() === now.toDateString() ? t : null;
  }
  if (choice === 'tomorrow') return morning(addDays(now, 1));
  // Next week: the next Monday after today.
  const days = ((8 - now.getDay()) % 7) || 7;
  return morning(addDays(now, days));
}

/** The menu's fixed choices, each with when it returns ("9:41 PM", "Tue 9:00 AM"). */
export function snoozeOptions(now = new Date()): SnoozeOption[] {
  const out: SnoozeOption[] = [];
  const later = snoozeUntil('later', now);
  if (later) out.push({ choice: 'later', label: 'Later today', until: later, hint: clockTime(later) });
  for (const [choice, label] of [['tomorrow', 'Tomorrow'], ['week', 'Next week']] as const) {
    const until = snoozeUntil(choice, now)!;
    out.push({ choice, label, until, hint: `${weekday(until)} ${clockTime(until)}` });
  }
  return out;
}

/** A picked day ("2026-11-20", the date field's value) at MORNING_HOUR; null when it is not a date or not in the future. */
export function pickedUntil(day: string, now = new Date()): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), MORNING_HOUR);
  if (d.getMonth() !== Number(m[2]) - 1) return null;
  return d.getTime() > now.getTime() ? d : null;
}
