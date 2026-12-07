import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxText, fauxToolCall, getApiProvider, getModels, registerApiProvider, registerFauxProvider } from '@mariozechner/pi-ai';
import { agent, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { ProviderStatus } from '#shared';
import { boundOutput, createWorkspaceTools, parseWorkerCommand } from '../packages/build/src/workspace-tools.ts';
import {
  AcpRuntime,
  FakeRuntime,
  formatAcpFailure,
  PiAiRuntime,
  resolvePiModel,
  type AcpDriverSpec,
  PI_AI_PROVIDERS,
  readSessionModelState,
  redactPromptEcho,
  roundsExhaustedText,
  runAcpClientTurn,
  type RuntimeTurnRequest,
} from '#runtime';
import { defaultRoles, effectiveFamily } from '../apps/web/src/components/defaultRoles.ts';

// ---------------------------------------------------------------------------
// ACP: a fake agent that reports its model, takes or refuses selection, and may fail a resume
// ---------------------------------------------------------------------------
type ModelReport = 'config' | 'legacy' | 'none';

function modelAgent(opts: {
  report: ModelReport;
  refuse?: boolean;
  /** The error a refused selection throws. */
  refuseMessage?: string;
  resume?: 'ok' | 'throws';
  /** `session/resume` streams stray output before it answers (or fails). */
  resumeNoise?: boolean;
  current?: string;
  /** `session/set_config_option` answers without the model option. */
  setAnswerOmitsModel?: boolean;
  /** During the prompt, the agent reports its model options over `config_option_update`. */
  reportDuringPrompt?: boolean;
}) {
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
    .onRequest('session/resume', async (ctx) => {
      calls.push({ method: 'session/resume', params: ctx.params as never });
      if (opts.resumeNoise) {
        const sessionId = (ctx.params as { sessionId: string }).sessionId;
        await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE OUTPUT ' } } });
        await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'stale-1', title: 'stale_tool', status: 'completed' } });
      }
      if (opts.resume === 'throws') throw new Error('Session not found: sess-stale');
      return sessionFields() as never;
    })
    .onRequest('session/set_config_option', (ctx) => {
      calls.push({ method: 'session/set_config_option', params: ctx.params as never });
      if (opts.refuse) throw opts.refuseMessage ? new RequestError(-32602, opts.refuseMessage) : new Error('Invalid value for config option model');
      current = String((ctx.params as { value: unknown }).value);
      return { configOptions: opts.setAnswerOmitsModel ? configOptions().slice(0, 1) : configOptions() };
    })
    .onRequest('session/set_model', (p: unknown) => p as { sessionId: string; modelId: string }, (ctx) => {
      calls.push({ method: 'session/set_model', params: ctx.params as never });
      if (opts.refuse) throw new Error('unknown model');
      current = ctx.params.modelId;
      return {};
    })
    .onRequest('session/prompt', async (ctx) => {
      calls.push({ method: 'session/prompt', params: ctx.params as never });
      if (opts.reportDuringPrompt) {
        await ctx.client.notify('session/update', {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: configOptions() },
        });
      }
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
  assert.equal(out.modelNote, 'The agent did not report which model it runs; "claude-opus-5-5" was asked for and is unconfirmed.');
  const bare = await runAcpClientTurn(modelAgent({ report: 'none' }).app, req({ model: 'default' }), '/tmp');
  assert.equal(bare.modelNote, 'The agent did not report which model it runs.');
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

// ---------------------------------------------------------------------------
// Review findings: ACP start/stop, output gating, scrubbing, honest model notes
// ---------------------------------------------------------------------------
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function testDriver(resolveCommand: AcpDriverSpec['resolveCommand']): AcpDriverSpec {
  return { id: 'claude-acp', label: 'Test agent', family: 'claude', defaultModel: 'sonnet', models: ['sonnet'], resolveCommand };
}

test('ACP start: a cancel during command discovery never spawns the agent', async () => {
  const dir = tmpDir('al-acp-start-');
  try {
    const marker = path.join(dir, 'spawned');
    const lookup = deferred<{ bin: string; args: string[] }>();
    const runtime = new AcpRuntime([testDriver(() => lookup.promise)]);
    const ac = new AbortController();
    const turn = runtime.runTurn(req({ signal: ac.signal, cwd: dir }));
    ac.abort();
    lookup.resolve({ bin: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`] });
    await assert.rejects(turn, /ACP_ABORTED|aborted before start/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(marker), false, 'no child was started');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP stop: an aborted turn settles only after the agent process has exited', async () => {
  const dir = tmpDir('al-acp-stop-');
  try {
    const pidFile = path.join(dir, 'pid');
    const exitedFile = path.join(dir, 'exited');
    // Takes SIGTERM slowly (300ms of cleanup, well inside the 2s grace) and never answers ACP.
    const script = [
      `const fs = require('fs');`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(exitedFile)}, 'x'); process.exit(0); }, 300));`,
      `process.stdin.resume();`,
    ].join('\n');
    const runtime = new AcpRuntime([testDriver(async () => ({ bin: process.execPath, args: ['-e', script] }))]);
    const ac = new AbortController();
    const turn = runtime.runTurn(req({ signal: ac.signal, cwd: dir }));
    const started = Date.now();
    while (!fs.existsSync(pidFile) && Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(pidFile), 'the agent started');
    ac.abort();
    await assert.rejects(turn, /aborted/);
    // Checked synchronously at settle time: the child finished its SIGTERM cleanup and is gone.
    assert.ok(fs.existsSync(exitedFile), 'the turn waited for the child to exit');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP stop: open tool calls end as cancelled within abort(), and nothing the agent sends after it is reported', async () => {
  const dir = tmpDir('al-acp-abort-');
  try {
    // A raw ndjson ACP agent: opens a tool call and holds the turn; on SIGTERM it still streams text and an end.
    const script = [
      `const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');`,
      `const update = (u) => send({ method: 'session/update', params: { sessionId: 's1', update: u } });`,
      `require('readline').createInterface({ input: process.stdin }).on('line', (line) => {`,
      `  const m = JSON.parse(line);`,
      `  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: ${PROTOCOL_VERSION}, agentCapabilities: {} } });`,
      `  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });`,
      `  else if (m.method === 'session/prompt') {`,
      `    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit', kind: 'edit', status: 'in_progress' });`,
      `    process.on('SIGTERM', () => {`,
      `      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } });`,
      `      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });`,
      `      setTimeout(() => process.exit(0), 200);`,
      `    });`,
      `  }`,
      `});`,
    ].join('\n');
    const runtime = new AcpRuntime([testDriver(async () => ({ bin: process.execPath, args: ['-e', script] }))]);
    const ac = new AbortController();
    const events: string[] = [];
    const deltas: string[] = [];
    const turn = runtime.runTurn(
      req({ signal: ac.signal, cwd: dir, onToolEvent: (e) => events.push(`${e.phase}:${e.id}:${e.status ?? ''}`), onTextDelta: (d) => deltas.push(d) }),
    );
    const started = Date.now();
    while (events.length === 0 && Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(events, ['start:t1:']);
    ac.abort();
    // Synchronously: a caller that closes its log right after abort() still sees the end.
    assert.deepEqual(events, ['start:t1:', 'end:t1:cancelled']);
    await assert.rejects(turn, /aborted/);
    assert.deepEqual(events, ['start:t1:', 'end:t1:cancelled'], 'the late end is not reported');
    assert.deepEqual(deltas, [], 'the late text is not reported');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fake runtime: a live tool call that throws still ends (failed), and the error reaches the caller', async () => {
  const events: string[] = [];
  const fake = new FakeRuntime(undefined, true);
  const failing = { name: 'context_query', description: 'q', parameters: {}, execute: async () => { throw new Error('db gone'); } };
  await assert.rejects(
    fake.runTurn(req({ provider: 'fake' as never, tools: [failing] as never, onToolEvent: (e) => events.push(`${e.phase}:${e.status ?? ''}`) })),
    /db gone/,
  );
  assert.deepEqual(events, ['start:', 'end:failed']);
});

test('ACP resume: output streamed by a resume that then fails is dropped before the fresh session runs', async () => {
  const fake = modelAgent({ report: 'none', resume: 'throws', resumeNoise: true });
  const deltas: string[] = [];
  const tools: string[] = [];
  const out = await runAcpClientTurn(
    fake.app,
    req({ externalSessionId: 'sess-stale', onTextDelta: (d) => deltas.push(d), onToolEvent: (e) => tools.push(`${e.phase}:${e.name}`) }),
    '/tmp',
  );
  assert.deepEqual(fake.calls.map((c) => c.method), ['session/resume', 'session/new', 'session/prompt']);
  assert.equal(out.text, 'ran on sonnet');
  assert.deepEqual(deltas, ['ran on sonnet']);
  assert.deepEqual(tools, []);
  assert.deepEqual(out.toolCalls, []);

  // A resume that succeeds is gated the same way: only what `session/prompt` streams counts.
  const ok = modelAgent({ report: 'none', resume: 'ok', resumeNoise: true });
  const resumed = await runAcpClientTurn(ok.app, req({ externalSessionId: 'sess-live' }), '/tmp');
  assert.equal(resumed.text, 'ran on sonnet');
  assert.deepEqual(resumed.toolCalls, []);
});

test('ACP scrubbing: a short system prompt is redacted, and a refusal note carries no ANSI or prompt echo', async () => {
  assert.equal(redactPromptEcho('echo: Be terse. done', 'Be terse.'), 'echo: [instructions redacted] done');
  assert.equal(redactPromptEcho('echo: hi there', '  hi  '), 'echo: [instructions redacted] there', 'trimmed too');
  assert.equal(redactPromptEcho('nothing to hide', '   '), 'nothing to hide', 'a blank prompt redacts nothing');
  assert.ok(!formatAcpFailure('claude-acp', new Error('bad: Be terse.'), '', 'Be terse.').includes('Be terse.'));

  const sys = 'Be terse.';
  const fake = modelAgent({ report: 'config', refuse: true, refuseMessage: `\u001b[31mInvalid model\u001b[0m for prompt: ${sys}` });
  const out = await runAcpClientTurn(fake.app, req({ systemPrompt: sys }), '/tmp');
  assert.ok(out.modelNote);
  assert.ok(!out.modelNote.includes('\u001b['), out.modelNote);
  assert.ok(!out.modelNote.includes(sys), out.modelNote);
  assert.match(out.modelNote, /refused model "claude-opus-5-5" \(Invalid model for prompt: \[instructions redacted\]\); the turn ran on "sonnet"/);
});

test('ACP model: a selection the agent accepts without reporting the model is unconfirmed until it does', async () => {
  const silent = modelAgent({ report: 'config', setAnswerOmitsModel: true });
  const out = await runAcpClientTurn(silent.app, req(), '/tmp');
  assert.equal(out.activeModel, null, 'never claims an unconfirmed model');
  assert.match(out.modelNote ?? '', /accepted model "claude-opus-5-5" but did not report the model it runs; it is unconfirmed/);

  // A later `config_option_update` that reports the model confirms it, and the note goes away.
  const later = modelAgent({ report: 'config', setAnswerOmitsModel: true, reportDuringPrompt: true });
  const confirmed = await runAcpClientTurn(later.app, req(), '/tmp');
  assert.equal(confirmed.activeModel, 'claude-opus-5-5');
  assert.equal(confirmed.modelNote, undefined);
});

// ---------------------------------------------------------------------------
// Review findings: edit_file and run_command
// ---------------------------------------------------------------------------
test('Tier 1 edit_file: overlapping matches are ambiguous; invalid UTF-8 is refused; hard links and BOMs survive', async () => {
  const work = tmpDir('al-edit2-');
  const outside = tmpDir('al-edit2-outside-');
  try {
    const tools = Object.fromEntries(createWorkspaceTools(work).map((t) => [t.name, t]));
    const edit = async (args: Record<string, unknown>) => tools.edit_file!.execute(args);

    fs.writeFileSync(path.join(work, 'aaa.txt'), 'aaa');
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'aaa.txt', oldText: 'aa', newText: 'b' })), /WORKSPACE_EDIT_AMBIGUOUS/);
    assert.equal(fs.readFileSync(path.join(work, 'aaa.txt'), 'utf8'), 'aaa');

    const binary = Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff, 0xfe, 0x0a]); // "const " + invalid bytes
    fs.writeFileSync(path.join(work, 'bin.dat'), binary);
    await assert.rejects(Promise.resolve().then(() => edit({ path: 'bin.dat', oldText: 'const', newText: 'let' })), /WORKSPACE_NOT_TEXT/);
    assert.deepEqual(fs.readFileSync(path.join(work, 'bin.dat')), binary, 'bytes untouched');

    // A hard link to a file outside the jail: the edit replaces the worktree's entry, never the shared inode.
    fs.writeFileSync(path.join(outside, 'shared.txt'), 'shared value');
    fs.linkSync(path.join(outside, 'shared.txt'), path.join(work, 'linked.txt'));
    fs.chmodSync(path.join(work, 'linked.txt'), 0o640);
    await edit({ path: 'linked.txt', oldText: 'value', newText: 'edited' });
    assert.equal(fs.readFileSync(path.join(work, 'linked.txt'), 'utf8'), 'shared edited');
    assert.equal(fs.readFileSync(path.join(outside, 'shared.txt'), 'utf8'), 'shared value');
    assert.equal(fs.statSync(path.join(work, 'linked.txt')).mode & 0o777, 0o640, 'permission bits kept');

    fs.writeFileSync(path.join(work, 'bom.txt'), '﻿hello');
    await edit({ path: 'bom.txt', oldText: 'hello', newText: 'bye' });
    assert.deepEqual([...fs.readFileSync(path.join(work, 'bom.txt'))].slice(0, 3), [0xef, 0xbb, 0xbf]);
    assert.ok(!fs.readdirSync(work).some((f) => f.endsWith('.tmp')), 'no temporary file left behind');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

test('Tier 1 run_command: a timeout kills the whole process group and says it timed out', async () => {
  const work = tmpDir('al-run-group-');
  try {
    // Starts a background grandchild in the same process group, records its pid, then never exits.
    fs.writeFileSync(
      path.join(work, 'spawner.js'),
      [
        `const { spawn } = require('child_process');`,
        `const fs = require('fs');`,
        `const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `fs.writeFileSync('grandchild.pid', String(g.pid));`,
        `console.log('started');`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );
    const tools = Object.fromEntries(createWorkspaceTools(work, { commandTimeoutMs: 700 }).map((t) => [t.name, t]));
    const out = await tools.run_command!.execute({ command: `${process.execPath} spawner.js` });
    assert.match(out, /\[timed out after 0\.7s; its processes were killed, \d+ms\]/);
    assert.ok(out.includes('started'), out);
    const grandchild = Number(fs.readFileSync(path.join(work, 'grandchild.pid'), 'utf8'));
    assert.ok(await waitGone(grandchild, 3_000), 'the background grandchild did not outlive the timeout');

    // A command that exits on its own is not reported as timed out, and what it left running is ended too.
    fs.writeFileSync(
      path.join(work, 'leaver.js'),
      [
        `const { spawn } = require('child_process');`,
        `const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `require('fs').writeFileSync('left.pid', String(g.pid));`,
        `process.exit(0);`,
      ].join('\n'),
    );
    const quick = await tools.run_command!.execute({ command: `${process.execPath} leaver.js` });
    assert.match(quick, /\[exit 0, \d+ms\]/);
    assert.ok(await waitGone(Number(fs.readFileSync(path.join(work, 'left.pid'), 'utf8')), 3_000));

    // The echoed command is bounded; a missing executable says it failed to start.
    const long = await tools.run_command!.execute({ command: `${process.execPath} -e 1 ${'x'.repeat(500)}` });
    assert.ok(long.split('\n')[0]!.length <= 2 + 200 + 1, long.split('\n')[0]);
    const missing = await tools.run_command!.execute({ command: 'al-no-such-binary-xyz' });
    assert.match(missing, /\[failed to start: .*ENOENT/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Review findings: OpenRouter's effective family, pi-ai round exhaustion
// ---------------------------------------------------------------------------
test('New project roles: OpenRouter counts as the family of its default model', () => {
  const claude = status({ id: 'claude-acp', family: 'claude', tier: 'managed_cli' });
  const routerClaude = status({ id: 'pi-openrouter', family: 'open', tier: 'owned', defaultModel: 'anthropic/claude-sonnet-4.6' });
  assert.equal(effectiveFamily(routerClaude), 'claude');
  assert.equal(effectiveFamily({ ...routerClaude, defaultModel: 'openai/gpt-5.5' }), 'openai');
  assert.equal(effectiveFamily({ ...routerClaude, defaultModel: 'google/gemini-3.1-pro-preview' }), 'gemini');
  assert.equal(effectiveFamily({ ...routerClaude, defaultModel: 'deepseek/deepseek-v3.2' }), 'open');

  // Claude + OpenRouter serving Claude is one family: the checking roles stay on the primary, not a fake "cross-family".
  const sameFamily = defaultRoles([claude, routerClaude]);
  assert.equal(sameFamily.reviewer?.provider, 'claude-acp');
  // OpenRouter serving another vendor is a real second family.
  const cross = defaultRoles([claude, { ...routerClaude, defaultModel: 'openai/gpt-5.5' }]);
  assert.equal(cross.reviewer?.provider, 'pi-openrouter');
});

test('pi-ai runTurn: a model that keeps calling tools stops at the round limit with its last text kept', async () => {
  const model = resolvePiModel('pi-anthropic', '');
  assert.ok(model);
  const builtin = getApiProvider(model.api);
  const faux = registerFauxProvider({ api: model.api });
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxText('Reading first.'), fauxToolCall('probe', { n: 1 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('Still working.'), fauxToolCall('probe', { n: 2 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('never reached'),
    ]);
    let probes = 0;
    const out = await new PiAiRuntime().runTurn({
      provider: 'pi-anthropic',
      model: model.id,
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'go' }],
      apiKeys: { 'pi-anthropic': 'test-key' },
      maxToolRounds: 2,
      tools: [{ name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} }, execute: () => `probe ${++probes}` }],
    });
    assert.equal(faux.state.callCount, 2, 'no third round');
    assert.equal(probes, 2);
    assert.match(out.text, /^Still working\.\n\n\[Stopped after 2 tool rounds without a final answer/);
    assert.deepEqual(out.toolCalls.map((c) => c.result), ['probe 1', 'probe 2']);
  } finally {
    faux.unregister();
    if (builtin) registerApiProvider(builtin as never);
  }
});

test('Demo mode: a simulated Build worker writes a deterministic note so the run has a real diff', async () => {
  const work = tmpDir('al-demo-worker-');
  const prev = process.env.AL_DEMO;
  try {
    const tools = createWorkspaceTools(work);
    const brief = '# Prior Working Context\nnone\n\n# Task: Input guard with hard bounds (quick track)\nDP1: validate inputs.';
    const turn = () => new FakeRuntime(undefined, false).runTurn({ provider: 'fake', model: '', systemPrompt: 'worker', messages: [{ role: 'user', content: brief }], tools });
    const note = path.join(work, 'demo-worker-notes/input-guard-with-hard-bounds.md');

    delete process.env.AL_DEMO;
    await turn();
    assert.equal(fs.existsSync(note), false, 'outside demo mode the simulator writes nothing');

    process.env.AL_DEMO = '1';
    const first = await turn();
    assert.equal(fs.readFileSync(note, 'utf8'), '# Input guard with hard bounds\n\nWritten by the offline simulator in demo mode so this run has a real change.\n\n- Revision 1\n');
    assert.deepEqual(first.toolCalls.map((c) => c.name), ['write_file']);
    await turn(); // a rework turn changes the file again
    assert.ok(fs.readFileSync(note, 'utf8').endsWith('- Revision 1\n- Revision 2\n'));

    // A turn without write_file (any non-worker role) writes nothing.
    const chat = await new FakeRuntime(undefined, false).runTurn({ provider: 'fake', model: '', systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(chat.toolCalls, []);

    // An already-aborted demo turn never invokes write_file.
    const aborted = new AbortController();
    aborted.abort();
    const calls: string[] = [];
    await assert.rejects(
      new FakeRuntime(undefined, false).runTurn({
        provider: 'fake',
        model: '',
        systemPrompt: 'worker',
        messages: [{ role: 'user', content: brief }],
        signal: aborted.signal,
        tools: [{ name: 'write_file', description: 'w', parameters: {}, execute: () => (calls.push('write_file'), 'ok') }],
      }),
      /aborted/,
    );
    assert.deepEqual(calls, []);
  } finally {
    if (prev === undefined) delete process.env.AL_DEMO;
    else process.env.AL_DEMO = prev;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('OpenRouter familyOfProvider reflects underlying model family and ACP scrubs OSC + model ANSI escapes', async () => {
  const { familyOfProvider } = await import('#runtime');
  const { scrubAgentText, describeModelOutcome } = await import('#runtime/acp-runtime');
  assert.equal(familyOfProvider('pi-openrouter', 'anthropic/claude-sonnet-4.6'), 'claude');
  assert.equal(familyOfProvider('pi-openrouter', 'openai/gpt-5.5'), 'openai');
  assert.equal(familyOfProvider('pi-openrouter', 'google/gemini-3.1-pro-preview'), 'gemini');
  assert.equal(familyOfProvider('pi-openrouter', 'deepseek/deepseek-v3.2'), 'open');

  assert.equal(scrubAgentText('\u001b]0;window title\u0007hello\u001b]8;;https://x\u001b\\ world'), 'hello world');
  const note = describeModelOutcome(
    'claude-opus-5-5',
    { source: 'config', configId: 'model', current: '\u001b[31msonnet\u001b[0m', values: ['sonnet'] },
    { want: 'claude-opus-5-5', outcome: 'refused', reason: 'nope' },
  );
  assert.ok(note && !note.includes('\u001b') && note.includes('"sonnet"'), note);
});
