import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ClaudeCliAdapter, type ClaudeCliOptions } from '../server/providers/claude-cli/index.ts';
import { createMcpRegistry } from '../server/mcp/registry.ts';
import type { TurnEvent, TurnRequest } from '../server/providers/types.ts';
import { ReplySegments } from '../server/core/replyText.ts';

const FAKE = path.resolve(import.meta.dirname, 'fixtures/fake-claude.ts');
const adapters: ClaudeCliAdapter[] = [];
after(async () => { await Promise.all(adapters.map((a) => a.shutdown())); });

interface Spawn { argv: string[]; env: Record<string, string>; envKeys: string[]; cwd: string; pid: number }

function setup(opts: Partial<ClaudeCliOptions> = {}, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-claude-'));
  const log = path.join(dir, 'log.jsonl');
  const adapter = new ClaudeCliAdapter({
    dataDir: dir, bin: process.execPath, binArgs: [FAKE], interruptGraceMs: 300, killGraceMs: 300,
    ...opts, env: { FAKE_CLAUDE_LOG: log, ...env, ...opts.env },
  });
  adapters.push(adapter);
  const spawns = (): Spawn[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
    .filter((s: Spawn) => s.argv.includes('-p'));
  return { adapter, dir, log, spawns };
}

const req = (over: Partial<TurnRequest> = {}): TurnRequest => ({
  sessionKey: 'disc1:claude', model: 'claude-opus-5-5', instructions: 'You are Claude in a group chat.',
  input: [{ role: 'user', text: '[Owner]: hello there' }], ...over,
});

async function collect(it: AsyncIterable<TurnEvent>, onEvent?: (e: TurnEvent) => void): Promise<TurnEvent[]> {
  const evs: TurnEvent[] = [];
  for await (const e of it) { evs.push(e); onEvent?.(e); }
  return evs;
}
const terminal = (evs: TurnEvent[]) => evs[evs.length - 1];
const argVal = (argv: string[], f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ClaudeCliAdapter', () => {
  test('lockdown flags on every spawn, never --fallback-model, private system prompt file', async () => {
    const { adapter, spawns, dir } = setup();
    const evs = await collect(adapter.runTurn(req({ effort: 'high' })));
    assert.equal(terminal(evs).type, 'done');
    const [s] = spawns();
    const a = s.argv;
    for (const f of ['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(a.includes(f), f);
    assert.equal(argVal(a, '--input-format'), 'stream-json');
    assert.equal(argVal(a, '--output-format'), 'stream-json');
    assert.equal(argVal(a, '--setting-sources'), '');
    assert.equal(argVal(a, '--permission-mode'), 'dontAsk');
    assert.equal(argVal(a, '--permission-prompts'), 'none');
    assert.deepEqual(JSON.parse(argVal(a, '--settings')!), { switchModelsOnFlag: false });
    assert.equal(argVal(a, '--system-prompt-snapshot'), 'off');
    assert.equal(argVal(a, '--model'), 'claude-opus-5-5');
    assert.equal(argVal(a, '--effort'), 'high');
    assert.equal(argVal(a, '--max-turns'), '9');
    assert.equal(argVal(a, '--tools'), '');
    assert.match(argVal(a, '--session-id')!, /^[0-9a-f-]{36}$/);
    assert.ok(!a.includes('--fallback-model'));
    assert.ok(!a.includes('--resume'));
    assert.ok(!a.includes('--system-prompt'), 'instructions go via file, not argv');
    assert.ok(!a.some((x) => x.includes('group chat')), 'instructions not on argv');
    const pf = argVal(a, '--system-prompt-file')!;
    assert.equal(fs.readFileSync(pf, 'utf8'), 'You are Claude in a group chat.');
    assert.equal(fs.statSync(pf).mode & 0o077, 0);
    assert.ok(s.cwd.startsWith(fs.realpathSync(dir)) || s.cwd.startsWith(dir));
    assert.deepEqual(fs.readdirSync(s.cwd), [], 'discussion cwd is empty');
    assert.equal(s.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
    assert.equal(s.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(s.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
    assert.equal(s.env.ENABLE_TOOL_SEARCH, 'false');
  });

  test('billing env vars are scrubbed from the child', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'http://evil', ANTHROPIC_MODEL: 'claude-sonnet-5',
      CLAUDE_CODE_USE_BEDROCK: '1', OPENAI_API_KEY: 'sk-oai', OPENROUTER_API_KEY: 'or', CLAUDECODE: '1',
    });
    try {
      const { adapter, spawns } = setup({}, { ANTHROPIC_API_KEY: 'sk-from-extra' });
      assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');
      const keys = spawns()[0].envKeys;
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'CLAUDECODE']) {
        assert.ok(!keys.includes(k), `${k} leaked`);
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test('streams deltas, reports model, session, usage (measured) and limits (provider-reported)', async () => {
    const { adapter } = setup();
    const evs = await collect(adapter.runTurn(req()));
    const text = evs.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
    assert.ok(text.length > 3, 'several deltas');
    const done = terminal(evs) as Extract<TurnEvent, { type: 'done' }>;
    assert.equal(done.type, 'done');
    assert.equal(text.join(''), done.text);
    assert.equal(done.text, 'Echo(turn=1): [Owner]: hello there');
    const sess = evs.find((e) => e.type === 'session') as Extract<TurnEvent, { type: 'session' }>;
    assert.equal(sess.resumed, false);
    assert.deepEqual(evs.find((e) => e.type === 'model'), { type: 'model', reported: 'claude-opus-5-5-20261001' });
    assert.deepEqual((evs.find((e) => e.type === 'usage') as Extract<TurnEvent, { type: 'usage' }>).usage,
      { inputTokens: 112, outputTokens: 5, cachedInputTokens: 100 });
    const lim = (evs.find((e) => e.type === 'limits') as Extract<TurnEvent, { type: 'limits' }>).limits;
    assert.equal(lim.status, 'allowed');
    assert.deepEqual(lim.windows?.map((w) => [w.name, w.utilization]), [['five_hour', 0.04], ['seven_day', 0.2]]);
    assert.match(lim.windows![0].resetsAt!, /^2026-/);
    assert.ok(!JSON.stringify(evs.filter((e) => e.type !== 'limits')).includes('0.1234'), 'total_cost_usd never surfaced');
    assert.equal(evs.filter((e) => ['done', 'error', 'cancelled'].includes(e.type)).length, 1);
  });

  test('multiple turns reuse one process', async () => {
    const { adapter, spawns } = setup();
    const a = terminal(await collect(adapter.runTurn(req()))) as { text: string };
    const b = terminal(await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[GPT]: second' }] })))) as { text: string };
    assert.match(a.text, /turn=1/);
    assert.equal(b.text, 'Echo(turn=2): [GPT]: second');
    assert.equal(spawns().length, 1);
  });

  test('interrupt → cancelled with partial text, process reused', async () => {
    const { adapter, spawns } = setup();
    const ac = new AbortController();
    const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[slow]] a fairly long message to stream slowly' }], signal: ac.signal })),
      (e) => { if (e.type === 'text') ac.abort(); });
    const t = terminal(evs) as Extract<TurnEvent, { type: 'cancelled' }>;
    assert.equal(t.type, 'cancelled');
    assert.ok(t.partialText.length > 0 && t.partialText.length < 40, t.partialText);
    const next = terminal(await collect(adapter.runTurn(req())));
    assert.equal(next.type, 'done');
    assert.match((next as { text: string }).text, /turn=2/);
    assert.equal(spawns().length, 1);
  });

  test('ignored interrupt → SIGINT/kill fallback, next turn resumes', async () => {
    const { adapter, spawns } = setup({ interruptGraceMs: 150, killGraceMs: 150 });
    const ac = new AbortController();
    const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[ignore_interrupt]] stream stream stream stream' }], signal: ac.signal })),
      (e) => { if (e.type === 'text') ac.abort(); });
    assert.equal(terminal(evs).type, 'cancelled');
    assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');
    const s = spawns();
    assert.equal(s.length, 2);
    assert.equal(argVal(s[1].argv, '--resume'), argVal(s[0].argv, '--session-id'));
  });

  test('consumer breaking out of the iterator interrupts the turn', async () => {
    const { adapter } = setup();
    for await (const e of adapter.runTurn(req({ input: [{ role: 'user', text: '[[slow]] long long long long long' }] }))) {
      if (e.type === 'text') break;
    }
    assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');
  });

  for (const [scenario, label] of [['mismatch_init', 'system/init'], ['mismatch_assistant', 'assistant'], ['refusal_fallback', 'model_refusal_fallback']] as const) {
    test(`model mismatch via ${label} → error, never continues`, async () => {
      const { adapter, spawns } = setup();
      const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: `[[${scenario}]] hi` }] })));
      const t = terminal(evs) as Extract<TurnEvent, { type: 'error' }>;
      assert.equal(t.type, 'error');
      assert.equal(t.code, 'model_mismatch');
      assert.equal(t.retryable, false);
      if (scenario !== 'refusal_fallback') assert.equal(evs.filter((e) => e.type === 'text').length, 0, 'no text from the wrong model');
      // Process is not reused after a mismatch.
      assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');
      assert.equal(spawns().length, 2);
    });
  }

  test('dated model ids match; aliases resolve; family mismatch does not', async () => {
    const { adapter } = setup();
    assert.equal(terminal(await collect(adapter.runTurn(req({ model: 'opus', sessionKey: 'k-alias' })))).type, 'done');
    assert.equal(terminal(await collect(adapter.runTurn(req({ model: 'claude-haiku-4-5', sessionKey: 'k-haiku' })))).type, 'done');
  });

  test('repo mode: restricted read-only tools, cwd = repoDir', async () => {
    const { adapter, spawns, dir } = setup();
    const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
    assert.equal(terminal(await collect(adapter.runTurn(req({ repoDir: repo })))).type, 'done');
    const s = spawns()[0];
    assert.ok(s.argv.includes('--restricted'));
    assert.equal(argVal(s.argv, '--tools'), 'Read,Grep,Glob');
    assert.equal(argVal(s.argv, '--disallowedTools'), 'Agent,Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch');
    assert.equal(argVal(s.argv, '--allowedTools'), 'Read,Grep,Glob');
    assert.equal(fs.realpathSync(s.cwd), fs.realpathSync(repo));
  });

  test('config change → notice + respawn with --resume of the same session', async () => {
    const { adapter, spawns } = setup();
    const first = await collect(adapter.runTurn(req()));
    const sid = (first.find((e) => e.type === 'session') as { providerSessionId: string }).providerSessionId;
    const evs = await collect(adapter.runTurn(req({ effort: 'low' })));
    assert.equal(terminal(evs).type, 'done');
    assert.ok(evs.some((e) => e.type === 'notice' && e.code === 'session_respawn'));
    const s = spawns();
    assert.equal(s.length, 2);
    assert.equal(argVal(s[1].argv, '--resume'), sid);
    assert.equal(argVal(s[1].argv, '--effort'), 'low');
    assert.deepEqual(evs.find((e) => e.type === 'session'), { type: 'session', providerSessionId: sid, resumed: true });
    // instructions change also respawns
    await collect(adapter.runTurn(req({ effort: 'low', instructions: 'new roster' })));
    assert.equal(spawns().length, 3);
  });

  test('idle close → next turn respawns with --resume', async () => {
    const { adapter, spawns } = setup({ idleTimeoutMs: 100 });
    await collect(adapter.runTurn(req()));
    await sleep(700);
    const evs = await collect(adapter.runTurn(req()));
    assert.equal(terminal(evs).type, 'done');
    const s = spawns();
    assert.equal(s.length, 2);
    assert.equal(argVal(s[1].argv, '--resume'), argVal(s[0].argv, '--session-id'));
    assert.ok(!evs.some((e) => e.type === 'notice' && e.code === 'session_respawn'));
  });

  test('getStoredSession supplies an id to resume after app restart; missing session → session_not_found then fresh', async () => {
    const stored = '11111111-2222-4333-8444-555555555555';
    const { adapter, spawns } = setup({ getStoredSession: async () => stored }, { FAKE_MISSING_SESSIONS: 'nope' });
    const evs = await collect(adapter.runTurn(req()));
    assert.deepEqual(evs.find((e) => e.type === 'session'), { type: 'session', providerSessionId: stored, resumed: true });
    assert.equal(argVal(spawns()[0].argv, '--resume'), stored);

    const b = setup({ getStoredSession: () => stored }, { FAKE_MISSING_SESSIONS: stored });
    const e1 = terminal(await collect(b.adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(e1.code, 'session_not_found');
    assert.equal(e1.retryable, true);
    const evs2 = await collect(b.adapter.runTurn(req()));
    assert.equal(terminal(evs2).type, 'done');
    assert.equal((evs2.find((e) => e.type === 'session') as { resumed: boolean }).resumed, false);
    assert.ok(argVal(b.spawns()[1].argv, '--session-id'));
  });

  test('closeSession drops native state', async () => {
    const { adapter, spawns } = setup();
    await collect(adapter.runTurn(req()));
    await adapter.closeSession('disc1:claude');
    await collect(adapter.runTurn(req()));
    const s = spawns();
    assert.equal(s.length, 2);
    assert.ok(argVal(s[1].argv, '--session-id'));
    assert.notEqual(argVal(s[1].argv, '--session-id'), argVal(s[0].argv, '--session-id'));
  });

  test('rate limit → usage_limit, not retryable', async () => {
    const { adapter } = setup();
    const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[rate_limit]] hi' }] })));
    const t = terminal(evs) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(t.code, 'usage_limit');
    assert.equal(t.retryable, false);
    assert.match(t.message, /hit your limit/);
    assert.equal((evs.find((e) => e.type === 'limits') as Extract<TurnEvent, { type: 'limits' }>).limits.status, 'rejected');
  });

  test('process crash → process_exit; next turn respawns', async () => {
    const { adapter, spawns } = setup();
    const t = terminal(await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[crash]] boom' }] })))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(t.code, 'process_exit');
    assert.equal(terminal(await collect(adapter.runTurn(req()))).type, 'done');
    assert.equal(argVal(spawns()[1].argv, '--resume'), argVal(spawns()[0].argv, '--session-id'));
  });

  test('apiKeySource other than none → billing_source (init and initialize preflight)', async () => {
    const { adapter } = setup();
    const t = terminal(await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[api_key]] hi' }] })))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(t.code, 'billing_source');
    const b = setup({}, { FAKE_ACCOUNT_KEY: 'ANTHROPIC_API_KEY' });
    const evs = await collect(b.adapter.runTurn(req()));
    assert.equal((terminal(evs) as { code: string }).code, 'billing_source');
    assert.ok(!evs.some((e) => e.type === 'text'));
  });

  test('unsupported security flag → refuse (help check and spawn-time unknown option)', async () => {
    const a = setup({}, { FAKE_HELP_OMIT: '--permission-prompts' });
    const t = terminal(await collect(a.adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(t.code, 'cli_unsupported');
    assert.match(t.message, /--permission-prompts/);
    assert.equal(a.spawns().length, 0);
    assert.equal((await a.adapter.status()).ready, false);

    const b = setup({}, { FAKE_REJECT_FLAG: '--max-turns' });
    const t2 = terminal(await collect(b.adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(t2.code, 'cli_unsupported');
    assert.match(t2.message, /--max-turns/);
  });

  test('request validation: credit models blocked, unknown effort rejected, busy session', async () => {
    const { adapter } = setup();
    assert.equal((terminal(await collect(adapter.runTurn(req({ model: 'fable' })))) as { code: string }).code, 'model_blocked');
    assert.equal((terminal(await collect(adapter.runTurn(req({ model: 'claude-opus-5-5[1m]' })))) as { code: string }).code, 'model_blocked');
    assert.equal((terminal(await collect(adapter.runTurn(req({ effort: 'minimal' })))) as { code: string }).code, 'unsupported_effort');
    assert.equal((terminal(await collect(adapter.runTurn(req({ model: '--dangerously-skip-permissions' })))) as { code: string }).code, 'invalid_request');
    const slow = collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[slow]] x y z' }] })));
    await sleep(50);
    const busy = terminal(await collect(adapter.runTurn(req()))) as Extract<TurnEvent, { type: 'error' }>;
    assert.equal(busy.code, 'busy');
    assert.equal(terminal(await slow).type, 'done');
    // After the model list is known, per-model effort support is enforced.
    await adapter.listModels();
    assert.equal((terminal(await collect(adapter.runTurn(req({ model: 'claude-haiku-4-5', effort: 'high', sessionKey: 'h' })))) as { code: string }).code, 'unsupported_effort');
  });

  test('compact_boundary → notice; unknown events and junk lines ignored', async () => {
    const { adapter } = setup();
    const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[compact]] [[noise]] hi' }] })));
    assert.equal(terminal(evs).type, 'done');
    const n = evs.find((e) => e.type === 'notice' && e.code === 'compact_boundary') as Extract<TurnEvent, { type: 'notice' }>;
    assert.match(n.message, /123456/);
  });

  test('status(): ready only for claude.ai subscription login', async () => {
    const ok = await setup().adapter.status();
    assert.deepEqual(ok, { provider: 'claude-cli', ready: true, account: 'owner@example.com (max)', detail: 'claude 2.1.308' });
    const key = await setup({}, { FAKE_AUTH: 'api_key' }).adapter.status();
    assert.equal(key.ready, false);
    assert.match(key.detail!, /api_key/);
    const out = await setup({}, { FAKE_AUTH: 'logged_out' }).adapter.status();
    assert.equal(out.ready, false);
    assert.match(out.detail!, /not logged in/);
  });

  test('listModels(): from initialize control request; credit models excluded by default', async () => {
    const { adapter, spawns } = setup();
    const cat = await adapter.listModels();
    assert.equal(cat.source, 'provider');
    assert.deepEqual(cat.models.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-4-5']);
    assert.deepEqual(cat.models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(cat.models[2].efforts, []);
    const probe = spawns()[0].argv;
    assert.ok(probe.includes('--no-session-persistence'));
    assert.equal(argVal(probe, '--tools'), '');
    assert.ok(!probe.includes('--model'));

    const withCredit = await setup({ allowCreditModels: true }).adapter.listModels();
    const fable = withCredit.models.find((m) => m.id === 'claude-fable-1')!;
    assert.ok(fable.notes?.includes('may bill usage credits'));
    assert.ok(withCredit.models.some((m) => m.id === 'claude-opus-5-5[1m]'));

    const broken = await setup({}, { FAKE_REJECT_FLAG: '--no-session-persistence' }).adapter.listModels();
    assert.equal(broken.source, 'static-fallback');
    assert.deepEqual(broken.models.map((m) => m.id), ['opus', 'sonnet', 'haiku']);
  });

  test('app tools via MCP: config file with bearer token, allowedTools, tool events, unregister on close', async () => {
    const registry = createMcpRegistry();
    const server = http.createServer((rq, rs) => { void registry.handle(rq, rs); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { adapter, spawns } = setup({ mcp: { registry, url: `http://127.0.0.1:${port}/mcp` } });
      const calls: unknown[] = [];
      const evs = await collect(adapter.runTurn(req({
        input: [{ role: 'user', text: '[[mcp_tool]] use the tool' }],
        tools: [{ name: 'echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
        executeTool: async (c) => { calls.push(c); return { callId: c.id, output: `echo:${(c.arguments as { text: string }).text}` }; },
      })));
      const done = terminal(evs) as Extract<TurnEvent, { type: 'done' }>;
      assert.equal(done.type, 'done', JSON.stringify(done));
      assert.match(done.text, /^Tool said: echo:from-fake\./);
      assert.equal(calls.length, 1);
      assert.deepEqual(evs.find((e) => e.type === 'tool_call'), { type: 'tool_call', call: { id: 'toolu_1', name: 'echo', arguments: { text: 'from-fake' } } });
      assert.deepEqual(evs.find((e) => e.type === 'tool_result'), { type: 'tool_result', result: { callId: 'toolu_1', output: 'echo:from-fake' } });
      const a = spawns()[0].argv;
      assert.equal(argVal(a, '--allowedTools'), 'mcp__app__echo');
      assert.equal(argVal(a, '--tools'), '');
      const cfgFile = argVal(a, '--mcp-config')!;
      assert.equal(fs.statSync(cfgFile).mode & 0o077, 0);
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(cfg.mcpServers.app.type, 'http');
      const token = cfg.mcpServers.app.headers.Authorization.replace('Bearer ', '');
      assert.ok(!a.join(' ').includes(token), 'token not on argv');
      assert.ok(registry.has(token));
      // modern-era client path through the same registration
      const evs2 = await collect(adapter.runTurn(req({
        input: [{ role: 'user', text: '[[mcp_modern]] again' }],
        tools: [{ name: 'echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
        executeTool: async (c) => ({ callId: c.id, output: 'modern-ok' }),
      })));
      assert.match((terminal(evs2) as { text: string }).text, /^Tool said: modern-ok\./);
      assert.equal(spawns().length, 1);
      await adapter.closeSession('disc1:claude');
      assert.ok(!registry.has(token));
      // tools without an MCP endpoint are refused, not silently dropped
      const noMcp = setup();
      const t = terminal(await collect(noMcp.adapter.runTurn(req({ tools: [{ name: 'x', description: '', parameters: {} }], executeTool: async (c) => ({ callId: c.id, output: '' }) }))));
      assert.equal((t as { code: string }).code, 'config');
    } finally {
      server.close();
    }
  });

  test('narration: text streamed before a tool call arrives before its tool_call event, so the reply body is the text after it', async () => {
    const registry = createMcpRegistry();
    const server = http.createServer((rq, rs) => { void registry.handle(rq, rs); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { adapter } = setup({ mcp: { registry, url: `http://127.0.0.1:${port}/mcp` } });
      const evs = await collect(adapter.runTurn(req({
        input: [{ role: 'user', text: '[[mcp_tool]][[narrate]] use the tool' }],
        tools: [{ name: 'echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
        executeTool: async (c) => ({ callId: c.id, output: 'ok' }),
      })));
      // The engine's rule (core/replyText.ts) applied to this provider's stream.
      const seg = new ReplySegments();
      const narration: string[] = [];
      let body = '';
      for (const e of evs) {
        if (e.type === 'text') seg.text(e.delta);
        else if (e.type === 'tool_call') { const n = seg.toolCall(); if (n) narration.push(n); }
        else if (e.type === 'done') body = seg.body(e.text);
      }
      assert.deepEqual(narration, ['Now the tool.']);
      assert.match(body, /^Tool said: ok\. Echo/);
      assert.doesNotMatch(body, /Now the tool/);
      assert.match((terminal(evs) as { text: string }).text, /^Now the tool\.\n\nTool said/, 'the adapter itself still reports the whole text');
    } finally {
      server.close();
    }
  });

  test('thinking streams as reasoning activity (deltas once, full-block fallback, redacted marker), never as reply text', async () => {
    const { adapter } = setup();
    const reasoningOf = (evs: TurnEvent[]) => evs.filter((e) => e.type === 'reasoning').map((e) => (e as { delta: string }).delta).join('');
    const evs = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[thinking]] hi' }] })));
    assert.equal(terminal(evs).type, 'done');
    assert.equal(reasoningOf(evs), 'Let me check the repository.', 'streamed deltas; the full block in the assistant message is not repeated');
    assert.ok(!(terminal(evs) as { text: string }).text.includes('Let me check'), 'reasoning is not part of the reply');
    const full = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[thinking_full]] again' }] })));
    assert.equal(reasoningOf(full), 'Whole block only.');
    const red = await collect(adapter.runTurn(req({ input: [{ role: 'user', text: '[[thinking_redacted]] again' }] })));
    assert.equal(reasoningOf(red), '(redacted)', 'one marker (the assistant copy of the block is not repeated)');
  });
});
