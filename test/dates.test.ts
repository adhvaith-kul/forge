// Dates and times in docs/COPY.md's fixed forms ("31 Oct", "31 Oct 2025", "9:41 PM"), whatever the browser's locale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { clockTime, dateTime, dayLabel, relativeDay, timeLabel, weekday } from '../web/src/lib.ts';
import { chapterDate } from '../web/src/chapters.ts';
import { defaultDiscussionName } from '../server/core/store.ts';
import { dateLabel } from '../server/core/rooms.ts';

const now = new Date(2026, 10, 3, 18, 46);

test('clock times read 9:41 PM, midnight 12:05 AM, noon 12:00 PM', () => {
  assert.equal(clockTime(new Date(2026, 9, 31, 21, 41)), '9:41 PM');
  assert.equal(clockTime(new Date(2026, 9, 31, 0, 5)), '12:05 AM');
  assert.equal(clockTime(new Date(2026, 9, 31, 12, 0)), '12:00 PM');
});

test('days read 31 Oct, with the year only outside the current one; September is Sep', () => {
  assert.equal(dayLabel(new Date(2026, 9, 31), now), '31 Oct');
  assert.equal(dayLabel(new Date(2025, 9, 31), now), '31 Oct 2025');
  assert.equal(dayLabel(new Date(2026, 8, 3), now), '3 Sep');
  assert.equal(dayLabel(new Date('2026-10-31T00:00:00Z'), now, true), '31 Oct');
  assert.equal(weekday(new Date('2026-10-31T00:00:00Z'), true), 'Sat');
  assert.equal(dateTime(new Date(2026, 10, 3, 18, 46, 5), now), '3 Nov, 6:46 PM');
});

test('timeLabel: the clock today, the day and clock before; relativeDay: Today, Yesterday, then the day', () => {
  assert.equal(timeLabel(new Date(2026, 10, 3, 9, 41).toISOString(), now), '9:41 AM');
  assert.equal(timeLabel(new Date(2026, 10, 1, 9, 41).toISOString(), now), '1 Nov, 9:41 AM');
  assert.equal(relativeDay(new Date(2026, 10, 3, 1).toISOString(), now), 'Today');
  assert.equal(relativeDay(new Date(2026, 10, 2, 23).toISOString(), now), 'Yesterday');
  assert.equal(relativeDay(new Date(2026, 10, 1, 23).toISOString(), now), '1 Nov');
});

test('chapter dates and the server\'s default names use the same month names', () => {
  assert.equal(chapterDate(new Date(2025, 8, 3).toISOString()), '3 Sep');
  assert.equal(dateLabel(new Date(2026, 8, 3).toISOString()), '3 Sep');
  assert.equal(defaultDiscussionName(new Date(2026, 8, 3, 14, 5)), 'Discussion · 3 Sep, 14:05');
});

test('no screen formats a date with the browser locale (toLocaleString / toLocaleDateString / toLocaleTimeString on a Date)', () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f)) files.push(p); } };
  walk('web/src');
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /toLocale(Date|Time)String\(/, f);
    assert.doesNotMatch(src, /new Date\([^)]*\)\.toLocaleString\(/, f);
  }
});
