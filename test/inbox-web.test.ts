// The Inbox page's snooze choices (web/src/snooze.ts, fixed rules), its Snoozed filter URL, the All projects scope and the
// project switcher's "n to you" (B1, B5). Components are .tsx, so their wiring is checked in the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATER_HOURS, MORNING_HOUR, pickedUntil, snoozeOptions, snoozeUntil } from '../web/src/snooze.ts';
import { inboxFilterFromSearch, inboxPath } from '../web/src/routes.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');

test('snooze: Later today is +3 h while still today; Tomorrow 9:00 AM; Next week the next Monday 9:00 AM', () => {
  assert.equal(LATER_HOURS, 3);
  assert.equal(MORNING_HOUR, 9);
  const tue = new Date(2026, 10, 3, 14, 30); // Tuesday
  assert.deepEqual(snoozeUntil('later', tue), new Date(2026, 10, 3, 17, 30));
  assert.deepEqual(snoozeUntil('tomorrow', tue), new Date(2026, 10, 4, 9));
  assert.deepEqual(snoozeUntil('week', tue), new Date(2026, 10, 9, 9));
  assert.deepEqual(snoozeUntil('week', new Date(2026, 10, 9, 8)), new Date(2026, 10, 16, 9), 'on a Monday: the Monday after');
  assert.deepEqual(snoozeUntil('week', new Date(2026, 10, 8, 20)), new Date(2026, 10, 9, 9), 'on a Sunday: tomorrow');
  const late = new Date(2026, 10, 3, 22, 0);
  assert.equal(snoozeUntil('later', late), null, 'after 9 PM there is no "later today"');
  assert.deepEqual(snoozeOptions(late).map(o => o.label), ['Tomorrow', 'Next week']);
  assert.deepEqual(snoozeOptions(tue).map(o => [o.label, o.hint]), [['Later today', '5:30 PM'], ['Tomorrow', 'Wed 9:00 AM'], ['Next week', 'Mon 9:00 AM']]);
});

test('snooze: a picked day returns at 9:00 AM; not a date, an impossible date or a past day is refused', () => {
  const now = new Date(2026, 10, 3, 14);
  assert.deepEqual(pickedUntil('2026-11-20', now), new Date(2026, 10, 20, 9));
  assert.equal(pickedUntil('2026-11-03', new Date(2026, 10, 3, 10)), null, 'today after 9:00 AM is in the past');
  assert.equal(pickedUntil('2026-02-30', now), null);
  assert.equal(pickedUntil('20 Nov', now), null);
  assert.equal(pickedUntil('', now), null);
});

test('the Snoozed filter has its own URL; stage filters keep theirs', () => {
  assert.equal(inboxPath('p1', 'snoozed'), '/p/p1/inbox?view=snoozed');
  assert.equal(inboxPath('p1', 'build'), '/p/p1/inbox?stage=build');
  assert.equal(inboxFilterFromSearch('?view=snoozed'), 'snoozed');
  assert.equal(inboxFilterFromSearch('?stage=plan'), 'plan');
  assert.equal(inboxFilterFromSearch('?stage=snoozed'), 'all', 'snoozed is not a stage');
});

test('Inbox page: the scope switch (This project · All projects), the Snoozed tab, a ⋯ per row with fixed snooze choices and Dismiss only where allowed', () => {
  const inbox = read('components/Inbox.tsx');
  assert.match(inbox, /\{ value: 'project', label: 'This project' \}, \{ value: 'all', label: 'All projects' \}/);
  assert.match(inbox, /<Segmented label="Inbox scope" value=\{scope\} onChange=\{setInboxScope\}/);
  assert.match(inbox, /const FILTERS: InboxFilter\[\] = \['all', \.\.\.STAGES, 'snoozed'\];/);
  assert.match(inbox, /snoozeOptions\(\)\.map/);
  assert.match(inbox, /Pick a date…/);
  assert.match(inbox, /\{item\.dismissable && item\.kind !== 'agent_failed' &&/, 'Dismiss follows the server\'s per-kind table');
  // All projects: the project leads the where; another project's item acts in place only for the explicit kinds.
  assert.match(inbox, /<span className="inbox-where"><ProjectMark p=\{project\} \/><span>\{project\.name\} › \{whereLabel\(item\)\}<\/span><\/span>/);
  assert.match(inbox, /const ACTS_IN_PLACE = new Set<InboxKind>\(\['chapter_title', 'document_version', 'knowledge', 'decision', 'cto_question', 'agent_failed'\]\)/);
  const store = read('store.ts');
  assert.match(store, /readPref<string>\('inbox\.scope', 'project'\) === 'all' \? 'all' : 'project'/, 'the scope is remembered');
  assert.match(store, /'decision\.updated', 'inbox\.updated'/, 'marks from other windows refetch the Inbox');
});

test('project switcher: each project shows its own Inbox count as "n to you"; the sidebar\'s Inbox count stays this project\'s', () => {
  const projects = read('components/Projects.tsx');
  assert.match(projects, /const toYou = \(id: string\) => \(id === current\?\.id \? here : byProject\?\.\[id\] \?\? 0\);/);
  assert.match(projects, /\{toYou\(p\.id\)\} to you<\/span>/);
  assert.match(projects, /void loadInboxAll\(\)/);
  assert.match(read('components/Sidebar.tsx'), /const waiting = useStore\(s => inboxCount\(s\)\);/);
});
