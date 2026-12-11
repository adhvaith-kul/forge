import assert from 'node:assert/strict';
import test from 'node:test';
import { extractJsonObject, familyOfProvider } from '#shared';

test('extractJsonObject reads bare JSON, fenced JSON and JSON inside prose', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('  {"a":{"b":[1,2]}}\n'), { a: { b: [1, 2] } });
  assert.deepEqual(extractJsonObject('Here you go:\n```json\n{"a":"x"}\n```\nDone.'), { a: 'x' });
  assert.deepEqual(extractJsonObject('```\n{"a":true}\n```'), { a: true });
  assert.deepEqual(extractJsonObject('Sure! {"a":2} hope that helps'), { a: 2 });
});

test('extractJsonObject falls back to the whole text and throws on non-JSON', () => {
  assert.deepEqual(extractJsonObject('[1,2]'), [1, 2]);
  assert.throws(() => extractJsonObject('no json here'), SyntaxError);
  assert.throws(() => extractJsonObject('{"a":'), SyntaxError);
});

test('familyOfProvider maps every provider, and OpenRouter follows its model vendor', () => {
  assert.equal(familyOfProvider('claude-acp'), 'claude');
  assert.equal(familyOfProvider('pi-openai'), 'openai');
  assert.equal(familyOfProvider('antigravity-acp'), 'gemini');
  assert.equal(familyOfProvider('opencode-acp'), 'open');
  assert.equal(familyOfProvider('fake'), 'fake');
  assert.equal(familyOfProvider('pi-openrouter'), 'open');
  assert.equal(familyOfProvider('pi-openrouter', ' Anthropic/claude-sonnet-4.6'), 'claude');
  assert.equal(familyOfProvider('pi-openrouter', 'deepseek/deepseek-v3.2'), 'open');
});
