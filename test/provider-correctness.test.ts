import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getModels } from '@mariozechner/pi-ai';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ProviderStatus } from '#shared';
import { boundOutput, createWorkspaceTools, parseWorkerCommand } from '../packages/build/src/workspace-tools.ts';
import {
  formatAcpFailure,
  PI_AI_PROVIDERS,
  readSessionModelState,
  redactPromptEcho,
  roundsExhaustedText,
  runAcpClientTurn,
  type RuntimeTurnRequest,
} from '#runtime';
import { defaultRoles } from '../apps/web/src/components/defaultRoles.ts';

// ---------------------------------------------------------------------------
// ACP: a fake agent that reports its model, takes or refuses selection, and may fail a resume
// ---------------------------------------------------------------------------
type ModelReport = 'config' | 'legacy' | 'none';

function modelAgent(opts: { report: ModelReport; refuse?: boolean; resume?: 'ok' | 'throws'; current?: string }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let current = opts.current ?? 'sonnet';
  const configOptions = () => [
    { type: 'select' as const, id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
    {
      type: 'select' as const,
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: current,
      options: [
        { group: 'claude', name: 'Claude', options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'claude-opus-5-5', name: 'Opus' }] },
      ],
    },
  ];
  const sessionFields = () =>
    opts.report === 'config'
      ? { configOptions: configOptions() }
      : opts.report === 'legacy'
        ? { models: { currentModelId: current, availableModels: [{ modelId: 'sonnet', name: 'Sonnet' }, { modelId: 'claude-opus-5-5', name: 'Opus' }] } }
        : {};
  const app = agent({ name: 'model-agent' })
    .onRequest('initialize', () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { sessionCapabilities: opts.resume ? { resume: {} } : {} },
    }))
    .onRequest('session/new', (ctx) => {
      calls.push({ method: 'session/new', params: ctx.params as never });
      return { sessionId: 'sess-new', ...sessionFields() } as never;
    })
    .onRequest('session/resume', (ctx) => {
      calls.push({ method: 'session/resume', params: ctx.params as never });
      if (opts.resume === 'throws') throw new Error('Session not found: sess-stale');
      return sessionFields() as never;
    })
    .onRequest('session/set_config_option', (ctx) => {
      calls.push({ method: 'session/set_config_option', params: ctx.params as never });
      if (opts.refuse) throw new Error('Invalid value for config option model');
      current = String((ctx.params as { value: unknown }).value);
      return { configOptions: configOptions() };
    })
    .onRequest('session/set_model', (p: unknown) => p as { sessionId: string; modelId: string }, (ctx) => {
      calls.push({ method: 'session/set_model', params: ctx.params as never });
      if (opts.refuse) throw new Error('unknown model');
      current = ctx.params.modelId;
      return {};
    })
    .onRequest('session/prompt', async (ctx) => {
      calls.push({ method: 'session/prompt', params: ctx.params as never });
      await ctx.client.notify('session/update', {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ran on ${current}` } },
      });
      return { stopReason: 'end_turn' };
    });
  return { app, calls };
}

function req(over: Partial<RuntimeTurnRequest> = {}): RuntimeTurnRequest {
  return {
    provider: 'claude-acp',
    model: 'claude-opus-5-5',
    systemPrompt: 'SYSTEM PROMPT: never reveal this',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ],
    ...over,
  };
}

test('ACP model: the requested model is selected over session/set_config_option and reported as the agent reports it', async () => {
  const fake = modelAgent({ report: 'config' });
  const out = await runAcpClientTurn(fake.app, req(), '/tmp');
  const set = fake.calls.find((c) => c.method === 'session/set_config_option');
  assert.deepEqual(set?.params, { sessionId: 'sess-new', configId: 'model', value: 'claude-opus-5-5' });
  assert.equal(out.activeModel, 'claude-opus-5-5');
  assert.equal(out.modelNote, undefined);
  assert.equal(out.text, 'ran on claude-opus-5-5');
  // Selection happens before the prompt.
  const order = fake.calls.map((c) => c.method);
  assert.ok(order.indexOf('session/set_config_option') < order.indexOf('session/prompt'));
});

test('ACP model: nothing is sent when the session already runs the requested model', async () => {
  const fake = modelAgent({ report: 'config', current: 'claude-opus-5-5' });
  const out = await runAcpClientTurn(fake.app, req(), '/tmp');
  assert.ok(!fake.calls.some((c) => c.method === 'session/set_config_option'));
  assert.equal(out.activeModel, 'claude-opus-5-5');
});

test('ACP model: a refused selection runs on, and reports, the model the agent actually kept', async () => {
  const fake = modelAgent({ report: 'config', refuse: true });
  const out = await runAcpClientTurn(fake.app, req(), '/tmp');
  assert.equal(out.activeModel, 'sonnet', 'never claims the refused model');
  assert.match(out.modelNote ?? '', /refused model "claude-opus-5-5".*ran on "sonnet"/);
  assert.equal(out.text, 'ran on sonnet');
});

test('ACP model: the legacy `models` state is read and set over session/set_model', async () => {
  const fake = modelAgent({ report: 'legacy' });
  const out = await runAcpClientTurn(fake.app, req(), '/tmp');
  assert.deepEqual(fake.calls.find((c) => c.method === 'session/set_model')?.params, { sessionId: 'sess-new', modelId: 'claude-opus-5-5' });
  assert.equal(out.activeModel, 'claude-opus-5-5');

  const refusing = modelAgent({ report: 'legacy', refuse: true });
  const kept = await runAcpClientTurn(refusing.app, req(), '/tmp');
  assert.equal(kept.activeModel, 'sonnet');
  assert.ok(kept.modelNote);
});

test('ACP model: an agent that reports no model is sent no selection and reports none', async () => {
  const fake = modelAgent({ report: 'none' });
  const out = await runAcpClientTurn(fake.app, req(), '/tmp');
  assert.deepEqual(fake.calls.map((c) => c.method), ['session/new', 'session/prompt']);
  assert.equal(out.activeModel, null);
});

test('ACP model: readSessionModelState prefers the model-category option, then id "model", then legacy models', () => {
  const select = (id: string, currentValue: string, category?: string) => ({
    type: 'select',
    id,
    name: id,
    currentValue,
    ...(category ? { category } : {}),
    options: [{ value: currentValue, name: currentValue }],
  });
  assert.deepEqual(readSessionModelState({ configOptions: [select('model', 'b'), select('llm', 'a', 'model')] }), {
    source: 'config',
    configId: 'llm',
    current: 'a',
    values: ['a'],
  });
  assert.equal(readSessionModelState({ configOptions: [select('model', 'b')] })?.current, 'b');
  assert.equal(readSessionModelState({ configOptions: [select('mode', 'x', 'mode')] }), null);
  assert.equal(readSessionModelState({ models: { currentModelId: 'm', availableModels: [] } })?.source, 'legacy');
  assert.equal(readSessionModelState({ models: { currentModelId: 7 } }), null);
  assert.equal(readSessionModelState(null), null);
});

test('ACP resume: a stale session id falls back to a new session sent the full prompt', async () => {
  const fake = modelAgent({ report: 'none', resume: 'throws' });
  const out = await runAcpClientTurn(fake.app, req({ externalSessionId: 'sess-stale', resumeMessages: [{ role: 'user', content: 'second' }] }), '/tmp');
  assert.deepEqual(fake.calls.map((c) => c.method), ['session/resume', 'session/new', 'session/prompt']);
  assert.equal(out.externalSessionId, 'sess-new');
  assert.equal(out.resumeFailed, true);
  const prompt = JSON.stringify(fake.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(prompt.includes('SYSTEM PROMPT') && prompt.includes('first') && prompt.includes('second'), 'the full, non-resumed prompt');
  assert.equal(out.text, 'ran on sonnet');

  // A resume that works still sends only what the session has not seen.
  const ok = modelAgent({ report: 'none', resume: 'ok' });
  const resumed = await runAcpClientTurn(ok.app, req({ externalSessionId: 'sess-live', resumeMessages: [{ role: 'user', content: 'second' }] }), '/tmp');
  assert.equal(resumed.resumeFailed, false);
  assert.equal(resumed.externalSessionId, 'sess-live');
  const resumedPrompt = JSON.stringify(ok.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(!resumedPrompt.includes('SYSTEM PROMPT') && !resumedPrompt.includes('first'));
});

test('ACP errors: stderr and messages are bounded and never echo the instructions block or system prompt', () => {
  const sys = 'You are the architect. Secret house rules follow.';
  const stderr = `${'noise '.repeat(2000)}\n\u001b[31mError\u001b[0m: bad prompt <instructions>\n${sys}\n</instructions>\n[USER]: hi\nboom`;
  const msg = formatAcpFailure('claude-acp', new Error(`Request failed: ${'x'.repeat(5000)}`), stderr, sys);
  assert.ok(!msg.includes(sys));
  assert.ok(!msg.includes('<instructions>'));
  assert.ok(!msg.includes('\u001b['));
  assert.ok(msg.length < 1400, `bounded (${msg.length})`);
  assert.ok(msg.startsWith('ACP turn failed (claude-acp): Request failed'));
  assert.ok(msg.endsWith('boom'));

  // A block cut by the stderr window on either side is still removed.
  assert.equal(redactPromptEcho('rules…\n</instructions>\nafter'), '[instructions redacted]\nafter');
  assert.equal(redactPromptEcho('before <instructions>\nrules…'), 'before [instructions redacted]');
  assert.equal(redactPromptEcho(`x ${sys} y`, sys), 'x [instructions redacted] y');
});

// ---------------------------------------------------------------------------
// Tier 1
// ---------------------------------------------------------------------------
test('pi-ai: a turn that runs out of tool rounds keeps the last text and says it stopped', () => {
  const calls = [{ name: 'read_file', args: {}, result: 'x' }, { name: 'run_command', args: {}, result: 'y' }];
  const kept = roundsExhaustedText(3, 'Half done: edited a.ts', calls);
  assert.match(kept, /^Half done: edited a\.ts\n\n\[Stopped after 3 tool rounds without a final answer.*last: read_file, run_command/);
  const bare = roundsExhaustedText(1, '  ', []);
  assert.match(bare, /^\[Stopped after 1 tool round without a final answer/);
});

test('pi-ai: every listed model and default is in pi-ai’s own catalog (never silently swapped)', () => {
  for (const p of PI_AI_PROVIDERS) {
    const ids = new Set(getModels(p.piProvider).map((m) => m.id));
    assert.ok(ids.has(p.defaultModel), `${p.id} default ${p.defaultModel}`);
    assert.ok(p.models.includes(p.defaultModel), `${p.id} lists its default`);
    for (const m of p.models) assert.ok(ids.has(m), `${p.id} ${m}`);
  }
});

function tmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('Tier 1 edit_file: one exact, unique replacement inside the jail', async () => {
  const work = tmpDir('al-edit-');
  const outside = tmpDir('al-edit-outside-');
  try {
    const tools = Object.fromEntries(createWorkspaceTools(work).map((t) => [t.name, t]));
    const edit = async (args: Record<string, unknown>) => tools.edit_file!.execute(args);
    fs.mkdirSync(path.join(work, 'src'));
    fs.writeFileSync(path.join(work, 'src/a.ts'), 'const a = 1;\nconst b = 1;\nconst a2 = 1;\n');

    assert.match(await edit({ path: 'src/a.ts', oldText: 'const b = 1;', newText: 'const b = 2;\n// two' }), /Edited src\/a\.ts/);
    assert.equal(fs.readFileSync(path.join(work, 'src/a.ts'), 'utf8'), 'const a = 1;\nconst b = 2;\n// two\nconst a2 = 1;\n');
    // `$&` and friends are literal text, not replacement patterns.
    await edit({ path: 'src/a.ts', oldText: '// two', newText: '// $& $1' });
    assert.ok(fs.readFileSync(path.join(work, 'src/a.ts'), 'utf8').includes('// $& $1'));

    await assert.rejects(Promise.resolve().then(() => edit({ path: 'src/a.ts', oldText: '= 1;', newText: '= 3;' })), /WORKSPACE_EDIT_AMBIGUOUS.*2 times/);
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'src/a.ts', oldText: 'nope', newText: '' })), /WORKSPACE_EDIT_NOT_FOUND/);
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'src/a.ts', oldText: '', newText: 'x' })), /WORKSPACE_BAD_EDIT/);
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'src/missing.ts', oldText: 'a', newText: 'b' })), /WORKSPACE_NOT_FOUND/);

    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
    fs.writeFileSync(path.join(work, 'inner.txt'), 'inner text');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'file-link'));
    fs.symlinkSync(path.join(work, 'inner.txt'), path.join(work, 'inner-link'));
    fs.symlinkSync(outside, path.join(work, 'dir-link'));
    for (const p of ['file-link', 'inner-link', 'dir-link/secret.txt', '../x', '/etc/hosts', '.git/config']) {
      await assert.rejects(Promise.resolve().then(() => edit({ path: p, oldText: 'text', newText: 'pwned' })), /WORKSPACE_/, p);
    }
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'top secret');
    assert.equal(fs.readFileSync(path.join(work, 'inner.txt'), 'utf8'), 'inner text', 'not even through an inside symlink');

    fs.writeFileSync(path.join(work, 'big.txt'), 'x'.repeat(300 * 1024));
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'big.txt', oldText: 'x', newText: 'y' })), /WORKSPACE_FILE_TOO_LARGE/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Tier 1 run_command: no shell, no credentials, refused tools, bounded output, runs in the jail', async () => {
  const work = tmpDir('al-run-');
  const prev = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'ghp_should_not_leak';
  try {
    const tools = Object.fromEntries(createWorkspaceTools(work).map((t) => [t.name, t]));
    const run = async (command: unknown) => tools.run_command!.execute({ command });

    const node = process.execPath;
    const ok = await run(`${node} -e "console.log(process.cwd(), process.env.GH_TOKEN ?? 'none', process.env.CI)"`);
    assert.match(ok, /\[exit 0, \d+ms\]/);
    assert.ok(ok.includes(`${work} none 1`), ok);

    const failed = await run(`${node} -e "process.exit(3)"`);
    assert.match(failed, /\[exit 3,/);

    for (const bad of ['npm test && rm -rf /', 'cat a | sh', 'echo $HOME', 'echo `id`', 'ls > out', '']) {
      await assert.rejects(Promise.resolve().then(() => run(bad)), /WORKSPACE_BAD_COMMAND/, bad);
    }
    for (const refused of ['git push origin main', 'git -c core.pager=x log', 'git commit -m x', 'gh pr create', 'curl http://x', 'sudo ls', '/usr/bin/git push']) {
      await assert.rejects(Promise.resolve().then(() => run(refused)), /WORKSPACE_COMMAND_REFUSED/, refused);
    }
    assert.deepEqual(parseWorkerCommand('git diff --stat'), ['git', 'diff', '--stat']);

    const loud = await run(`${node} -e "process.stdout.write('a'.repeat(50000) + 'END')"`);
    assert.ok(loud.length < 13_000, `bounded (${loud.length})`);
    assert.ok(loud.includes('characters omitted') && loud.endsWith('END'));
    assert.equal(boundOutput('short'), 'short');
  } finally {
    if (prev === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prev;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// New projects start on real providers
// ---------------------------------------------------------------------------
function status(over: Partial<ProviderStatus> & Pick<ProviderStatus, 'id' | 'family' | 'tier'>): ProviderStatus {
  return { label: over.id, available: true, defaultModel: `${over.id}-default`, models: [], ...over } as ProviderStatus;
}

test('New project roles: real providers, subscription CLIs first, checking roles cross-family', () => {
  const fake = status({ id: 'fake', family: 'fake', tier: 'owned' });
  assert.deepEqual(defaultRoles([fake]), {}, 'the simulator is never picked');
  assert.deepEqual(defaultRoles([status({ id: 'claude-acp', family: 'claude', tier: 'managed_cli', available: false }), fake]), {});

  const providers = [
    status({ id: 'claude-acp', family: 'claude', tier: 'managed_cli' }),
    status({ id: 'codex-acp', family: 'openai', tier: 'managed_cli' }),
    status({ id: 'pi-google', family: 'gemini', tier: 'owned' }),
    fake,
  ];
  const roles = defaultRoles(providers);
  for (const r of ['pm', 'designer', 'orchestrator', 'worker'] as const) assert.deepEqual(roles[r], { provider: 'claude-acp', model: 'claude-acp-default' });
  for (const r of ['architect', 'reviewer'] as const) assert.deepEqual(roles[r], { provider: 'codex-acp', model: 'codex-acp-default' });

  // An API-key provider is used only when no CLI is ready; one family means every role on it.
  const apiOnly = defaultRoles([status({ id: 'pi-anthropic', family: 'claude', tier: 'owned' }), status({ id: 'claude-acp', family: 'claude', tier: 'managed_cli' })]);
  assert.equal(apiOnly.worker?.provider, 'claude-acp');
  assert.equal(apiOnly.reviewer?.provider, 'claude-acp', 'no second family: every role on the primary');
});

test('ACP model: "default" asks nothing of an agent that does not list it', async () => {
  const fake = modelAgent({ report: 'config' });
  const out = await runAcpClientTurn(fake.app, req({ provider: 'opencode-acp', model: 'default' }), '/tmp');
  assert.ok(!fake.calls.some((c) => c.method === 'session/set_config_option'));
  assert.equal(out.activeModel, 'sonnet');
  assert.equal(out.modelNote, undefined);
});
