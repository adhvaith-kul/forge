import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelEffortCatalog, codexEffortsFromList } from '../server/orchestrator/modelEfforts.ts';
import { decorateNodes } from '../server/orchestrator/nodeView.ts';

// Shape of codex app-server `model/list` (codex-cli, 2026-10-31), trimmed to the fields read.
const MODEL_LIST = { data: [
  { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', defaultReasoningEffort: 'low',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(reasoningEffort => ({ reasoningEffort, description: '' })) },
  { id: 'gpt-6-sol', model: 'gpt-6-sol', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
  { id: 'gpt-odd', model: 'gpt-odd', defaultReasoningEffort: 'ultra', supportedReasoningEfforts: [] },
] };

test('Codex model/list → reported defaults and supported efforts; values the app does not accept are kept apart, never assumed', () => {
  const rows = codexEffortsFromList(MODEL_LIST);
  assert.deepEqual(rows[0], { model: 'gpt-6.1-sol', defaultEffort: 'low', supported: ['low', 'medium', 'high', 'xhigh', 'max'], other: ['ultra'] });
  assert.equal(rows[2].defaultEffort, null, 'an unknown default value is not mapped to anything');
  assert.deepEqual(codexEffortsFromList({}), []);
  const cat = new ModelEffortCatalog();
  cat.setCodex(rows);
  assert.deepEqual(cat.effortDefault('codex', 'gpt-6.1-sol'), { value: 'low', source: 'codex model/list' });
  assert.deepEqual(cat.effortDefault('codex', 'unknown-model'), { value: null, source: 'not reported' });
  assert.deepEqual(cat.effortDefault('claude_code', 'claude-opus-5-5'), { value: null, source: 'not reported' }, 'Claude Code reports no default');
  const dec = cat.decorate({ provider: 'chatgpt', fetchedAt: '', source: 'provider', models: [{ id: 'gpt-6.1-sol', displayName: 'Sol' }, { id: 'x', displayName: 'X' }] });
  assert.equal(dec.models[0].codexDefaultEffort, 'low'); assert.deepEqual(dec.models[0].codexEfforts?.at(-1), 'max');
  assert.equal(dec.models[1].codexDefaultEffort, undefined);
  const claude = { provider: 'claude-cli' as const, fetchedAt: '', source: 'provider' as const, models: [{ id: 'claude-opus-5-5', displayName: 'Opus' }] };
  assert.equal(cat.decorate(claude), claude, 'other providers are untouched');
});

test('nodes started without an effort get the reported default (never written into effortRequested); set efforts win', () => {
  const cat = new ModelEffortCatalog(); cat.setCodex(codexEffortsFromList(MODEL_LIST));
  const base = { id: 'n', projectId: 'p', rootId: 'n', parentId: null, kind: 'reviewer', harness: 'codex', modelRequested: 'gpt-6.1-sol', modelObserved: null,
    effortRequested: null, effortObserved: null, ticketId: null, meta: {}, stoppedBy: null } as any;
  const deps = { reviews: () => [], outputs: () => [], ticket: () => undefined, stopRequestedBy: () => null, effortDefault: (h: string, m: string | null) => cat.effortDefault(h, m) };
  const [d] = decorateNodes([base], deps);
  assert.deepEqual(d.effortDefault, { value: 'low', source: 'codex model/list' });
  assert.equal(d.effortRequested, null);
  const [set] = decorateNodes([{ ...base, effortRequested: 'high' }], deps);
  assert.equal(set.effortDefault, undefined);
  const [cl] = decorateNodes([{ ...base, harness: 'claude_code', modelRequested: 'claude-sonnet-5-5' }], deps);
  assert.deepEqual(cl.effortDefault, { value: null, source: 'not reported' });
});

test('through the app: GET /providers/chatgpt/models carries Codex defaults (read at startup, no turn)', async () => {
  const { createApp } = await import('../server/app.ts');
  const { FakeProvider } = await import('../server/providers/fake.ts');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-eff-'));
  const gpt = new FakeProvider(() => ({ text: 'ok' }), 'chatgpt');
  (gpt as any).listModels = async () => ({ provider: 'chatgpt', fetchedAt: '', source: 'provider', models: [{ id: 'gpt-6.1-sol', displayName: 'Sol' }] });
  const app = await createApp({ config: { dataDir, port: 0 }, providers: [gpt, new FakeProvider(() => ({ text: 'ok' }), 'claude-cli')], token: 'tok', staticDir: dataDir,
    codexModelList: async () => MODEL_LIST });
  try {
    await new Promise(r => setTimeout(r, 20));
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api/providers/chatgpt/models`, { headers: { 'x-al-token': 'tok', origin: `http://127.0.0.1:${app.http.port}` } });
    const body = await res.json() as any;
    assert.equal(body.models[0].codexDefaultEffort, 'low');
    assert.deepEqual(body.models[0].codexEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  } finally { await app.close(); }
});
