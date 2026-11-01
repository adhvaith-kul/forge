// Starter prompts (docs/DESIGN.md → Starters): fixed templates per stage; picking one fills the composer, never sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTERS } from '../web/src/starters.ts';
import fs from 'node:fs';

test('every stage with a chat has three fixed starters, none addressing a participant by name', () => {
  for (const stage of ['define', 'design', 'plan', 'build'] as const) {
    assert.equal(STARTERS[stage].length, 3);
    for (const t of STARTERS[stage]) assert.ok(!t.includes('@'), `${stage}: "${t}" must not address anyone (the To: line decides)`);
  }
});

test('a starter only fills the composer: the chips never call a send API', () => {
  const src = fs.readFileSync(new URL('../web/src/components/Starters.tsx', import.meta.url), 'utf8');
  assert.ok(!/api\.|sendMessage|ctoSend/.test(src));
  const store = fs.readFileSync(new URL('../web/src/store.ts', import.meta.url), 'utf8');
  assert.match(store, /export function prefillComposer\(text: string\) \{ setState\(\{ composerPrefill:/);
});
