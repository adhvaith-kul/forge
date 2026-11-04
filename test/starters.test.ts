// Starter prompts (docs/DESIGN.md → Starters): fixed prompts per stage; a complete prompt is sent on click (ChatGPT's
// suggestions), a template with a blank fills the composer. Which one is the starter's own field, never guessed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTERS, starterLabel } from '../web/src/starters.ts';
import fs from 'node:fs';

const read = (f: string) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');

test('every stage with a chat has three fixed starters, none addressing a participant by name', () => {
  for (const stage of ['define', 'design', 'plan', 'build'] as const) {
    assert.equal(STARTERS[stage].length, 3);
    for (const s of STARTERS[stage]) assert.ok(!s.text.includes('@') && !s.text.startsWith('/'), `${stage}: "${s.text}" must not address anyone or be a command (the To: line decides)`);
  }
});

test('each starter says what a click does: complete prompts send, a template with a blank fills the box (shown with …)', () => {
  const all = Object.values(STARTERS).flat();
  for (const s of all) assert.ok(s.on === 'send' || s.on === 'fill');
  const template = STARTERS.define.find(s => s.on === 'fill');
  assert.equal(template?.text, 'Draft a one-page spec for ');
  assert.equal(starterLabel(template!), 'Draft a one-page spec for …');
  assert.equal(starterLabel(STARTERS.define[1]), 'What are the riskiest assumptions in this idea?');
  assert.equal(all.filter(s => s.on === 'fill').length, 1, 'only the template with a blank fills the box');
});

test('a starter is sent through the chat\'s own box (its To: line) or the CTO\'s send; a template only fills', () => {
  const chips = read('components/Starters.tsx');
  assert.ok(!/api\.|sendMessage|ctoSend/.test(chips), 'the chips call back; they never send by themselves');
  assert.match(chips, /s\.on === 'send' \? onSend\(s\.text\) : onFill\(s\.text\)/);
  const store = read('store.ts');
  assert.match(store, /export function sendStarter\(text: string\) \{ setState\(\{ composerPrefill: \{ id: \+\+prefillSeq, text, send: true \} \}\); \}/);
  assert.match(read('components/Composer.tsx'), /if \(prefill\.send\) \{[^]*?sendMessage\(prefill\.text, \{ targets: picked \?\? undefined \}\)/);
  assert.match(read('components/RoomConversation.tsx'), /<StarterChips stage=\{room\.stage\} onSend=\{sendStarter\} onFill=\{prefillComposer\} \/>/);
  assert.match(read('components/build/Cto.tsx'), /<StarterChips stage="build" onSend=\{t => void send\(t\)\}/);
});
