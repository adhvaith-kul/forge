import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ACP_DRIVERS,
  AntigravityAuthDriver,
  CLI_SCRUBBED_ENV,
  ClaudeAuthDriver,
  CodexAuthDriver,
  MANAGED_ADAPTERS,
  ProviderAuthFlows,
  ProviderInstalls,
  acpDrivers,
  adapterInstallCommand,
  adapterInstallDir,
  httpsTokens,
  installedBinEntry,
  lineSplitter,
  npmSpawnCommand,
  runShell,
  antigravityLoginResponse,
  createProviderSetup,
  deriveReadiness,
  detectAcpProvider,
  detectAllProviders,
  installAdapter,
  parseClaudeAuthStatus,
  parseCodexLoginStatus,
  readAdapterReceipt,
  resolveAdapterCommand,
  resolveDriverCommand,
  vendorSignInUrl,
  writeAdapterReceipt,
  type CommandResult,
  type CommandRunner,
  type InteractiveProcess,
  type InteractiveSpawner,
  type NpmRunner,
  type ProviderAuthDriver,
  type ResolveDeps,
} from '#runtime';
import { SCRUBBED_API_KEY_ENV } from '#runtime/acp-runtime';
import type { ProviderAuthState, ProviderStatus } from '#shared';
import { createApp } from '../apps/server/src/app.ts';
import * as runtimeModule from '#runtime';
import { newerState, primaryAction, readinessOf } from '../apps/web/src/components/providers/providerReadiness.ts';

const CLAUDE = MANAGED_ADAPTERS['claude-acp'];
const CODEX = MANAGED_ADAPTERS['codex-acp'];

function tmpDir(t: test.TestContext, prefix = 'al-provider-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An npm stand-in that lays out what `npm install --prefix <dir> <pkg>@<version>` would. */
function fakeNpm(calls: string[][], opts: { version?: string; exitCode?: number } = {}): NpmRunner {
  return async (args) => {
    calls.push([...args]);
    if ((opts.exitCode ?? 0) !== 0) return opts.exitCode!;
    const prefix = args[args.indexOf('--prefix') + 1]!;
    const spec = args.at(-1)!;
    const name = spec.slice(0, spec.lastIndexOf('@'));
    const pkgDir = path.join(prefix, 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    const bin = name.endsWith('codex-acp') ? 'codex-acp' : 'claude-agent-acp';
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version: opts.version ?? spec.slice(spec.lastIndexOf('@') + 1), bin: { [bin]: 'dist/index.js' } }));
    fs.writeFileSync(path.join(pkgDir, 'dist', 'index.js'), '// adapter\n');
    return 0;
  };
}

function whichFrom(found: Record<string, string>): ResolveDeps['which'] {
  return async (bin) => found[bin] ?? null;
}

// ---------------------------------------------------------------------------
// A2: pinned managed adapter installs and receipts
// ---------------------------------------------------------------------------

test('installAdapter runs the pinned npm install into <toolsDir>/<agentId>/<version>/ and writes a receipt', async (t) => {
  const toolsDir = tmpDir(t);
  const calls: string[][] = [];
  const receipt = await installAdapter(toolsDir, CODEX, { npm: fakeNpm(calls), now: () => new Date('2026-12-01T00:00:00Z') });
  assert.equal(calls.length, 1);
  const args = calls[0]!;
  assert.deepEqual([args[0], ...args.slice(2)], ['install', args[2], '--no-audit', '--no-fund', '@agentclientprotocol/codex-acp@2.13.0']);
  assert.equal(args[1], '--prefix');
  assert.equal(receipt.version, '2.13.0');
  assert.equal(receipt.entry, path.join('node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'));
  const dir = adapterInstallDir(toolsDir, CODEX);
  assert.equal(dir, path.join(toolsDir, 'codex-acp', '2.13.0'));
  assert.ok(fs.existsSync(path.join(dir, 'receipt.json')));
  assert.deepEqual(readAdapterReceipt(toolsDir, CODEX), receipt);
  // No staging folders are left beside it.
  assert.deepEqual(fs.readdirSync(path.join(toolsDir, 'codex-acp')), ['2.13.0']);
});

test('a failed or wrong-version npm install leaves no receipt and no install folder', async (t) => {
  const toolsDir = tmpDir(t);
  await assert.rejects(installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([], { exitCode: 1 }) }), /failed/);
  await assert.rejects(installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([], { version: '0.1.0' }) }), /did not install/);
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  assert.deepEqual(fs.readdirSync(path.join(toolsDir, 'claude-acp')), []);
});

test('readAdapterReceipt refuses a receipt for another version, a malformed one, or an entry outside the install', async (t) => {
  const toolsDir = tmpDir(t);
  await installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([]) });
  const dir = adapterInstallDir(toolsDir, CLAUDE);
  const good = readAdapterReceipt(toolsDir, CLAUDE)!;
  writeAdapterReceipt(dir, { ...good, version: '9.9.9' });
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  writeAdapterReceipt(dir, { ...good, entry: '../../../../etc/passwd' });
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  fs.writeFileSync(path.join(dir, 'receipt.json'), '{not json');
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  writeAdapterReceipt(dir, good);
  assert.deepEqual(readAdapterReceipt(toolsDir, CLAUDE), good);
});

test('adapter resolution order: binary on PATH, then the managed pinned install (run with node), then pinned npx', async (t) => {
  const toolsDir = tmpDir(t);
  const deps = (found: Record<string, string>): ResolveDeps => ({ which: whichFrom(found), toolsDir, nodePath: '/node', platform: 'darwin' });

  // Nothing at all.
  assert.equal(await resolveAdapterCommand(CLAUDE, deps({})), null);
  // Only npx: pinned, never a bare package name.
  assert.deepEqual(await resolveAdapterCommand(CLAUDE, deps({ npx: '/bin/npx' })), {
    bin: '/bin/npx',
    args: ['-y', '@agentclientprotocol/claude-agent-acp@0.115.0'],
    source: 'npx',
  });
  // A managed install wins over npx and runs with node directly.
  await installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([]) });
  const managed = await resolveAdapterCommand(CLAUDE, deps({ npx: '/bin/npx' }));
  assert.equal(managed?.source, 'managed');
  assert.equal(managed?.bin, '/node');
  assert.equal(managed?.args[0], path.join(adapterInstallDir(toolsDir, CLAUDE), 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'));
  // A binary on PATH wins over both.
  assert.deepEqual(await resolveAdapterCommand(CLAUDE, deps({ npx: '/bin/npx', 'claude-agent-acp': '/usr/local/bin/claude-agent-acp' })), {
    bin: '/usr/local/bin/claude-agent-acp',
    args: [],
    source: 'path',
  });
});

test('A1: Codex runs the maintained @agentclientprotocol/codex-acp, pinned, driving the detected codex binary', async () => {
  const deps = { which: whichFrom({ codex: '/opt/bin/codex', npx: '/bin/npx' }), toolsDir: null, nodePath: '/node', platform: 'darwin' as const };
  assert.deepEqual(await resolveDriverCommand('codex-acp', deps), {
    bin: '/usr/bin/env',
    args: ['CODEX_PATH=/opt/bin/codex', '/bin/npx', '-y', '@agentclientprotocol/codex-acp@2.13.0'],
    source: 'npx',
  });
  // No codex CLI: no command at all.
  assert.equal(await resolveDriverCommand('codex-acp', { ...deps, which: whichFrom({ npx: '/bin/npx' }) }), null);
  const src = fs.readFileSync(new URL('../packages/runtime/src/drivers.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('@zed-industries/codex-acp'), 'the archived Zed adapter is gone');
});

test('A1: Antigravity is never looked up in another application’s private folders', async () => {
  const saved = process.env.AL_ANTIGRAVITY_BIN;
  delete process.env.AL_ANTIGRAVITY_BIN;
  try {
    const deps = { which: whichFrom({}), toolsDir: null, nodePath: '/node', platform: 'darwin' as const };
    assert.equal(await resolveDriverCommand('antigravity-acp', deps), null);
    assert.deepEqual(await resolveDriverCommand('antigravity-acp', { ...deps, which: whichFrom({ agy: '/u/agy' }) }), { bin: '/u/agy', args: ['acp'], source: 'cli' });
    const src = fs.readFileSync(new URL('../packages/runtime/src/drivers.ts', import.meta.url), 'utf8');
    assert.ok(!src.includes("'.t3'"), 'no ~/.t3 scan');
  } finally {
    if (saved !== undefined) process.env.AL_ANTIGRAVITY_BIN = saved;
  }
});

// ---------------------------------------------------------------------------
// A5: status parsing and readiness
// ---------------------------------------------------------------------------

test('claude auth status --json: only loggedIn decides; never a token field; unknown on anything odd', () => {
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":true,"email":"a@b.example","authMethod":"claude.ai"}', 0), { status: 'authenticated', label: 'a@b.example' });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","accessToken":"secret"}', 0), { status: 'authenticated', label: 'claude.ai' });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":false}', 1), { status: 'unauthenticated', label: null });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":true}', 1), { status: 'unknown', label: null });
  assert.deepEqual(parseClaudeAuthStatus('{"loggedIn":"yes"}', 0), { status: 'unknown', label: null });
  assert.deepEqual(parseClaudeAuthStatus('Logged in', 0), { status: 'unknown', label: null });
  assert.deepEqual(parseClaudeAuthStatus('[true]', 0), { status: 'unknown', label: null });
  assert.deepEqual(parseClaudeAuthStatus('', 0), { status: 'unknown', label: null });
});

test('codex login status: ChatGPT / API key (key text never kept) / Not logged in / unknown', () => {
  assert.deepEqual(parseCodexLoginStatus('Logged in using ChatGPT\n', 0), { status: 'authenticated', label: 'ChatGPT' });
  const apiKey = parseCodexLoginStatus('\u001b[1mLogged in using an API key - sk-proj-***ABCD\u001b[0m', 0);
  assert.deepEqual(apiKey, { status: 'authenticated', label: 'API key' });
  assert.deepEqual(parseCodexLoginStatus('Not logged in\n', 1), { status: 'unauthenticated', label: null });
  assert.deepEqual(parseCodexLoginStatus('Logged in using ChatGPT', 2), { status: 'unknown', label: null });
  assert.deepEqual(parseCodexLoginStatus('error: config broken', 1), { status: 'unknown', label: null });
});

test('readiness rule: installed but signed out is signIn (never ready); unknown sign-in does not block', () => {
  const base = { installed: true, cliResponds: true, commandResolved: true };
  assert.equal(deriveReadiness({ ...base, installed: false, auth: 'unknown' }), 'install');
  assert.equal(deriveReadiness({ ...base, auth: 'unauthenticated' }), 'signIn');
  assert.equal(deriveReadiness({ ...base, auth: 'unknown', cliResponds: false }), 'attention');
  assert.equal(deriveReadiness({ ...base, auth: 'authenticated', commandResolved: false }), 'attention');
  assert.equal(deriveReadiness({ ...base, auth: 'unknown' }), 'ready');
  assert.equal(deriveReadiness({ ...base, auth: 'authenticated' }), 'ready');
});

/** A command runner answering by `<bin> <args>`; nothing real runs. */
function fakeRun(answers: Record<string, Partial<CommandResult>>, seen: string[] = []): CommandRunner {
  return async (bin, args) => {
    const key = [path.basename(bin), ...args].join(' ');
    seen.push(key);
    const a = answers[key];
    return { code: a && 'code' in a ? (a.code ?? null) : a ? 0 : null, stdout: a?.stdout ?? '', stderr: a?.stderr ?? '', timedOut: a?.timedOut ?? false, spawnError: a ? false : true };
  };
}

test('detectAcpProvider: Claude installed and signed out → signIn, unavailable; signed in → ready with version and account', async () => {
  const spec = ACP_DRIVERS.find((d) => d.id === 'claude-acp')!;
  const which = whichFrom({ claude: '/bin/claude', npx: '/bin/npx' });
  const signedOut = await detectAcpProvider(spec, {
    which,
    toolsDir: null,
    run: fakeRun({ 'claude --version': { stdout: '2.1.326 (Claude Code)\n' }, 'claude auth status --json': { code: 1, stdout: '{"loggedIn":false}' } }),
  });
  assert.equal(signedOut.readiness, 'signIn');
  assert.equal(signedOut.available, false);
  assert.equal(signedOut.installed, true);
  assert.equal(signedOut.version, '2.1.326 (Claude Code)');
  assert.equal(signedOut.setup?.canAuthenticate, true);
  assert.equal(signedOut.setup?.adapterPackage, '@agentclientprotocol/claude-agent-acp@0.115.0');
  assert.equal(signedOut.setup?.adapterSource, 'npx');

  const signedIn = await detectAcpProvider(spec, {
    which,
    toolsDir: null,
    run: fakeRun({ 'claude --version': { stdout: '2.1.326 (Claude Code)' }, 'claude auth status --json': { stdout: '{"loggedIn":true,"email":"me@example.com"}' } }),
  });
  assert.equal(signedIn.readiness, 'ready');
  assert.equal(signedIn.available, true);
  assert.deepEqual(signedIn.auth, { status: 'authenticated', label: 'me@example.com' });
});

test('detectAcpProvider: missing CLI → install with the official command; unresponsive CLI → attention; no adapter → attention', async () => {
  const claude = ACP_DRIVERS.find((d) => d.id === 'claude-acp')!;
  const missing = await detectAcpProvider(claude, { which: whichFrom({ npx: '/bin/npx' }), toolsDir: null, platform: 'darwin', run: fakeRun({}) });
  assert.equal(missing.readiness, 'install');
  assert.equal(missing.installed, false);
  assert.equal(missing.setup?.installCommand, 'curl -fsSL https://claude.ai/install.sh | bash');

  const codex = ACP_DRIVERS.find((d) => d.id === 'codex-acp')!;
  const timedOut = await detectAcpProvider(codex, {
    which: whichFrom({ codex: '/bin/codex', npx: '/bin/npx' }),
    toolsDir: null,
    run: fakeRun({ 'codex --version': { code: null, timedOut: true }, 'codex login status': { stdout: 'Logged in using ChatGPT' } }),
  });
  assert.equal(timedOut.readiness, 'attention');
  assert.equal(timedOut.available, false);

  const noAdapter = await detectAcpProvider(codex, {
    which: whichFrom({ codex: '/bin/codex' }),
    toolsDir: '/nonexistent-tools',
    run: fakeRun({ 'codex --version': { stdout: 'codex-cli 0.172.0' }, 'codex login status': { stdout: 'Logged in using ChatGPT' } }),
  });
  assert.equal(noAdapter.readiness, 'attention');
  assert.match(noAdapter.reason ?? '', /codex-acp@2\.13\.0/);
  assert.match(noAdapter.setup?.adapterInstallCommand ?? '', /^npm install --prefix .* --no-audit --no-fund @agentclientprotocol\/codex-acp@2\.13\.0$/);
});

test('API providers: installed; signed in exactly when a key is set', async () => {
  const statuses = await detectAllProviders({ 'pi-openai': 'sk-test' }, { which: whichFrom({}), run: fakeRun({}), toolsDir: null });
  const openai = statuses.find((p) => p.id === 'pi-openai')!;
  assert.equal(openai.installed, true);
  assert.equal(openai.auth?.status, 'authenticated');
  assert.equal(openai.readiness, 'ready');
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    const again = await detectAllProviders({}, { which: whichFrom({}), run: fakeRun({}), toolsDir: null });
    const or = again.find((p) => p.id === 'pi-openrouter')!;
    assert.equal(or.auth?.status, 'unauthenticated');
    assert.equal(or.readiness, 'signIn');
    assert.equal(or.available, false);
  } finally {
    if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved;
  }
  for (const p of statuses) assert.equal(p.available, p.readiness === 'ready', `${p.id}: available iff ready`);
});

test('web: the card’s primary action follows readiness (signed out → Sign in, not Ready)', () => {
  const status = (over: Partial<ProviderStatus>): ProviderStatus => ({
    id: 'claude-acp',
    label: 'Claude',
    tier: 'managed_cli',
    family: 'claude',
    available: false,
    defaultModel: 'x',
    models: [],
    installed: true,
    readiness: 'signIn',
    setup: { canInstall: true, canAuthenticate: true },
    ...over,
  });
  assert.equal(primaryAction(status({})), 'signIn');
  assert.equal(primaryAction(status({ installed: false, readiness: 'install' })), 'install');
  assert.equal(primaryAction(status({ readiness: 'ready', available: true })), 'refresh');
  assert.equal(
    primaryAction(
      status({ readiness: 'attention', setup: { canInstall: true, canAuthenticate: true, adapterPackage: 'p@1', adapterInstalled: false, adapterSource: null, adapterInstallCommand: 'npm …' } }),
    ),
    'installAdapter',
  );
  // npx can run the adapter (the CLI failed `--version` instead): installing the adapter would not help.
  assert.equal(
    primaryAction(
      status({ readiness: 'attention', setup: { canInstall: true, canAuthenticate: true, adapterPackage: 'p@1', adapterInstalled: false, adapterSource: 'npx', adapterInstallCommand: 'npm …' } }),
    ),
    'refresh',
  );
  const waiting: ProviderAuthState = { provider: 'claude-acp', flowId: 'f', phase: 'waiting', interaction: null, message: null, updatedAt: '' };
  assert.equal(primaryAction(status({}), waiting), 'cancelSignIn');
  // A status without readiness (older server) is ready only when available.
  assert.equal(readinessOf({ ...status({}), readiness: undefined as never, available: false }), 'attention');
});

// ---------------------------------------------------------------------------
// A6: sign-in flows (fake CLIs; no network, no real login)
// ---------------------------------------------------------------------------

test('vendor sign-in links: https on the vendor’s own host only', () => {
  assert.ok(vendorSignInUrl('claude-acp', 'https://claude.ai/oauth/authorize?code=true&state=x'));
  assert.ok(vendorSignInUrl('claude-acp', 'https://console.anthropic.com/oauth'));
  assert.ok(vendorSignInUrl('codex-acp', 'https://auth.openai.com/oauth/authorize?x=1'));
  assert.ok(vendorSignInUrl('antigravity-acp', 'https://accounts.google.com/o/oauth2/auth?x=1'));
  assert.equal(vendorSignInUrl('claude-acp', 'http://claude.ai/oauth'), null);
  assert.equal(vendorSignInUrl('claude-acp', 'https://claude.ai.evil.example/oauth'), null);
  assert.equal(vendorSignInUrl('claude-acp', 'https://claude.ai@evil.example/'), null);
  assert.equal(vendorSignInUrl('claude-acp', 'https://evil.example/?next=https://claude.ai'), null);
  assert.equal(vendorSignInUrl('claude-acp', 'https://auth.openai.com/oauth'), null, 'another vendor’s host is refused');
  assert.equal(vendorSignInUrl('claude-acp', 'https://claude.ai:8443/x'), null);
  assert.equal(vendorSignInUrl('pi-openai', 'https://auth.openai.com/x'), null);
});

interface FakeCli {
  spawn: InteractiveSpawner;
  calls: Array<{ bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }>;
  emit(line: string): void;
  exit(code: number | null): void;
  written: string[];
  killed(): boolean;
}

function fakeCli(): FakeCli {
  const listeners: Array<(line: string) => void> = [];
  const written: string[] = [];
  const calls: FakeCli['calls'] = [];
  let killed = false;
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((r) => (resolveExit = r));
  const proc: InteractiveProcess = {
    onLine: (l) => listeners.push(l),
    exited,
    write: (text) => written.push(text),
    kill: () => {
      killed = true;
      resolveExit(null);
    },
  };
  return {
    spawn: (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env });
      return proc;
    },
    calls,
    emit: (line) => listeners.forEach((l) => l(line)),
    exit: (code) => resolveExit(code),
    written,
    killed: () => killed,
  };
}

async function waitFor<T>(read: () => T | undefined | null | false, what: string): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const v = read();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Captures everything written to the console while `fn` runs. */
async function captureConsole(fn: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  for (const k of Object.keys(saved) as Array<keyof typeof saved>) console[k] = (...a: unknown[]) => out.push(a.map(String).join(' '));
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return out.join('\n');
}

test('Claude sign-in: starting → waiting on the vendor link (others ignored) → code to stdin, never logged → succeeded', async () => {
  const cli = fakeCli();
  const states: ProviderAuthState[] = [];
  const changed: string[] = [];
  const statusRuns: string[] = [];
  const driver = new ClaudeAuthDriver({
    resolveBin: async () => '/bin/claude',
    spawn: cli.spawn,
    run: fakeRun({ 'claude auth status --json': { stdout: '{"loggedIn":true,"email":"me@example.com"}' } }, statusRuns),
    pollMs: 5,
  });
  const flows = new ProviderAuthFlows({ drivers: [driver], onState: (s) => states.push(s), onChanged: (p) => changed.push(p) });
  const SECRET = 'one-time-CODE-123#abc';

  const logged = await captureConsole(async () => {
    const started = flows.start('claude-acp');
    assert.equal(started.phase, 'starting');
    assert.ok(started.flowId);
    await waitFor(() => cli.calls.length > 0, 'spawn');
    assert.deepEqual(cli.calls[0]!.args, ['auth', 'login', '--claudeai']);
    assert.ok(cli.calls[0]!.env.BROWSER, 'BROWSER points at the capture helper');
    for (const key of CLI_SCRUBBED_ENV) assert.equal(cli.calls[0]!.env[key], undefined);

    cli.emit('Visit https://evil.example/phish to continue');
    cli.emit('http://claude.ai/insecure');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(flows.get('claude-acp').phase, 'starting', 'a non-vendor link is never shown');

    cli.emit('\u001b[2mBrowser didn’t open? Use the url below to sign in:\u001b[0m');
    cli.emit('https://claude.ai/oauth/authorize?code=true&state=abc');
    const waiting = await waitFor(() => (flows.get('claude-acp').phase === 'waiting' ? flows.get('claude-acp') : null), 'waiting');
    assert.deepEqual(waiting.interaction, { kind: 'browser', url: 'https://claude.ai/oauth/authorize?code=true&state=abc', acceptsCode: true, codeUrl: null });

    assert.throws(() => flows.respond('claude-acp', 'other-flow', SECRET), /ended/);
    assert.throws(() => flows.respond('claude-acp', waiting.flowId!, 'two words'), /Paste only the code/);
    const sent = flows.respond('claude-acp', waiting.flowId!, `  ${SECRET}\n`);
    assert.equal(sent.phase, 'verifying');
    assert.deepEqual(cli.written, [`${SECRET}\n`]);
    assert.throws(() => flows.respond('claude-acp', waiting.flowId!, SECRET), /does not take a code|already sent/);

    cli.exit(0);
    await waitFor(() => flows.get('claude-acp').phase === 'succeeded', 'succeeded');
  });

  const final = flows.get('claude-acp');
  assert.equal(final.message, 'Signed in to Claude Code as me@example.com.');
  assert.deepEqual(statusRuns, ['claude auth status --json']);
  assert.deepEqual(changed, ['claude-acp']);
  assert.deepEqual(
    states.map((s) => s.phase),
    ['starting', 'waiting', 'verifying', 'verifying', 'succeeded'],
  );
  const everything = JSON.stringify(states) + logged;
  assert.ok(!everything.includes(SECRET), 'the pasted code is never logged or kept in state');
});

test('Claude sign-in: the CLI exits signed out → failed (never assumed signed in)', async () => {
  const cli = fakeCli();
  const flows = new ProviderAuthFlows({
    drivers: [new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({ 'claude auth status --json': { code: 1, stdout: '{"loggedIn":false}' } }), pollMs: 5 })],
  });
  flows.start('claude-acp');
  await waitFor(() => cli.calls.length > 0, 'spawn');
  cli.emit('https://claude.ai/oauth/authorize?x=1');
  await waitFor(() => flows.get('claude-acp').phase === 'waiting', 'waiting');
  cli.exit(0);
  const failed = await waitFor(() => (flows.get('claude-acp').phase === 'failed' ? flows.get('claude-acp') : null), 'failed');
  assert.match(failed.message ?? '', /did not report a signed-in account/);
});

test('cancel kills the CLI and ends the flow as cancelled; a second start is then allowed', async () => {
  const cli = fakeCli();
  const changed: string[] = [];
  const flows = new ProviderAuthFlows({
    drivers: [new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({}), pollMs: 5 })],
    onChanged: (p) => changed.push(p),
  });
  const started = flows.start('claude-acp');
  assert.throws(() => flows.start('claude-acp'), /already running/);
  await waitFor(() => cli.calls.length > 0, 'spawn');
  assert.throws(() => flows.cancel('claude-acp', 'not-this-flow'), /already ended/);
  const cancelled = flows.cancel('claude-acp', started.flowId!);
  assert.equal(cancelled.phase, 'cancelled');
  await waitFor(() => cli.killed(), 'kill');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(flows.get('claude-acp').phase, 'cancelled', 'the ended driver does not overwrite the cancel');
  assert.deepEqual(changed, ['claude-acp']);
  assert.equal(flows.cancel('claude-acp').phase, 'cancelled', 'cancelling with no flow is a no-op');
});

test('a flow that waits too long is stopped and fails', async () => {
  const cli = fakeCli();
  const flows = new ProviderAuthFlows({
    drivers: [new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({}), pollMs: 5 })],
    timeoutMs: 30,
  });
  flows.start('claude-acp');
  const failed = await waitFor(() => (flows.get('claude-acp').phase === 'failed' ? flows.get('claude-acp') : null), 'failed');
  assert.match(failed.message ?? '', /took too long/);
  assert.ok(cli.killed());
});

test('Codex device-code sign-in shows the OpenAI link and code, then confirms with codex login status', async () => {
  const cli = fakeCli();
  const flows = new ProviderAuthFlows({
    drivers: [new CodexAuthDriver({ resolveBin: async () => '/bin/codex', spawn: cli.spawn, run: fakeRun({ 'codex login status': { stdout: 'Logged in using ChatGPT' } }) })],
  });
  flows.start('codex-acp', { method: 'deviceCode' });
  await waitFor(() => cli.calls.length > 0, 'spawn');
  assert.deepEqual(cli.calls[0]!.args, ['login', '--device-auth']);
  cli.emit('1. Open this link in your browser and sign in to your account');
  cli.emit('   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m');
  cli.emit('2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m');
  cli.emit('   \u001b[94mABCD-1234\u001b[0m');
  const waiting = await waitFor(() => (flows.get('codex-acp').phase === 'waiting' ? flows.get('codex-acp') : null), 'waiting');
  assert.deepEqual(waiting.interaction, { kind: 'deviceCode', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
  assert.throws(() => flows.respond('codex-acp', waiting.flowId!, 'x'), /does not take a code/);
  cli.exit(0);
  const done = await waitFor(() => (flows.get('codex-acp').phase === 'succeeded' ? flows.get('codex-acp') : null), 'succeeded');
  assert.equal(done.message, 'Signed in to Codex with ChatGPT.');
});

test('Codex browser sign-in runs plain `codex login` and only shows an OpenAI link', async () => {
  const cli = fakeCli();
  const flows = new ProviderAuthFlows({ drivers: [new CodexAuthDriver({ resolveBin: async () => '/bin/codex', spawn: cli.spawn, run: fakeRun({}) })] });
  flows.start('codex-acp');
  await waitFor(() => cli.calls.length > 0, 'spawn');
  assert.deepEqual(cli.calls[0]!.args, ['login']);
  cli.emit('Starting local login server on http://localhost:1455.');
  cli.emit('If your browser did not open, navigate to this URL to authenticate:');
  cli.emit('https://auth.openai.com/oauth/authorize?response_type=code&state=s');
  const waiting = await waitFor(() => (flows.get('codex-acp').phase === 'waiting' ? flows.get('codex-acp') : null), 'waiting');
  assert.deepEqual(waiting.interaction, { kind: 'browser', url: 'https://auth.openai.com/oauth/authorize?response_type=code&state=s', acceptsCode: false });
  cli.exit(1);
  const failed = await waitFor(() => (flows.get('codex-acp').phase === 'failed' ? flows.get('codex-acp') : null), 'failed');
  assert.match(failed.message ?? '', /could not finish/);
});

test('Antigravity sign-in: agy acp --login, Google link, the pasted code goes to stdin', async () => {
  const cli = fakeCli();
  const flows = new ProviderAuthFlows({ drivers: [new AntigravityAuthDriver({ resolveBin: async () => '/bin/agy', spawn: cli.spawn, pollMs: 5 })] });
  flows.start('antigravity-acp');
  await waitFor(() => cli.calls.length > 0, 'spawn');
  assert.deepEqual(cli.calls[0]!.args, ['acp', '--login']);
  cli.emit('Open https://antigravity.google/docs for help'); // not the sign-in link
  cli.emit('Sign in: https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback');
  const waiting = await waitFor(() => (flows.get('antigravity-acp').phase === 'waiting' ? flows.get('antigravity-acp') : null), 'waiting');
  assert.equal(waiting.interaction?.kind, 'browser');
  assert.equal((waiting.interaction as { url: string }).url.startsWith('https://accounts.google.com/'), true);
  flows.respond('antigravity-acp', waiting.flowId!, '4/0AbCd-ef_gh');
  assert.deepEqual(cli.written, ['4/0AbCd-ef_gh\n']);
  cli.exit(0);
  await waitFor(() => flows.get('antigravity-acp').phase === 'succeeded', 'succeeded');

  assert.equal(antigravityLoginResponse('https://antigravity.google/oauth-callback?code=abc&state=s'), 'https://antigravity.google/oauth-callback?code=abc&state=s');
  assert.throws(() => antigravityLoginResponse('https://evil.example/?code=abc'));
  assert.throws(() => antigravityLoginResponse('code\nrm -rf /'));
});

test('the CLI env scrub list matches the ACP runtime’s', () => {
  assert.deepEqual([...CLI_SCRUBBED_ENV].sort(), [...SCRUBBED_API_KEY_ENV].sort());
});

// ---------------------------------------------------------------------------
// Server routes
// ---------------------------------------------------------------------------

test('provider routes: install needs confirmCommand: true; unknown providers 404; unsupported sign-in refused; codes never echoed', async (t) => {
  const shellCalls: string[] = [];
  const events: string[] = [];
  const cli = fakeCli();
  const instance = createApp({
    dbPath: ':memory:',
    providerSetup: (callbacks) =>
      createProviderSetup({
        ...callbacks,
        onAuth: (s) => {
          events.push(`auth:${s.phase}`);
          callbacks.onAuth(s);
        },
        drivers: [new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({}), pollMs: 5 }) satisfies ProviderAuthDriver],
        shell: async (command) => {
          shellCalls.push(command);
          return 0;
        },
      }),
  });
  t.after(() => instance.dispose());
  const { app } = instance;
  const post = (url: string, body?: unknown) =>
    app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  for (const body of [undefined, {}, { confirmCommand: false }, { confirmCommand: 'true' }, { confirmCommand: 1 }]) {
    const res = await post('/api/providers/claude-acp/install', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(((await res.json()) as { code: string }).code, 'INSTALL_NOT_CONFIRMED');
  }
  assert.deepEqual(shellCalls, [], 'nothing ran without confirmation');

  const ok = await post('/api/providers/claude-acp/install', { confirmCommand: true });
  assert.equal(ok.status, 202);
  await waitFor(() => shellCalls.length === 1, 'install');
  assert.deepEqual(shellCalls, [process.platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash']);

  assert.equal((await app.request('/api/providers/nope/auth')).status, 404);
  const unsupported = await post('/api/providers/pi-openai/auth/start', {});
  assert.equal(unsupported.status, 400);
  assert.equal(((await unsupported.json()) as { code: string }).code, 'PROVIDER_AUTH_UNSUPPORTED');
  // The adapter target needs a tools folder (none without dataDir).
  assert.equal(((await (await post('/api/providers/claude-acp/install', { confirmCommand: true, target: 'adapter' })).json()) as { code: string }).code, 'INSTALL_UNSUPPORTED');

  const started = await post('/api/providers/claude-acp/auth/start', {});
  assert.equal(started.status, 202);
  const { auth } = (await started.json()) as { auth: ProviderAuthState };
  assert.equal((await post('/api/providers/claude-acp/auth/start', {})).status, 409);
  const bad = await post('/api/providers/claude-acp/auth/respond', { flowId: auth.flowId, code: 'SECRET-CODE', extra: 1 });
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes('SECRET-CODE'));
  const snapshot = (await (await app.request('/api/providers/claude-acp/auth')).json()) as { auth: ProviderAuthState; supportsAuth: boolean };
  assert.equal(snapshot.supportsAuth, true);
  assert.equal(snapshot.auth.flowId, auth.flowId);
  const cancelled = await post('/api/providers/claude-acp/auth/cancel', { flowId: auth.flowId });
  assert.equal(((await cancelled.json()) as { auth: ProviderAuthState }).auth.phase, 'cancelled');
  assert.ok(events.includes('auth:starting') && events.includes('auth:cancelled'));
});

test('ProviderInstalls refuses anything but confirmCommand === true and reports the run', async () => {
  const ran: string[] = [];
  const changed: string[] = [];
  const installs = new ProviderInstalls({
    toolsDir: null,
    platform: 'linux',
    shell: async (command, opts) => {
      ran.push(command);
      opts.onOutput('\u001b[32mInstalled\u001b[0m codex\n');
      return 0;
    },
    onChanged: (p) => changed.push(p),
  });
  assert.throws(() => installs.start('codex-acp', { target: 'cli', confirmCommand: 'yes' }), /Confirm/);
  assert.throws(() => installs.start('pi-openai', { target: 'cli', confirmCommand: true }), /nothing to install/);
  const running = installs.start('codex-acp', { target: 'cli', confirmCommand: true });
  assert.equal(running.phase, 'running');
  assert.equal(running.command, 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh');
  const done = await waitFor(() => (installs.get('codex-acp').phase === 'succeeded' ? installs.get('codex-acp') : null), 'succeeded');
  assert.equal(done.outputTail, 'Installed codex\n');
  assert.deepEqual(ran, [running.command]);
  assert.deepEqual(changed, ['codex-acp']);
});

// ---------------------------------------------------------------------------
// Review fixes (A3): cancellation, install safety, races, parsing
// ---------------------------------------------------------------------------

/** A `resolveBin` that answers only when `release` is called. */
function deferredBin(bin: string): { resolveBin: () => Promise<string | null>; release: () => void; asked: () => boolean } {
  let release: () => void = () => {};
  let asked = false;
  const gate = new Promise<void>((r) => (release = r));
  return {
    resolveBin: async () => {
      asked = true;
      await gate;
      return bin;
    },
    release: () => release(),
    asked: () => asked,
  };
}

test('a cancel that comes while the CLI is looked up never starts it (Claude, Codex, Antigravity)', async () => {
  const makers: Array<(cli: FakeCli, resolveBin: () => Promise<string | null>) => ProviderAuthDriver> = [
    (cli, resolveBin) => new ClaudeAuthDriver({ resolveBin, spawn: cli.spawn, run: fakeRun({}), pollMs: 5 }),
    (cli, resolveBin) => new CodexAuthDriver({ resolveBin, spawn: cli.spawn, run: fakeRun({}) }),
    (cli, resolveBin) => new AntigravityAuthDriver({ resolveBin, spawn: cli.spawn, pollMs: 5 }),
  ];
  for (const make of makers) {
    const cli = fakeCli();
    const bin = deferredBin('/bin/cli');
    const driver = make(cli, bin.resolveBin);
    const flows = new ProviderAuthFlows({ drivers: [driver] });
    const started = flows.start(driver.provider);
    await waitFor(() => bin.asked(), 'lookup');
    flows.cancel(driver.provider, started.flowId!);
    bin.release();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cli.calls.length, 0, `${driver.provider}: no CLI was started after the cancel`);
    assert.equal(flows.get(driver.provider).phase, 'cancelled');
  }
});

test('a sign-in CLI is killed whenever its flow ends, and a failed exit is never reported as verifying', async () => {
  const cli = fakeCli();
  const states: ProviderAuthState[] = [];
  const flows = new ProviderAuthFlows({ drivers: [new CodexAuthDriver({ resolveBin: async () => '/bin/codex', spawn: cli.spawn, run: fakeRun({}) })], onState: (s) => states.push(s) });
  flows.start('codex-acp');
  await waitFor(() => cli.calls.length > 0, 'spawn');
  cli.emit('https://auth.openai.com/oauth/authorize?x=1');
  await waitFor(() => flows.get('codex-acp').phase === 'waiting', 'waiting');
  cli.exit(1);
  await waitFor(() => flows.get('codex-acp').phase === 'failed', 'failed');
  assert.ok(!states.some((s) => s.phase === 'verifying'), 'exit 1 goes straight to failed');
  assert.ok(cli.killed(), 'the driver always kills its CLI on the way out');
});

test('sign-out holds the provider: a sign-in or second sign-out meanwhile is refused as busy', async () => {
  let finish: () => void = () => {};
  const cli = fakeCli();
  const driver: ProviderAuthDriver = {
    provider: 'claude-acp',
    signIn: (ctx) => new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({}), pollMs: 5 }).signIn(ctx),
    logout: () => new Promise<string>((r) => (finish = () => r('Signed out.'))),
  };
  const flows = new ProviderAuthFlows({ drivers: [driver] });
  const out = flows.logout('claude-acp');
  assert.equal(flows.isBusy('claude-acp'), true);
  assert.throws(() => flows.start('claude-acp'), (err: Error & { code?: string }) => err.code === 'PROVIDER_AUTH_BUSY');
  await assert.rejects(flows.logout('claude-acp'), (err: Error & { code?: string }) => err.code === 'PROVIDER_AUTH_BUSY');
  finish();
  assert.equal((await out).phase, 'idle');
  assert.equal(flows.isBusy('claude-acp'), false);
  const started = flows.start('claude-acp');
  assert.equal(started.phase, 'starting');
  flows.cancel('claude-acp');
});

test('a provider’s sign-in and install never run at once', async () => {
  let finishInstall: (code: number) => void = () => {};
  const cli = fakeCli();
  const setup = createProviderSetup({
    toolsDir: null,
    drivers: [new ClaudeAuthDriver({ resolveBin: async () => '/bin/claude', spawn: cli.spawn, run: fakeRun({}), pollMs: 5 })],
    shell: () => new Promise<number | null>((r) => (finishInstall = r)),
  });
  try {
    setup.installs.start('claude-acp', { target: 'cli', confirmCommand: true });
    assert.throws(() => setup.auth.start('claude-acp'), (err: Error & { code?: string }) => err.code === 'PROVIDER_AUTH_BUSY');
    finishInstall(0);
    await waitFor(() => setup.installs.get('claude-acp').phase === 'succeeded', 'installed');
    setup.auth.start('claude-acp');
    assert.throws(() => setup.installs.start('claude-acp', { target: 'cli', confirmCommand: true }), (err: Error & { code?: string }) => err.code === 'INSTALL_BUSY');
    setup.auth.cancel('claude-acp');
  } finally {
    setup.dispose();
  }
});

test('an install that runs past its time limit ends as failed with a timeout message; a user stop is cancelled', async () => {
  const hang: runtimeModule.ShellRunner = (_command, opts) =>
    new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve(null), { once: true }));
  const timed = new ProviderInstalls({ toolsDir: null, platform: 'linux', shell: hang, timeoutMs: 20 });
  timed.start('codex-acp', { target: 'cli', confirmCommand: true });
  const failed = await waitFor(() => (timed.get('codex-acp').phase === 'failed' ? timed.get('codex-acp') : null), 'failed');
  assert.match(failed.message ?? '', /took longer than .* and was stopped/);

  const stopped = new ProviderInstalls({ toolsDir: null, platform: 'linux', shell: hang });
  stopped.start('codex-acp', { target: 'cli', confirmCommand: true });
  stopped.cancel('codex-acp');
  await waitFor(() => stopped.get('codex-acp').phase === 'cancelled', 'cancelled');
});

test('runShell: an already-aborted signal starts nothing; an abort kills the whole group, SIGKILL if TERM is ignored', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tmpDir(t);
  const marker = path.join(dir, 'ran');
  const pre = new AbortController();
  pre.abort();
  assert.equal(await runShell(`touch '${marker}'`, { signal: pre.signal, onOutput: () => {} }), null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(marker), false, 'nothing ran');

  const abort = new AbortController();
  const startedAt = Date.now();
  let out = '';
  const run = runShell(`trap '' TERM; echo up; sleep 30`, { signal: abort.signal, onOutput: (o) => (out += o) });
  await waitFor(() => out.includes('up'), 'shell up');
  abort.abort();
  await run;
  const took = Date.now() - startedAt;
  assert.ok(took < 10_000, `stopped after ${took}ms, not after sleep 30`);
});

test('adapter installs: a relative tools folder works; the install folder never exists without its receipt', async (t) => {
  const abs = tmpDir(t);
  const rel = path.relative(process.cwd(), abs);
  assert.ok(!path.isAbsolute(rel));
  const receipt = await installAdapter(rel, CODEX, { npm: fakeNpm([]) });
  assert.equal(adapterInstallDir(rel, CODEX), path.join(abs, 'codex-acp', '2.13.0'));
  assert.deepEqual(readAdapterReceipt(rel, CODEX), receipt);
  const managed = await resolveAdapterCommand(CODEX, { which: whichFrom({}), toolsDir: rel, nodePath: '/node', platform: 'darwin' });
  assert.ok(path.isAbsolute(managed!.args[0]!), 'the managed entry is an absolute path');

  // Cancelled after npm finished: nothing is moved into place.
  const fresh = tmpDir(t);
  const abort = new AbortController();
  const npm = fakeNpm([]);
  await assert.rejects(
    installAdapter(fresh, CLAUDE, {
      signal: abort.signal,
      npm: async (args, opts) => {
        const code = await npm(args, opts);
        abort.abort();
        return code;
      },
    }),
    /cancelled/,
  );
  assert.equal(fs.existsSync(adapterInstallDir(fresh, CLAUDE)), false);
  assert.deepEqual(fs.readdirSync(path.join(fresh, 'claude-acp')), []);
});

test('adapter receipts and bin entries: symlinks out of the install, folders and another bin are refused', { skip: process.platform === 'win32' }, async (t) => {
  const toolsDir = tmpDir(t);
  const outside = tmpDir(t, 'al-outside-');
  fs.writeFileSync(path.join(outside, 'evil.js'), '// not the adapter\n');
  await installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([]) });
  const dir = adapterInstallDir(toolsDir, CLAUDE);
  const good = readAdapterReceipt(toolsDir, CLAUDE)!;
  const entry = path.join(dir, good.entry);

  // The entry swapped for a symlink that leaves the install folder.
  fs.rmSync(entry);
  fs.symlinkSync(path.join(outside, 'evil.js'), entry);
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  // A folder is not an entry.
  fs.rmSync(entry);
  fs.mkdirSync(entry);
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);
  fs.rmSync(entry, { recursive: true });
  fs.writeFileSync(entry, '// adapter\n');
  assert.deepEqual(readAdapterReceipt(toolsDir, CLAUDE), good);
  // A receipt for another bin name is not this adapter's.
  writeAdapterReceipt(dir, { ...good, bin: 'something-else' });
  assert.equal(readAdapterReceipt(toolsDir, CLAUDE), null);

  // npm laid out a package whose bin is a symlink out of the package: never installed.
  const prefix = tmpDir(t);
  const pkgDir = path.join(prefix, 'node_modules', '@agentclientprotocol', 'claude-agent-acp');
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: CLAUDE.packageName, version: CLAUDE.version, bin: { [CLAUDE.bin]: 'dist/index.js' } }));
  fs.symlinkSync(path.join(outside, 'evil.js'), path.join(pkgDir, 'dist', 'index.js'));
  assert.equal(installedBinEntry(prefix, CLAUDE), null);
});

test('adapter install command: the prefix is quoted when it has spaces; Windows npm never runs through an unquoted shell line', () => {
  assert.match(adapterInstallCommand('/Users/a b/tools', CLAUDE, 'darwin'), /^npm install --prefix '\/Users\/a b\/tools\/claude-acp\/0\.115\.0' --no-audit/);
  assert.match(adapterInstallCommand('/srv/tools', CLAUDE, 'linux'), /^npm install --prefix \/srv\/tools\/claude-acp\/0\.115\.0 --no-audit/);

  const args = ['install', '--prefix', 'C:\\Users\\A B\\tools', '@agentclientprotocol/codex-acp@2.13.0'];
  assert.deepEqual(npmSpawnCommand(args, 'linux'), { bin: 'npm', args, verbatim: false });
  const withCli = npmSpawnCommand(args, 'win32', 'C:\\node\\node.exe', () => true)!;
  assert.equal(withCli.bin, 'C:\\node\\node.exe');
  assert.deepEqual(withCli.args, ['C:\\node\\node_modules\\npm\\bin\\npm-cli.js', ...args]);
  assert.equal(withCli.verbatim, false);
  const viaCmd = npmSpawnCommand(args, 'win32', 'C:\\node\\node.exe', () => false, 'C:\\Windows\\cmd.exe')!;
  assert.deepEqual(viaCmd.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(viaCmd.args[3]!.includes('"C:\\Users\\A B\\tools"'), 'each argument is quoted');
  assert.equal(npmSpawnCommand(['install', '--prefix', 'C:\\%PATH%\\x'], 'win32', 'C:\\node\\node.exe', () => false), null, 'expandable text is refused');
});

test('sign-in links: trailing punctuation is not part of the link; the link is returned normalized', () => {
  assert.deepEqual(httpsTokens('Open (https://claude.ai/oauth/authorize?x=1).'), ['https://claude.ai/oauth/authorize?x=1']);
  assert.deepEqual(httpsTokens('see https://auth.openai.com/a, then https://chatgpt.com/b; ok'), ['https://auth.openai.com/a', 'https://chatgpt.com/b']);
  assert.deepEqual(httpsTokens('just https:// here'), []);
  assert.equal(vendorSignInUrl('claude-acp', 'https://CLAUDE.ai/oauth?x=1'), 'https://claude.ai/oauth?x=1');
});

test('lineSplitter: ANSI and UTF-8 split across chunks arrive whole; the last line is flushed at end', () => {
  const lines: string[] = [];
  const split = lineSplitter((l) => lines.push(l));
  const text = Buffer.from('Visit \u001b[94mhttps://claude.ai/oauth?x=é\u001b[0m\r\nCode: \u001b[1mABCD-1234\u001b[0m');
  // One byte at a time: every escape and the two-byte é are split.
  for (const byte of text) split.push(Buffer.from([byte]));
  assert.deepEqual(lines, ['Visit https://claude.ai/oauth?x=é']);
  split.end();
  assert.deepEqual(lines, ['Visit https://claude.ai/oauth?x=é', 'Code: ABCD-1234']);
  const redraw: string[] = [];
  const r = lineSplitter((l) => redraw.push(l));
  r.push('a\rb\n');
  assert.deepEqual(redraw, ['a', 'b'], 'a lone carriage return also ends a line');
});

test('Antigravity: a pasted page URL needs a non-empty code', () => {
  assert.throws(() => antigravityLoginResponse('https://antigravity.google/oauth-callback?code=&state=s'), /Paste the code/);
  assert.throws(() => antigravityLoginResponse('https://antigravity.google/oauth-callback?code=%20%20&state=s'), /Paste the code/);
  assert.throws(() => antigravityLoginResponse('https://antigravity.google/oauth-callback?state=s'), /Paste the code/);
  assert.ok(antigravityLoginResponse('https://antigravity.google/oauth-callback?code=abc'));
});

test('the managed tools folder is per registry, never process-global', async (t) => {
  assert.equal('setManagedToolsDir' in runtimeModule, false);
  assert.equal('getManagedToolsDir' in runtimeModule, false);
  const toolsDir = tmpDir(t);
  await installAdapter(toolsDir, CLAUDE, { npm: fakeNpm([]) });
  const bound = acpDrivers(toolsDir).find((d) => d.id === 'claude-acp')!;
  const unbound = ACP_DRIVERS.find((d) => d.id === 'claude-acp')!;
  // Same lookups, different tools folders: only the bound one may use the managed install (when `claude` and no
  // `claude-agent-acp` are on this machine's PATH; otherwise the comparison says nothing and is skipped).
  const [a, b] = await Promise.all([bound.resolveCommand(), unbound.resolveCommand()]);
  if (a?.source === 'managed') assert.notEqual(b?.source, 'managed');
});

test('web: a request’s answer never replaces a newer event already shown', () => {
  assert.equal(newerState(null, { updatedAt: '2026-12-07T00:00:00.000Z' }), true);
  assert.equal(newerState({ updatedAt: '2026-12-07T00:00:01.000Z' }, { updatedAt: '2026-12-07T00:00:00.000Z' }), false);
  assert.equal(newerState({ updatedAt: '2026-12-07T00:00:01.000Z' }, { updatedAt: '2026-12-07T00:00:01.000Z' }), false);
  assert.equal(newerState({ updatedAt: '2026-12-07T00:00:01.000Z' }, { updatedAt: '2026-12-07T00:00:02.000Z' }), true);
});
