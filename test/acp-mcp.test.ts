import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { BuildOrchestrator, parseLoopbackUrl, splitCommandSafe, verifyHttpEndpoint } from '#build';
import { ContextEngine } from '#context';
import {
  AcpToolCalls,
  acpTurnUsage,
  changedPathsOfToolCall,
  choosePermissionOption,
  chooseResumeMode,
  decidePermission,
  DefaultRuntimeRegistry,
  killChildReliably,
  runAcpClientTurn,
  readUsageUpdate,
  toolInputOf,
  workspaceWriteViolation,
  type RuntimeRegistry,
  type RuntimeToolEvent,
  type RuntimeTurnRequest,
} from '#runtime';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

// ---------------------------------------------------------------------------
// ACP: in-process agent() <-> client() round trip (no external binaries)
// ---------------------------------------------------------------------------
function makeFakeAcpAgent(opts: { resume: boolean }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const permissionOutcomes: unknown[] = [];
  const app = agent({ name: 'fake-acp-agent' })
    .onRequest('initialize', (ctx) => {
      calls.push({ method: 'initialize', params: ctx.params as never });
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: opts.resume ? { resume: {} } : {} },
      };
    })
    .onRequest('session/new', (ctx) => {
      calls.push({ method: 'session/new', params: ctx.params as never });
      return { sessionId: 'sess-1' };
    })
    .onRequest('session/resume', (ctx) => {
      calls.push({ method: 'session/resume', params: ctx.params as never });
      return {};
    })
    .onRequest('session/prompt', async (ctx) => {
      calls.push({ method: 'session/prompt', params: ctx.params as never });
      const { sessionId } = ctx.params;
      const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);

      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Edit file', status: 'pending' });
      const perm = await ctx.client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'Edit file' },
        options: [
          { optionId: 'rej', name: 'Reject', kind: 'reject_once' },
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        ],
      });
      permissionOutcomes.push(perm.outcome);
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Edit file', status: 'completed' });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
      return { stopReason: 'end_turn' };
    });
  return { app, calls, permissionOutcomes };
}

function turnRequest(over: Partial<RuntimeTurnRequest> = {}): RuntimeTurnRequest {
  return {
    provider: 'claude-code',
    model: 'x',
    systemPrompt: 'SYS',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ],
    ...over,
  } as RuntimeTurnRequest;
}

test('ACP: permission negotiation, streamed updates, and MCP server hand-off over an in-process transport', async () => {
  const fake = makeFakeAcpAgent({ resume: false });
  const deltas: string[] = [];
  const tools: string[] = [];
  const out = await runAcpClientTurn(
    fake.app,
    turnRequest({
      // Workers in their own worktree get workspace_write; every other turn defaults to read_only.
      permissionPolicy: 'workspace_write',
      mcpServerUrl: 'http://127.0.0.1:1/mcp/tok',
      mcpBearerToken: 'tok',
      onTextDelta: (d) => deltas.push(d),
      onToolEvent: (e) => tools.push(`${e.phase}:${e.name}`),
    }),
    '/tmp',
  );

  assert.equal(out.text, 'Hello world');
  assert.deepEqual(deltas, ['Hello ', 'world']);
  assert.deepEqual(tools, ['start:Edit file', 'end:Edit file']);
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.externalSessionId, 'sess-1');
  // The client picked allow_once even though reject_once and allow_always were offered first.
  assert.deepEqual(fake.permissionOutcomes, [{ outcome: 'selected', optionId: 'once' }]);

  const created = fake.calls.find((c) => c.method === 'session/new')!;
  assert.deepEqual(created.params.mcpServers, [
    { type: 'http', name: 'assembly-line', url: 'http://127.0.0.1:1/mcp/tok', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
  ]);
  const prompt = JSON.stringify(fake.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(prompt.includes('SYS') && prompt.includes('first') && prompt.includes('second'));
});

test('ACP: a tool call keeps its name when later updates leave out the title, and a failed one ends too', async () => {
  const app = agent({ name: 'untitled-updates' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'sess-1' }))
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId } = ctx.params;
      const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', status: 'pending' });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', title: 'Search', status: 'pending' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', status: 'failed' });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'tc-3', title: 'List', status: 'completed' });
      return { stopReason: 'end_turn' };
    });
  const tools: string[] = [];
  const out = await runAcpClientTurn(app, turnRequest({ onToolEvent: (e) => tools.push(`${e.phase}:${e.name}`) }), '/tmp');
  assert.deepEqual(tools, ['start:Read file', 'start:Search', 'end:Read file', 'end:Search', 'start:List', 'end:List']);
  assert.deepEqual(out.toolCalls.map((t) => [t.name, t.result]), [['Read file', 'completed'], ['Search', 'failed'], ['List', 'completed']]);
});

test('ACP: externalSessionId resumes the session and sends only what it has not seen', async () => {
  const fake = makeFakeAcpAgent({ resume: true });
  const request = turnRequest({ externalSessionId: 'sess-prev', resumeMessages: [{ role: 'user', content: 'second' }] });
  const out = await runAcpClientTurn(fake.app, request, '/tmp');

  const methods = fake.calls.map((c) => c.method);
  assert.ok(methods.includes('session/resume'));
  assert.ok(!methods.includes('session/new'));
  assert.equal(out.externalSessionId, 'sess-prev');
  assert.equal(out.text, 'Hello world');
  const prompt = JSON.stringify(fake.calls.find((c) => c.method === 'session/prompt')!.params);
  assert.ok(prompt.includes('second') && !prompt.includes('first') && !prompt.includes('SYS'));

  // An agent without resume/load support gets a fresh session instead.
  const noResume = makeFakeAcpAgent({ resume: false });
  const fresh = await runAcpClientTurn(noResume.app, turnRequest({ externalSessionId: 'sess-prev' }), '/tmp');
  assert.ok(noResume.calls.some((c) => c.method === 'session/new'));
  assert.equal(fresh.externalSessionId, 'sess-1');
});

test('ACP: explicit permission and resume rules', () => {
  const opt = (optionId: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always') => ({ optionId, name: optionId, kind });
  assert.equal(choosePermissionOption([opt('a', 'allow_always'), opt('b', 'allow_once')])?.optionId, 'b');
  assert.equal(choosePermissionOption([opt('r', 'reject_always'), opt('a', 'allow_always')])?.optionId, 'a');
  assert.equal(choosePermissionOption([opt('r', 'reject_once')])?.optionId, 'r');
  assert.equal(choosePermissionOption([]), null);

  const init = (caps: object) => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: caps }) as never;
  assert.equal(chooseResumeMode(undefined, init({ loadSession: true })), 'new');
  assert.equal(chooseResumeMode('s', init({ sessionCapabilities: { resume: {} }, loadSession: true })), 'resume');
  assert.equal(chooseResumeMode('s', init({ loadSession: true })), 'load');
  assert.equal(chooseResumeMode('s', init({})), 'new');
});

test('ACP: killChildReliably escalates to SIGKILL when a child ignores SIGTERM', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
  const exited = new Promise<string | null>((resolve) => child.once('exit', (_c, sig) => resolve(sig)));
  killChildReliably(child, 100);
  killChildReliably(child, 100); // idempotent
  assert.equal(await exited, 'SIGKILL');
});

test('ACP: killChildReliably answers whether the child is gone, and never claims a child that will not die is', async () => {
  // A real child: gone.
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  assert.equal(await killChildReliably(child, 100), true);
  assert.equal(await killChildReliably(child, 100), true, 'an exited child is gone at once');

  // A child that never reports its exit (stands in for one that SIGKILL has not reaped): false, after the bound.
  const signals: string[] = [];
  const stuck = Object.assign(new EventEmitter(), {
    pid: 999_999,
    exitCode: null,
    signalCode: null,
    kill: (sig: string) => {
      signals.push(sig);
      return true;
    },
  }) as unknown as ChildProcess;
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (msg: string) => void warnings.push(msg);
  try {
    const first = killChildReliably(stuck, 10, 20);
    assert.equal(killChildReliably(stuck, 10, 20), first, 'every call shares the first');
    assert.equal(await first, false);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.ok(warnings.some((w) => w.includes('999999') && w.includes('may still be running')));
});

// ---------------------------------------------------------------------------
// A9: workspace_write keeps file mutations inside the worktree
// ---------------------------------------------------------------------------
test('ACP workspace_write: an edit, delete or move is allowed only when every path it names stays in the worktree', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-contain-')));
  try {
    const wt = path.join(base, 'wt');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(wt, 'src', 'a.ts'), 'x');
    fs.symlinkSync(outside, path.join(wt, 'escape')); // a directory link out of the worktree
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(wt, 'dangling')); // points at nothing (yet)
    const opts = [
      { optionId: 'once', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'rej', name: 'Reject', kind: 'reject_once' as const },
    ];
    const write = (toolCall: Record<string, unknown>) => decidePermission(opts, toolCall as never, 'workspace_write', wt)?.optionId;

    // Inside: relative and absolute, existing and new files, a move within, a diff.
    assert.equal(write({ kind: 'edit', locations: [{ path: 'src/a.ts' }] }), 'once');
    assert.equal(write({ kind: 'edit', locations: [{ path: path.join(wt, 'src', 'new.ts') }] }), 'once');
    assert.equal(write({ kind: 'edit', rawInput: { file_path: 'src/deep/new/file.ts' } }), 'once');
    assert.equal(write({ kind: 'move', rawInput: { oldPath: 'src/a.ts', newPath: 'src/b.ts' } }), 'once');
    assert.equal(write({ kind: 'edit', content: [{ type: 'diff', path: path.join(wt, 'src/a.ts'), newText: 'y' }] }), 'once');

    // Outside: an absolute path, a `..` traversal, a symlink out (existing and new targets), a dangling link.
    assert.equal(write({ kind: 'edit', locations: [{ path: path.join(outside, 'x.ts') }] }), 'rej');
    assert.equal(write({ kind: 'delete', locations: [{ path: '/etc/passwd' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: '../outside/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'src/../../outside/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'escape/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'escape/new/dir/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'dangling' }] }), 'rej');
    // One path out of several is enough; a move out of the worktree too; a diff's path counts.
    assert.equal(write({ kind: 'edit', locations: [{ path: 'src/a.ts' }, { path: path.join(outside, 'x') }] }), 'rej');
    assert.equal(write({ kind: 'move', rawInput: { oldPath: 'src/a.ts', newPath: path.join(outside, 'a.ts') } }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'src/a.ts' }], content: [{ type: 'diff', path: '/etc/hosts', newText: 'y' }] }), 'rej');

    // Fail closed: no path, an unreadable one, a shape it does not know.
    assert.equal(write({ kind: 'edit' }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: '' }] }), 'rej');
    assert.equal(write({ kind: 'edit', rawInput: { path: 42 } }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: '~/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'file:///etc/passwd' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: 'src/a.ts' }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: 'src/a.ts' }], content: [{ type: 'mystery' }] }), 'rej');
    assert.equal(changedPathsOfToolCall({ locations: [{ path: 'a' }], content: [{ type: 'mystery' }] }), 'unknown');
    // With no reject option offered, a refusal cancels.
    assert.equal(decidePermission([opts[0]!], { kind: 'edit' }, 'workspace_write', wt), null);
    assert.match(workspaceWriteViolation({ kind: 'edit', locations: [{ path: '../x' }] }, wt)!, /outside the worktree/);
    assert.match(workspaceWriteViolation({ kind: 'delete' }, wt)!, /names no path/);

    // Execute and the other kinds keep today's rule under workspace_write; read_only is unchanged.
    assert.equal(write({ kind: 'execute', rawInput: { command: 'rm -rf /' } }), 'once');
    assert.equal(write({ kind: 'read', locations: [{ path: '/etc/passwd' }] }), 'once');
    assert.equal(decidePermission(opts, { kind: 'edit', locations: [{ path: 'src/a.ts' }] }, 'read_only', wt)?.optionId, 'rej');
    assert.equal(decidePermission(opts, { kind: 'read' }, 'read_only', wt)?.optionId, 'once');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ACP workspace_write: a refused edit ends its tool call with why', async () => {
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-refuse-')));
  try {
    const app = agent({ name: 'escaping-agent' })
      .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
      .onRequest('session/new', () => ({ sessionId: 's1' }))
      .onRequest('session/prompt', async (ctx) => {
        const { sessionId } = ctx.params;
        const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);
        const toolCall = { toolCallId: 'e1', title: 'Write /etc/hosts', kind: 'edit', locations: [{ path: '/etc/hosts' }] };
        await update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
        await ctx.client.request('session/request_permission', {
          sessionId,
          toolCall,
          options: [
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'rej', name: 'Reject', kind: 'reject_once' },
          ],
        } as never);
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'failed' });
        return { stopReason: 'end_turn' };
      });
    const events: RuntimeToolEvent[] = [];
    await runAcpClientTurn(app, turnRequest({ permissionPolicy: 'workspace_write', onToolEvent: (e) => events.push(e) }), wt);
    const end = events.find((e) => e.phase === 'end')!;
    assert.equal(end.status, 'failed');
    assert.match(end.output!, /^Permission denied: the path "\/etc\/hosts" is outside the worktree/);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('ACP workspace_write: trailing slashes, padded paths, sibling prefixes, snake_case keys and kindless diffs cannot escape', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-contain2-')));
  try {
    const wt = path.join(base, 'work');
    const sibling = path.join(base, 'work2'); // shares the worktree's name as a prefix
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.mkdirSync(sibling);
    fs.symlinkSync(path.join(base, 'nowhere', 'secret.txt'), path.join(wt, 'dangling'));
    const opts = [
      { optionId: 'once', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'rej', name: 'Reject', kind: 'reject_once' as const },
    ];
    const write = (toolCall: Record<string, unknown>) => decidePermission(opts, toolCall as never, 'workspace_write', wt)?.optionId;

    // A dangling symlink named with a trailing separator is still refused.
    for (const p of ['dangling', 'dangling/', 'dangling//', path.join(wt, 'dangling') + '/']) {
      assert.equal(write({ kind: 'edit', locations: [{ path: p }] }), 'rej', p);
    }
    // Whitespace around a path is no way around the checks.
    for (const p of [' /etc/passwd', '/etc/passwd ', ' ~/x', '\t~/x', ' file:///etc/passwd', ' ../work2/x']) {
      assert.equal(write({ kind: 'edit', locations: [{ path: p }] }), 'rej', JSON.stringify(p));
    }
    assert.equal(write({ kind: 'edit', locations: [{ path: ' src/a.ts ' }] }), 'once');
    // POSIX: a backslash may mean another file to the agent, absolute or not.
    if (path.sep === '/') {
      assert.equal(write({ kind: 'edit', locations: [{ path: '/tmp\\..\\x' }] }), 'rej');
      assert.equal(write({ kind: 'edit', locations: [{ path: 'src\\a.ts' }] }), 'rej');
    }
    // A sibling whose name starts with the worktree's is outside it.
    assert.equal(write({ kind: 'edit', locations: [{ path: path.join(sibling, 'x.ts') }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: '../work2/x.ts' }] }), 'rej');
    assert.equal(write({ kind: 'edit', locations: [{ path: path.join(wt, 'src', 'x.ts') }] }), 'once');
    // snake_case raw input keys name paths too.
    assert.equal(write({ kind: 'move', rawInput: { old_path: 'src/a.ts', new_path: path.join(sibling, 'a.ts') } }), 'rej');
    assert.equal(write({ kind: 'move', rawInput: { old_path: path.join(sibling, 'a.ts'), new_path: 'src/a.ts' } }), 'rej');
    assert.equal(write({ kind: 'edit', rawInput: { target_path: '/etc/hosts' } }), 'rej');
    assert.equal(write({ kind: 'move', rawInput: { old_path: 'src/a.ts', new_path: 'src/b.ts' } }), 'once');
    // A diff is a file change whatever kind the call declares (none, `other`).
    for (const kind of [undefined, 'other', 'execute']) {
      assert.equal(write({ kind, content: [{ type: 'diff', path: '/etc/hosts', newText: 'y' }] }), 'rej', String(kind));
      assert.equal(write({ kind, content: [{ type: 'diff', path: path.join(wt, 'src/a.ts'), newText: 'y' }] }), 'once', String(kind));
    }
    assert.match(workspaceWriteViolation({ content: [{ type: 'diff', path: '/etc/hosts', newText: 'y' }] } as never, wt)!, /outside the worktree/);
    assert.match(workspaceWriteViolation({ content: [{ type: 'diff', newText: 'y' }] } as never, wt)!, /^the file change names a path that cannot be checked/);
    assert.equal(write({ kind: 'other', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] }), 'once');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/** An agent whose turn sends `steps`: an update, or a permission request (its answer kept in `answers`). */
function permissionAgent(steps: Array<{ update: Record<string, unknown> } | { ask: Record<string, unknown> }>) {
  const answers: Array<string | null> = [];
  const app = agent({ name: 'asking-agent' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'p1' }))
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId } = ctx.params;
      for (const step of steps) {
        if ('update' in step) {
          await ctx.client.notify('session/update', { sessionId, update: step.update } as never);
          continue;
        }
        const res = (await ctx.client.request('session/request_permission', {
          sessionId,
          toolCall: step.ask,
          options: [
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'rej', name: 'Reject', kind: 'reject_once' },
          ],
        } as never)) as { outcome: { outcome: string; optionId?: string } };
        answers.push(res.outcome.outcome === 'selected' ? res.outcome.optionId! : null);
      }
      return { stopReason: 'end_turn' };
    });
  return { app, answers };
}

test('ACP permission: a request that sends only part of its call is judged with what the call said before', async () => {
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-partial-')));
  try {
    fs.mkdirSync(path.join(wt, 'src'));
    const writeTurn = async (steps: Parameters<typeof permissionAgent>[0]) => {
      const fake = permissionAgent(steps);
      const events: RuntimeToolEvent[] = [];
      await runAcpClientTurn(fake.app, turnRequest({ permissionPolicy: 'workspace_write', onToolEvent: (e) => events.push(e) }), wt);
      return { answers: fake.answers, events };
    };
    // No kind in the request: the edit out of the worktree is still refused.
    const out = await writeTurn([
      { update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Write', kind: 'edit', locations: [{ path: '/etc/hosts' }], status: 'pending' } },
      { ask: { toolCallId: 'e1' } },
      { ask: { toolCallId: 'e1', title: 'Write it' } },
    ]);
    assert.deepEqual(out.answers, ['rej', 'rej']);
    assert.match(out.events.find((e) => e.phase === 'end')!.output!, /^Permission denied: the path "\/etc\/hosts" is outside/);
    // The kind in a later update, the path in the call: still refused.
    const later = await writeTurn([
      { update: { sessionUpdate: 'tool_call', toolCallId: 'e2', title: 'Write', locations: [{ path: '/etc/hosts' }], status: 'pending' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'e2', kind: 'edit' } },
      { ask: { toolCallId: 'e2', locations: null } },
    ]);
    assert.deepEqual(later.answers, ['rej']);
    // No locations in the request: an edit in the worktree is still allowed.
    const inside = await writeTurn([
      { update: { sessionUpdate: 'tool_call', toolCallId: 'e3', title: 'Edit', kind: 'edit', locations: [{ path: 'src/a.ts' }], status: 'pending' } },
      { ask: { toolCallId: 'e3', kind: 'edit' } },
      { ask: { toolCallId: 'e3' } },
    ]);
    assert.deepEqual(inside.answers, ['once', 'once']);
    // A request with nothing known before it is judged by itself (fail closed for an edit without a path).
    const unknown = await writeTurn([{ ask: { toolCallId: 'x1', kind: 'edit' } }, { ask: { toolCallId: 'x2' } }]);
    assert.deepEqual(unknown.answers, ['rej', 'once']);

    // read_only: a read whose request leaves out its kind is still a read.
    const fake = permissionAgent([
      { update: { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read', kind: 'read', status: 'pending' } },
      { ask: { toolCallId: 'r1' } },
      { ask: { toolCallId: 'r2' } },
    ]);
    await runAcpClientTurn(fake.app, turnRequest(), wt);
    assert.deepEqual(fake.answers, ['once', 'rej']);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('ACP events: a call ends once however often the agent ends it; a refusal and a title are scrubbed and bounded', async () => {
  const sys = 'TOP SECRET SYSTEM';
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-dupe-')));
  try {
    const evil = `/etc/\u001b[31m${sys}${'z'.repeat(6_000)}`;
    const fake = permissionAgent([
      { update: { sessionUpdate: 'tool_call', toolCallId: 'd1', title: `\u001b[1mGrep ${sys}`, kind: 'search', status: 'in_progress' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'completed' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'completed' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'failed', title: 'again' } },
      { update: { sessionUpdate: 'tool_call', toolCallId: 'd1', title: 'reborn', kind: 'search', status: 'completed' } },
      { update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Write', kind: 'edit', locations: [{ path: evil }], status: 'pending' } },
      { ask: { toolCallId: 'e1' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'failed' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'failed' } },
    ]);
    const events: RuntimeToolEvent[] = [];
    const out = await runAcpClientTurn(
      fake.app,
      turnRequest({ systemPrompt: sys, permissionPolicy: 'workspace_write', onToolEvent: (e) => events.push(e) }),
      wt,
    );
    assert.deepEqual(
      events.map((e) => `${e.phase}:${e.id}:${e.status ?? ''}`),
      ['start:d1:', 'end:d1:completed', 'start:e1:', 'end:e1:failed'],
    );
    assert.deepEqual(out.toolCalls.map((c) => c.result), ['completed', 'failed'], 'one record per call');
    const grep = events.find((e) => e.id === 'd1')!;
    assert.equal(grep.name, 'Grep [instructions redacted]');
    const refusal = events.find((e) => e.id === 'e1' && e.phase === 'end')!.output!;
    assert.match(refusal, /^Permission denied: /);
    assert.ok(!refusal.includes('\u001b') && !refusal.includes(sys), refusal.slice(0, 80));
    assert.ok(refusal.length <= 4_000, `bounded: ${refusal.length}`);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('ACP tool values: keys that would change a prototype are left out, and empty containers spend the budget', () => {
  const input = toolInputOf(JSON.parse('{"__proto__": {"polluted": true}, "constructor": 1, "prototype": 2, "ok": "yes"}'));
  assert.deepEqual(input, { ok: 'yes' });
  assert.equal(Object.getPrototypeOf(input), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  // 50 × 50 × 50 empty arrays: nothing but containers, which would be 250,000 characters if they cost nothing.
  const nested = toolInputOf({ many: Array.from({ length: 50 }, () => Array.from({ length: 50 }, () => Array.from({ length: 50 }, () => []))) });
  assert.ok(JSON.stringify(nested).length <= 5_000, `bounded: ${JSON.stringify(nested).length}`);
});

// ---------------------------------------------------------------------------
// A3: real usage and context window
// ---------------------------------------------------------------------------
function usageAgent(opts: { updates?: Array<Record<string, unknown>>; before?: Record<string, unknown>; promptUsage?: Record<string, unknown>; resume?: boolean }) {
  return agent({ name: 'usage-agent' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: opts.resume ? { resume: {} } : {} } }))
    .onRequest('session/new', () => ({ sessionId: 'u1' }))
    .onRequest('session/resume', async (ctx) => {
      // The session's state so far, reported while it is resumed.
      if (opts.before) await ctx.client.notify('session/update', { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'usage_update', ...opts.before } } as never);
      return {};
    })
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId } = ctx.params;
      await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } as never);
      for (const u of opts.updates ?? []) await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', ...u } } as never);
      return { stopReason: 'end_turn', ...(opts.promptUsage ? { usage: opts.promptUsage } : {}) } as never;
    });
}

test('ACP usage: usage_update is reported (context, window, per-turn cost); without it the turn is estimated with no window', async () => {
  const estimate = { inputTokens: 100, outputTokens: 20 };
  const reported = await runAcpClientTurn(
    usageAgent({ updates: [{ used: 1_000, size: 200_000 }, { used: 42_000, size: 200_000, cost: { amount: 0.25, currency: 'USD' } }] }),
    turnRequest(),
    '/tmp',
  );
  assert.deepEqual(reported.usage, { contextUsed: 42_000, contextWindow: 200_000, sessionCostUsd: 0.25, turnCostUsd: 0.25 });
  const usage = acpTurnUsage(reported.usage, estimate);
  assert.equal(usage.usageSource, 'reported');
  assert.equal(usage.contextUsed, 42_000);
  assert.equal(usage.contextWindow, 200_000);
  assert.equal(usage.costUsd, 0.25, 'a new session: its whole cost is this turn');
  assert.equal(usage.inputTokens, 100, 'token counts stay estimated when the agent sent none');

  const none = await runAcpClientTurn(usageAgent({}), turnRequest(), '/tmp');
  assert.deepEqual(none.usage, {});
  const estimated = acpTurnUsage(none.usage, estimate);
  assert.equal(estimated.usageSource, 'estimated');
  assert.equal(estimated.contextWindow, undefined);
  assert.equal(estimated.contextUsed, undefined);
  assert.equal(estimated.costUsd, 0);

  // Cost is cumulative per session: a resumed turn costs its change; with no earlier report its share is unknown.
  const resumed = await runAcpClientTurn(
    usageAgent({ resume: true, before: { used: 10, size: 100, cost: { amount: 1.5, currency: 'USD' } }, updates: [{ used: 20, size: 100, cost: { amount: 1.75, currency: 'usd' } }] }),
    turnRequest({ externalSessionId: 'u1' }),
    '/tmp',
  );
  assert.equal(resumed.usage.turnCostUsd, 0.25);
  const unknown = await runAcpClientTurn(
    usageAgent({ resume: true, updates: [{ used: 20, size: 100, cost: { amount: 1.75, currency: 'USD' } }] }),
    turnRequest({ externalSessionId: 'u1' }),
    '/tmp',
  );
  assert.equal(unknown.usage.turnCostUsd, undefined);
  assert.equal(acpTurnUsage(unknown.usage, estimate).costUsd, 0);
  assert.equal(unknown.usage.sessionCostUsd, 1.75);

  // Another currency is not counted as dollars; a window of 0 is no window.
  const odd = await runAcpClientTurn(
    usageAgent({ updates: [{ used: 5, size: 0, cost: { amount: 3, currency: 'EUR' } }] }),
    turnRequest(),
    '/tmp',
  );
  assert.deepEqual(odd.usage, { contextUsed: 5 });
  assert.equal(readUsageUpdate({ used: 'many', size: 10 }), null, 'malformed figures are not trusted');
  assert.equal(readUsageUpdate({ used: -1, size: 10 }), null);

  // PromptResponse.usage (ACP unstable) gives the token counts.
  const tokens = await runAcpClientTurn(
    usageAgent({ promptUsage: { totalTokens: 1_300, inputTokens: 1_000, outputTokens: 300, cachedReadTokens: 800 } }),
    turnRequest(),
    '/tmp',
  );
  const counted = acpTurnUsage(tokens.usage, estimate);
  assert.deepEqual(
    [counted.inputTokens, counted.outputTokens, counted.cacheReadTokens, counted.cacheWriteTokens, counted.usageSource],
    [1_000, 300, 800, 0, 'reported'],
  );
});

// ---------------------------------------------------------------------------
// A10: the system prompt as a system prompt
// ---------------------------------------------------------------------------
test('ACP system prompt: sent natively in append mode when the agent advertises it, else as <instructions> in the first message', async () => {
  const run = async (caps: Record<string, unknown>, over: Partial<RuntimeTurnRequest> = {}) => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const app = agent({ name: 'sys-agent' })
      .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: caps } }))
      .onRequest('session/new', (ctx) => {
        calls.push({ method: 'session/new', params: ctx.params as never });
        return { sessionId: 'n1' };
      })
      .onRequest('session/resume', (ctx) => {
        calls.push({ method: 'session/resume', params: ctx.params as never });
        return {};
      })
      .onRequest('session/prompt', (ctx) => {
        calls.push({ method: 'session/prompt', params: ctx.params as never });
        return { stopReason: 'end_turn' };
      });
    const out = await runAcpClientTurn(app, turnRequest({ systemPrompt: 'BE A WORKER', ...over }), '/tmp');
    return { calls, out };
  };
  const native = await run({ systemPrompt: {} });
  const created = native.calls.find((c) => c.method === 'session/new')!;
  assert.deepEqual(created.params.systemPrompt, { mode: 'append', content: [{ type: 'text', text: 'BE A WORKER' }] });
  assert.ok(!native.out.prompt.includes('<instructions>') && !native.out.prompt.includes('BE A WORKER'));
  assert.ok(native.out.prompt.includes('first'));

  // A resumed session is sent the same value it was created with.
  const resumed = await run({ systemPrompt: {}, resume: {} }, { externalSessionId: 'n1' });
  assert.deepEqual(resumed.calls.find((c) => c.method === 'session/resume')!.params.systemPrompt, created.params.systemPrompt);

  // Not advertised (absent or null): the current behaviour.
  for (const caps of [{}, { systemPrompt: null }]) {
    const fallback = await run(caps);
    assert.equal(fallback.calls.find((c) => c.method === 'session/new')!.params.systemPrompt, undefined);
    assert.ok(fallback.out.prompt.startsWith('<instructions>\nBE A WORKER\n</instructions>'));
  }
  // Nothing to send: no systemPrompt field even when advertised.
  const blank = await run({ systemPrompt: {} }, { systemPrompt: '  ' });
  assert.equal(blank.calls.find((c) => c.method === 'session/new')!.params.systemPrompt, undefined);
});

test('ACP system prompt: a resume that fails falls back to session/new with the native system prompt and the whole transcript', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const app = agent({ name: 'stale-agent' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: { resume: {}, systemPrompt: {} } } }))
    .onRequest('session/resume', (ctx) => {
      calls.push({ method: 'session/resume', params: ctx.params as never });
      throw new Error('no such session');
    })
    .onRequest('session/new', (ctx) => {
      calls.push({ method: 'session/new', params: ctx.params as never });
      return { sessionId: 'fresh' };
    })
    .onRequest('session/prompt', (ctx) => {
      calls.push({ method: 'session/prompt', params: ctx.params as never });
      return { stopReason: 'end_turn' };
    });
  const out = await runAcpClientTurn(
    app,
    turnRequest({ systemPrompt: 'BE A WORKER', externalSessionId: 'stale', resumeMessages: [{ role: 'user', content: 'only-new' }] }),
    '/tmp',
  );
  assert.deepEqual(calls.map((c) => c.method), ['session/resume', 'session/new', 'session/prompt']);
  const native = { mode: 'append', content: [{ type: 'text', text: 'BE A WORKER' }] };
  assert.deepEqual(calls[0]!.params.systemPrompt, native);
  assert.deepEqual(calls[1]!.params.systemPrompt, native, 'the new session gets the system prompt natively');
  assert.equal(out.resumeFailed, true);
  assert.equal(out.externalSessionId, 'fresh');
  assert.ok(!out.prompt.includes('<instructions>') && !out.prompt.includes('BE A WORKER'));
  assert.ok(out.prompt.includes('first') && out.prompt.includes('second') && !out.prompt.includes('only-new'), 'the whole transcript');
});

test('ACP system prompt: a whitespace-only one sends no empty <instructions>', async () => {
  const app = agent({ name: 'plain' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'w1' }))
    .onRequest('session/prompt', () => ({ stopReason: 'end_turn' }));
  const out = await runAcpClientTurn(app, turnRequest({ systemPrompt: ' \n\t ' }), '/tmp');
  assert.ok(!out.prompt.includes('<instructions>'));
  assert.ok(out.prompt.startsWith('[USER]:\nfirst'));
});

test('ACP usage: an update without cost keeps the cost before it; a report before the turn is not the turn\'s usage', async () => {
  const keep = await runAcpClientTurn(
    usageAgent({ updates: [{ used: 1_000, size: 200_000, cost: { amount: 0.4, currency: 'USD' } }, { used: 2_000, size: 200_000 }] }),
    turnRequest(),
    '/tmp',
  );
  assert.deepEqual(keep.usage, { contextUsed: 2_000, contextWindow: 200_000, sessionCostUsd: 0.4, turnCostUsd: 0.4 });

  // Resumed with a report of the session so far, and nothing reported during the turn: no context or cost after it.
  const stale = await runAcpClientTurn(
    usageAgent({ resume: true, before: { used: 10, size: 100, cost: { amount: 1.5, currency: 'USD' } } }),
    turnRequest({ externalSessionId: 'u1' }),
    '/tmp',
  );
  assert.deepEqual(stale.usage, {});
  assert.equal(acpTurnUsage(stale.usage, { inputTokens: 1, outputTokens: 1 }).usageSource, 'estimated');

  // The cost before the turn still counts its share, though the turn's own update leaves cost out after one that had it.
  const share = await runAcpClientTurn(
    usageAgent({
      resume: true,
      before: { used: 10, size: 100, cost: { amount: 1.5, currency: 'USD' } },
      updates: [{ used: 15, size: 100, cost: { amount: 1.6, currency: 'USD' } }, { used: 20, size: 100 }],
    }),
    turnRequest({ externalSessionId: 'u1' }),
    '/tmp',
  );
  assert.equal(share.usage.contextUsed, 20);
  assert.equal(share.usage.sessionCostUsd, 1.6);
  assert.ok(Math.abs(share.usage.turnCostUsd! - 0.1) < 1e-9);
});

// ---------------------------------------------------------------------------
// A7: the full turn event stream
// ---------------------------------------------------------------------------
test('ACP events: thoughts stream apart from text; tool calls carry id, kind, input and output, bounded and scrubbed', async () => {
  const app = agent({ name: 'eventful' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'ev1' }))
    .onRequest('session/prompt', async (ctx) => {
      const { sessionId } = ctx.params;
      const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);
      await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me look ' } });
      await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'at it.' } });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read a.ts', kind: 'read', status: 'pending' });
      // The input comes in a later update; the secret system prompt is echoed in it.
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', rawInput: { path: 'a.ts', note: 'TOP SECRET SYSTEM' } });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', rawOutput: `\u001b[31m${'x'.repeat(10_000)}` });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Run tests', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } });
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: '1 failing' } }, { type: 'diff', path: 'a.ts', newText: 'y' }],
      });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'j1', title: 'Json', kind: 'other', status: 'completed', rawOutput: { echo: 'TOP SECRET SYSTEM' } });
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
      return { stopReason: 'end_turn' };
    });
  const thoughts: string[] = [];
  const events: RuntimeToolEvent[] = [];
  const out = await runAcpClientTurn(
    app,
    turnRequest({ systemPrompt: 'TOP SECRET SYSTEM', onThoughtDelta: (d) => thoughts.push(d), onToolEvent: (e) => events.push(e) }),
    '/tmp',
  );
  assert.equal(out.text, 'Done.', 'thoughts are not part of the reply');
  assert.deepEqual(thoughts, ['Let me look ', 'at it.']);
  assert.deepEqual(
    events.map((e) => [e.phase, e.id, e.name, e.kind, e.status]),
    [
      ['start', 'r1', 'Read a.ts', 'read', undefined],
      ['end', 'r1', 'Read a.ts', 'read', 'completed'],
      ['start', 'c1', 'Run tests', 'execute', undefined],
      ['end', 'c1', 'Run tests', 'execute', 'failed'],
      ['start', 'j1', 'Json', 'other', undefined],
      ['end', 'j1', 'Json', 'other', 'completed'],
    ],
  );
  assert.equal(events[5]!.output, '{"echo":"[instructions redacted]"}');
  const readEnd = events[1]!;
  assert.deepEqual(readEnd.input, { path: 'a.ts', note: '[instructions redacted]' });
  assert.ok(readEnd.output!.length <= 4_000 && readEnd.output!.startsWith('xxx') && readEnd.output!.endsWith('…'), 'bounded, ANSI stripped');
  assert.deepEqual(events[2]!.input, { command: 'npm test' });
  assert.equal(events[3]!.output, '1 failing\n[diff a.ts]');
  assert.deepEqual(out.toolCalls.map((t) => [t.name, t.result]), [['Read a.ts', 'completed'], ['Run tests', 'failed'], ['Json', 'completed']]);
});

test('ACP events: every open tool call is settled on every terminal path (completion, error, stop)', async () => {
  const opening = (finish: 'end_turn' | 'throw' | 'hang', release?: Promise<void>) =>
    agent({ name: 'opening' })
      .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
      .onRequest('session/new', () => ({ sessionId: 'o1' }))
      .onRequest('session/prompt', async (ctx) => {
        const { sessionId } = ctx.params;
        const update = (u: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update: u } as never);
        await update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Edit', kind: 'edit', status: 'in_progress' });
        await update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'Grep', kind: 'search', status: 'pending' });
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' });
        if (finish === 'throw') throw new Error('agent crashed');
        if (finish === 'hang') await release;
        // A late update for a settled call is never reported.
        if (finish === 'hang') await update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' });
        return { stopReason: 'end_turn' };
      });
  const ends = (events: RuntimeToolEvent[]) => events.filter((e) => e.phase === 'end').map((e) => `${e.id}:${e.status}`);

  const done: RuntimeToolEvent[] = [];
  await runAcpClientTurn(opening('end_turn'), turnRequest({ onToolEvent: (e) => done.push(e) }), '/tmp');
  assert.deepEqual(ends(done), ['b:completed', 'a:unfinished']);

  const failed: RuntimeToolEvent[] = [];
  await assert.rejects(runAcpClientTurn(opening('throw'), turnRequest({ onToolEvent: (e) => failed.push(e) }), '/tmp'), /Internal error|agent crashed/);
  assert.deepEqual(ends(failed), ['b:completed', 'a:interrupted']);

  // A caller that gives up on the turn (as AcpRuntime does on abort, timeout or exit) settles the calls it holds.
  const stopped: RuntimeToolEvent[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const ac = new AbortController();
  const tools = new AcpToolCalls((e) => stopped.push(e));
  const turn = runAcpClientTurn(opening('hang', held), turnRequest({ signal: ac.signal }), '/tmp', tools);
  while (stopped.length < 3) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  tools.settle('cancelled');
  release();
  await turn;
  assert.deepEqual(ends(stopped), ['b:completed', 'a:cancelled']);
  assert.equal(stopped.filter((e) => e.id === 'a' && e.phase === 'end').length, 1, 'settled once; nothing after');
});

// ---------------------------------------------------------------------------
// MCP: live HTTP JSON-RPC endpoint /mcp/:token
// ---------------------------------------------------------------------------
test('MCP: initialize, tools/list, tools/call and token rejection over the live /mcp/:token endpoint', async () => {
  const { app, store, context, mcpRegistry } = createApp({ dbPath: ':memory:' });
  const project = store.createProject({ name: 'MCP', repoPath: '/tmp/al-mcp-test' });
  const task = store.createTask({ projectId: project.id, title: 'Build thing' });

  store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'checkout', title: 'Checkout Spec', content: 'Payments use idempotency keys everywhere.', authorId: 'human:t', approve: true });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'spec', slug: 'draft', title: 'Draft Spec', content: 'Secret unapproved idempotency plan.', authorId: 'human:t' });
  store.upsertBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory\n- Always use idempotency keys.', authorId: 'human:t', approve: true });
  const hugeLog = Array.from({ length: 200 }, (_, i) => `line ${i + 1}: ${i === 150 ? 'NEEDLE_FAILURE' : 'ok'}`).join('\n');
  const vaulted = context.vault.captureIfLarge({ projectId: project.id, sourceTool: 't', label: 'log', rawContent: hugeLog, inlineLimit: 100 });
  assert.ok(vaulted.handle);

  const session = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: `agent:worker:${task.id}` });
  const rpc = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/mcp/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc(session.token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { id: number; result: { content: Array<{ text: string }>; isError: boolean } };
    assert.equal(json.id, 7);
    return json.result;
  };

  // initialize negotiates a supported protocol version
  const init = (await (await rpc(session.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json()) as {
    result: { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string } };
  };
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.capabilities.tools);
  assert.equal(init.result.serverInfo.name, 'assembly-line');

  // initialized notification: 202, no body
  const note = await rpc(session.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);

  const list = (await (await rpc(session.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['blueprint_read', 'blueprint_search', 'context_query', 'memory_propose', 'request_decision']);

  // context_query hits the vault
  const q = await call('context_query', { handle: vaulted.handle, query: 'NEEDLE_FAILURE' });
  assert.equal(q.isError, false);
  assert.ok(q.content[0]!.text.includes('151: line 151: NEEDLE_FAILURE'));

  // blueprint_search sees approved docs + memory, never the unapproved draft
  const search = await call('blueprint_search', { query: 'idempotency' });
  assert.ok(search.content[0]!.text.includes('spec/checkout'));
  assert.ok(search.content[0]!.text.includes('memory/memory'));
  assert.ok(!search.content[0]!.text.includes('draft'));

  // blueprint_read: list, read, and refusal for unapproved
  assert.ok((await call('blueprint_read', {})).content[0]!.text.includes('spec/checkout'));
  assert.ok((await call('blueprint_read', { kind: 'memory', slug: 'memory' })).content[0]!.text.includes('Always use idempotency keys'));
  assert.ok((await call('blueprint_read', { kind: 'spec', slug: 'draft' })).content[0]!.text.includes('No readable'));

  // request_decision creates a Sacred Inbox decision attributed to the agent
  const dec = await call('request_decision', {
    title: 'Which payment provider?',
    body: 'Spec is silent.',
    options: [{ id: 'stripe', label: 'Stripe', consequence: 'Fast', recommended: true }],
  });
  assert.equal(dec.isError, false);
  const decisions = store.listInbox(project.id).filter((i) => i.kind === 'decision' && i.title === 'Which payment provider?');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.requestedBy, `agent:worker:${task.id}`);
  assert.equal(decisions[0]!.entityId, task.id);
  assert.equal(decisions[0]!.options[0]!.id, 'stripe');

  // Invalid tool args are a tool error, not a transport error
  assert.equal((await call('request_decision', { title: '' })).isError, true);

  // memory_propose is staged in the Inbox with a structured payload; memory.md is untouched until accepted
  const memBefore = store.getBlueprintDocBySlug(project.id, 'memory', 'memory')!.content;
  const prop = await call('memory_propose', { convention: 'Use idempotency keys', rationale: 'Retries double-charged once' });
  assert.equal(prop.isError, false);
  const proposal = store.listInbox(project.id).find((i) => i.title.startsWith('Memory proposal:'));
  assert.deepEqual(proposal?.payload, { type: 'memory_proposal', convention: 'Use idempotency keys', rationale: 'Retries double-charged once' });
  assert.deepEqual(proposal?.options.map((o) => o.id), ['add_memory', 'reject']);
  assert.equal(store.getBlueprintDocBySlug(project.id, 'memory', 'memory')!.content, memBefore);

  // JSON-RPC protocol errors
  const unknownMethod = (await (await rpc(session.token, { jsonrpc: '2.0', id: 3, method: 'nope' })).json()) as { error: { code: number } };
  assert.equal(unknownMethod.error.code, -32601);
  const unknownTool = (await (await rpc(session.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rm_rf' } })).json()) as { error: { code: number } };
  assert.equal(unknownTool.error.code, -32602);
  assert.equal((await app.request(`/mcp/${session.token}`, { method: 'POST', body: '{not json' })).status, 400);
  assert.equal((await app.request(`/mcp/${session.token}`)).status, 405);

  // Auth: unknown token, mismatched bearer, matching bearer, revoked, expired
  const ping = { jsonrpc: '2.0', id: 9, method: 'ping' };
  assert.equal((await rpc('deadbeef', ping)).status, 401);
  assert.equal((await rpc(session.token, ping, { Authorization: 'Bearer other' })).status, 401);
  assert.equal((await rpc(session.token, ping, { Authorization: `Bearer ${session.token}` })).status, 200);

  const shortLived = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: 'agent:x' }, 5);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await rpc(shortLived.token, ping)).status, 401);

  session.revoke();
  assert.equal((await rpc(session.token, ping)).status, 401);
});

test('MCP: a real listening server hands out a working per-turn URL and revokes it on close()', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  const project = instance.store.createProject({ name: 'Live', repoPath: '/tmp/al-mcp-live' });
  const task = instance.store.createTask({ projectId: project.id, title: 'T' });
  const running = instance.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    // Same factory the BuildOrchestrator receives (via the app's createMcpSession wiring).
    const handle = instance.createMcpSession({ projectId: project.id, taskId: task.id, actor: 'agent:worker:t' });
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{48}$/);

    const post = (url: string) =>
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const live = await post(handle.url);
    assert.equal(live.status, 200);
    assert.equal(((await live.json()) as { result: { tools: unknown[] } }).result.tools.length, 5);

    handle.close();
    handle.close(); // idempotent
    assert.equal((await post(handle.url)).status, 401);
    assert.equal(instance.mcpRegistry.size, 0);
  } finally {
    await running.close();
  }
});

// ---------------------------------------------------------------------------
// Verifier: bounded, loopback-only live-URL check with vaulted output
// ---------------------------------------------------------------------------
async function withServer<T>(handler: http.RequestListener, fn: (base: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Verifier: splitCommandSafe groups quoted args and rejects shell syntax', () => {
  assert.deepEqual(splitCommandSafe('npm run  test'), ['npm', 'run', 'test']);
  assert.deepEqual(splitCommandSafe('node -e "process.exit(0)"'), ['node', '-e', 'process.exit(0)']);
  assert.deepEqual(splitCommandSafe("echo 'a b' \"\""), ['echo', 'a b', '']);
  for (const bad of ['a; b', 'a && b', 'a | b', 'a > f', 'a $(b)', 'a `b`', 'a "$HOME"', 'a\\b', 'a\nb', '(a)', 'a "b', '   ']) {
    assert.throws(() => splitCommandSafe(bad), Error, bad);
  }
});

test('Verifier: loopback-only HTTP check vaults full output; failures, redirects and non-loopback are rejected', async () => {
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const project = store.createProject({ name: 'V', repoPath: '/tmp/al-verify-test' });
  const base = { projectId: project.id, sessionId: null, context, retryDelayMs: 5 };

  const bigBody = `<html>${'x'.repeat(5_000)}\nMARKER_IN_BODY</html>`;
  await withServer(
    (req, res) => {
      if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://example.com/' }).end();
      if (req.url === '/boom') return void res.writeHead(500).end('kaboom');
      res.writeHead(200, { 'content-type': 'text/html' }).end(bigBody);
    },
    async (origin) => {
      // Passing check: large body is vaulted, summary stays small
      const ok = await verifyHttpEndpoint({ ...base, url: `${origin}/`, attempts: 1 });
      assert.equal(ok.length, 1);
      assert.equal(ok[0]!.passed, true);
      assert.ok(ok[0]!.summary.includes('HTTP 200'));
      assert.ok(ok[0]!.vaultHandle);
      assert.ok(context.vault.query(project.id, { handle: ok[0]!.vaultHandle, query: 'MARKER_IN_BODY' }).includes('MARKER_IN_BODY'));

      // 500 fails after bounded retries
      const bad = await verifyHttpEndpoint({ ...base, url: `${origin}/boom`, attempts: 2 });
      assert.equal(bad[0]!.passed, false);
      assert.ok(bad[0]!.summary.includes('HTTP 500'));

      // Redirects are never followed (no hop off loopback); a 302 is not a pass
      const redirect = await verifyHttpEndpoint({ ...base, url: `${origin}/redirect`, attempts: 1 });
      assert.equal(redirect[0]!.passed, false);
      assert.ok(redirect[0]!.summary.includes('HTTP 302'));

      // Browser hook runs only after the HTTP check passes, and its log is vaulted
      let seen = '';
      const withBrowser = await verifyHttpEndpoint({
        ...base,
        url: `${origin}/`,
        attempts: 1,
        browserCheck: async (u) => {
          seen = u;
          return { passed: false, output: `console.error: boom\n${'y'.repeat(4_000)}` };
        },
      });
      assert.equal(seen, `${origin}/`);
      assert.equal(withBrowser.length, 2);
      assert.equal(withBrowser[1]!.kind, 'playwright');
      assert.equal(withBrowser[1]!.passed, false);
      assert.ok(withBrowser[1]!.vaultHandle);

      let hookRan = false;
      await verifyHttpEndpoint({ ...base, url: `${origin}/boom`, attempts: 1, browserCheck: async () => ((hookRan = true), { passed: true, output: '' }) });
      assert.equal(hookRan, false);

      // A skipped browser check is a visible pass, not a failure
      const skipped = await verifyHttpEndpoint({ ...base, url: `${origin}/`, attempts: 1, browserCheck: async () => ({ passed: true, skipped: true, output: 'not installed' }) });
      assert.ok(skipped[1]!.summary.startsWith('Skipped'));
    },
  );

  // Non-loopback / bad URLs fail closed without any network request
  for (const url of ['http://example.com/', 'ftp://127.0.0.1/', 'http://user:pw@127.0.0.1/', 'not a url']) {
    const res = await verifyHttpEndpoint({ ...base, url });
    assert.equal(res[0]!.passed, false, url);
  }
  assert.equal(parseLoopbackUrl('http://localhost:3000/health').hostname, 'localhost');
  assert.equal(parseLoopbackUrl('http://[::1]:3000/').hostname, '[::1]');

  // Connection refused is a failure, not a throw
  const refused = await verifyHttpEndpoint({ ...base, url: 'http://127.0.0.1:1/', attempts: 1 });
  assert.equal(refused[0]!.passed, false);
});

// ---------------------------------------------------------------------------
// Orchestrator wiring: per-turn MCP session lifecycle + verifyUrl in the pipeline
// ---------------------------------------------------------------------------
test('Orchestrator: Tier 2 worker turns get a per-turn MCP session closed in finally; verifyUrl joins the verification suite', async () => {
  const inner = new DefaultRuntimeRegistry();
  const workerCalls: Array<{ url?: string; token?: string }> = [];
  let failWorker = false;
  const runtime: RuntimeRegistry = {
    detectProviders: (k) => inner.detectProviders(k),
    familyOf: (p) => inner.familyOf(p),
    tierOf: () => 'managed_cli',
    runTurn: async (req) => {
      if (req.tools) {
        workerCalls.push({ url: req.mcpServerUrl, token: req.mcpBearerToken });
        if (failWorker) throw new Error('worker crashed');
      }
      return inner.runTurn(req);
    },
  };

  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const opened: string[] = [];
  const closed: string[] = [];
  await withServer(
    (_req, res) => void res.writeHead(200).end('ok'),
    async (origin) => {
      const project = store.createProject({
        name: 'Wired',
        repoPath: '/tmp/al-orchestrator-wiring-nonexistent',
        settings: { verifyUrl: `${origin}/health`, playwrightEnabled: true },
      });
      const build = new BuildOrchestrator({
        store,
        runtime,
        context,
        createMcpSession: (req) => {
          const token = `tok-${opened.length}`;
          opened.push(`${req.projectId}:${req.taskId}:${req.actor}`);
          return { url: `http://127.0.0.1:9/mcp/${token}`, token, close: () => void closed.push(token) };
        },
        browserCheck: async () => ({ passed: true, output: 'fine' }),
      });

      const ok = store.createTask({ projectId: project.id, title: 'Happy path' });
      const done = await build.runTask(ok.id);
      assert.equal(workerCalls[0]!.url, 'http://127.0.0.1:9/mcp/tok-0');
      assert.equal(workerCalls[0]!.token, 'tok-0');
      assert.deepEqual(closed, ['tok-0']);
      assert.deepEqual(
        done.verifications.map((v) => [v.kind, v.passed]),
        [['http', true], ['playwright', true]],
      );

      // A crashing worker still revokes its token
      failWorker = true;
      const bad = store.createTask({ projectId: project.id, title: 'Crash path' });
      await assert.rejects(build.runTask(bad.id), /worker crashed/);
      assert.deepEqual(closed, ['tok-0', 'tok-1']);
      // …and the task is never stranded mid-build: it is blocked with the reason recorded.
      const crashed = store.getTask(bad.id)!;
      assert.equal(crashed.status, 'blocked');
      assert.match(crashed.blockedReason ?? '', /worker turn: worker crashed/);
    },
  );
});
