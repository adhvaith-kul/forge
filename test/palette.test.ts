// The command palette's rules (web/src/paletteModel.ts): substring matching, fixed section order, the kind pills, "Show all
// n" and plain-text message snippets (A13, B3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, PER_SECTION, paletteRows, plainSnippet, stepKind } from '../web/src/paletteModel.ts';
import { is } from '../web/src/shortcuts.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const e = (section: string, name: string, id = name) => ({ id: `${section}:${id}`, section, name });
const chapters = Array.from({ length: 11 }, (_, i) => e('Chapters', `Attempt chapter ${i + 1}`));
const entries = [e('Go to', 'Inbox'), ...chapters, e('Documents', 'Attempt log spec'), e('Settings', 'Settings · Accounts'), e('Projects', 'Learning Platform')];
const messages = [e('Messages', 'Engineering · Attempt storage: how do we store attempts?', 'm1')];

test('snippets are plain text by fixed rules: hit marks, emphasis, code and heading marks go; snake_case stays', () => {
  assert.equal(plainSnippet('We store [attempts] as **append-only** rows'), 'We store attempts as append-only rows');
  assert.equal(plainSnippet('Use `attempt_log` and _never_ __update__'), 'Use attempt_log and never update');
  assert.equal(plainSnippet('## Scoring\nScores are *final*'), 'Scoring Scores are final');
  assert.equal(plainSnippet('Ticket #42 keeps its hash'), 'Ticket #42 keeps its hash');
});

test('All: sections in order, each cut at 8 with "Show all n", which expands it; messages after', () => {
  assert.equal(PER_SECTION, 8);
  const rows = paletteRows(entries, messages, 'attempt', 'All', new Set());
  assert.deepEqual(rows.map(r => r.section), [...Array(8).fill('Chapters'), 'Chapters', 'Documents', 'Messages']);
  assert.equal(rows[8].name, 'Show all 11', 'not "n more — keep typing to narrow"');
  assert.ok('more' in rows[8] && rows[8].more === 11);
  const open = paletteRows(entries, messages, 'attempt', 'All', new Set(['Chapters']));
  assert.equal(open.filter(r => r.section === 'Chapters').length, 11);
  assert.ok(!open.some(r => 'more' in r));
  // Nothing typed: the long sections wait for a query.
  assert.deepEqual(paletteRows(entries, [], '', 'All', new Set()).map(r => r.section), ['Go to', 'Projects']);
});

test('a kind pill lists only that kind, uncut, even with nothing typed; Messages are the server\'s results', () => {
  assert.deepEqual(KINDS, ['All', 'Chapters', 'Documents', 'Screens', 'Roadmap', 'Tickets', 'Messages', 'Settings']);
  assert.equal(paletteRows(entries, messages, '', 'Chapters', new Set()).length, 11);
  assert.deepEqual(paletteRows(entries, messages, 'acc', 'Settings', new Set()).map(r => r.name), ['Settings · Accounts']);
  assert.deepEqual(paletteRows(entries, messages, 'attempt', 'Messages', new Set()).map(r => r.id), ['Messages:m1']);
  assert.deepEqual(paletteRows(entries, messages, 'attempt', 'Documents', new Set()).map(r => r.name), ['Attempt log spec']);
});

test('Tab and ⇧Tab step through the kind pills, wrapping; the palette wires them', () => {
  assert.equal(stepKind('All', 1), 'Chapters');
  assert.equal(stepKind('All', -1), 'Settings');
  assert.equal(stepKind('Settings', 1), 'All');
  const key = (o: Partial<KeyboardEvent>) => ({ key: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  assert.ok(is('palette.kind', key({})));
  assert.ok(is('palette.kind', key({ shiftKey: true })));
  assert.ok(!is('palette.kind', key({ metaKey: true })));
  const src = fs.readFileSync(path.join(web, 'components', 'Palette.tsx'), 'utf8');
  assert.match(src, /is\('palette\.kind', e\)\) \{ e\.preventDefault\(\); setKind\(k => stepKind\(k, e\.shiftKey \? -1 : 1\)\); \}/);
  assert.match(src, /<Segmented label="Search in" value=\{kind\} onChange=\{setKind\}/);
});

test('D3: no footer hint; the Messages section says "Messages match from 3 characters" while the query is shorter', async () => {
  const { MESSAGES_SHORT, messagesTooShort } = await import('../web/src/paletteModel.ts');
  assert.equal(MESSAGES_SHORT, 'Messages match from 3 characters');
  assert.equal(messagesTooShort('', 'All'), false, 'nothing typed: no Messages section under All');
  assert.equal(messagesTooShort('ab', 'All'), true);
  assert.equal(messagesTooShort(' ab ', 'All'), true);
  assert.equal(messagesTooShort('abc', 'All'), false);
  assert.equal(messagesTooShort('', 'Messages'), true);
  assert.equal(messagesTooShort('abc', 'Messages'), false);
  assert.equal(messagesTooShort('ab', 'Documents'), false);
  const src = fs.readFileSync(path.join(web, 'components', 'Palette.tsx'), 'utf8');
  assert.doesNotMatch(src, /palette-foot/);
  assert.match(src, /if \(short && kind === 'All'\) options\.push\(\{ value: 'Messages:short', label: MESSAGES_SHORT, text: MESSAGES_SHORT, group: 'Messages', disabled: true/);
  assert.match(src, /: kind === 'Messages' && short \? `\$\{MESSAGES_SHORT\}\.`/);
});
