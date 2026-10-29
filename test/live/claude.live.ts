// Live contract test against the owner's real `claude` CLI. Makes ONE tiny model call (haiku).
// Skipped unless AL_LIVE=1. Run: npm run test:live
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCliAdapter } from '../../server/providers/claude-cli/index.ts';
import type { TurnEvent } from '../../server/providers/types.ts';

const live = process.env.AL_LIVE === '1';

test('claude-cli live: status, model list, one haiku turn', { skip: !live && 'set AL_LIVE=1 to run', timeout: 180_000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-live-claude-'));
  const adapter = new ClaudeCliAdapter({ dataDir, bin: process.env.AL_CLAUDE_BIN ?? 'claude' });
  try {
    const status = await adapter.status();
    assert.equal(status.ready, true, status.detail ?? 'not ready');

    const catalog = await adapter.listModels();
    console.log('catalog source:', catalog.source, catalog.models.map((m) => `${m.id}[${m.efforts?.join('/') ?? '?'}]`).join(', '));
    const haiku = catalog.models.find((m) => /haiku/.test(m.id))?.id ?? 'haiku';

    const events: TurnEvent[] = [];
    for await (const e of adapter.runTurn({
      sessionKey: 'live-test', model: haiku, instructions: 'Reply with exactly the word: pong',
      input: [{ role: 'user', text: '[Owner]: ping' }], maxToolRounds: 0,
    })) events.push(e);

    const last = events.at(-1)!;
    console.log(JSON.stringify(events.filter((e) => e.type !== 'text'), null, 1));
    assert.equal(last.type, 'done', JSON.stringify(last));
    assert.match((last as { text: string }).text, /pong/i);
    assert.ok(events.some((e) => e.type === 'model'), 'model reported');
    assert.ok(events.some((e) => e.type === 'usage'), 'usage measured');
    assert.ok(events.some((e) => e.type === 'session'), 'session id');
    assert.ok(!events.some((e) => e.type === 'error'));
  } finally {
    await adapter.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
