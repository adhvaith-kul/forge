// Fake `claude` CLI for CTO tests. Each user message is one turn. Directives on their own line in the message:
//   CALL <tool> <json args>   call an app tool over the MCP endpoint from --mcp-config
//   SLEEP <ms>                wait before finishing the turn (keeps the CTO busy)
//   COMPACT                   emit a compact_boundary event
//   CRASH                     exit mid-turn
//   WRITE <path> <text>       write a file in the working directory (a worker's change)
// Env: FAKE_LOG — appends {argv} per invocation and {turn, text} / {tool, output, isError} per turn.
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const env = process.env;
const log = (o: unknown) => { if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, JSON.stringify(o) + '\n'); };

const FLAGS = ['--allowedTools', '--disable-slash-commands', '--disallowedTools', '--effort', '--include-partial-messages', '--input-format',
  '--mcp-config', '--model', '--no-session-persistence', '--output-format', '--print', '--restricted', '--resume', '--session-id',
  '--setting-sources', '--settings', '--strict-mcp-config', '--system-prompt-snapshot', '--tools', '--verbose',
  '--include-hook-events', '--forward-subagent-text', '--name'];
if (argv.includes('--help')) {
  const lines = FLAGS.map(f => `  ${f === '--name' ? '-n, ' : ''}${f} <x>   description`);
  lines.push('  --permission-mode <mode>   (choices: "acceptEdits", "dontAsk", "plan")', '  --permission-prompts <t>   (choices: "host", "none")');
  process.stdout.write(`Usage: claude [options]\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
if (argv.includes('--version')) { process.stdout.write('2.1.400 (Claude Code)\n'); process.exit(0); }
log({ argv, cwd: process.cwd() });

const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'sess';
const model = flag('--model') ?? 'claude-opus-5-5';
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const sys = (subtype: string, o: Record<string, unknown> = {}) => out({ type: 'system', subtype, session_id: sessionId, ...o });

const mcpCfg = flag('--mcp-config') ? JSON.parse(fs.readFileSync(flag('--mcp-config')!, 'utf8')).mcpServers.app : undefined;
async function callTool(name: string, args: unknown) {
  const res = await fetch(mcpCfg.url, {
    method: 'POST', headers: { ...mcpCfg.headers, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json() as any;
  const r = body.result ?? {};
  log({ tool: name, output: r.content?.[0]?.text ?? JSON.stringify(body.error), isError: !!r.isError || !!body.error });
}

let turns = 0;
let queue = Promise.resolve();
async function turn(text: string) {
  turns++;
  log({ turn: turns, text });
  sys('init', { model, apiKeySource: 'none', claude_code_version: '2.1.400', tools: [] });
  sys('session_state_changed', { state: 'running' });
  for (const line of text.split('\n')) {
    const call = /^CALL (\w+) (\{.*\})\s*$/.exec(line.trim());
    if (call) await callTool(call[1], JSON.parse(call[2]));
    const sleep = /^SLEEP (\d+)$/.exec(line.trim());
    if (sleep) await new Promise(r => setTimeout(r, Number(sleep[1])));
    const write = /^WRITE (\S+) (.*)$/.exec(line.trim());
    if (write) fs.writeFileSync(write[1], `${write[2]}\n`);
    if (line.trim() === 'COMPACT') sys('compact_boundary', { compact_metadata: { trigger: 'auto' } });
    if (line.trim() === 'CRASH') { process.stderr.write('crashed\n'); process.exit(4); }
  }
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: `m${turns}`, model, content: [{ type: 'text', text: `turn ${turns} handled` }] } });
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: `turn ${turns} handled`,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  sys('session_state_changed', { state: 'idle' });
}

const SANDBOX_REPORT = (on: boolean) => ({ supported: true, locked: true, overrides_locked: true, enabled: on, enabled_in_settings: true, mode: 'regular',
  ...(on ? {} : { unavailable_reason: 'sandbox dependencies missing (fake)' }), unsandboxed_fallback: false, dependencies: { errors: [], warnings: [] } });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const st = m.request?.subtype;
    const response = st === 'initialize' ? { models: [{ value: model, displayName: model }], account: { apiKeySource: 'none', apiProvider: 'firstParty' } }
      : st === 'get_sandbox_dialog' ? SANDBOX_REPORT(env.FAKE_SANDBOX !== 'off') : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type === 'user') { const text = m.message?.content?.[0]?.text ?? ''; queue = queue.then(() => turn(text)); }
});
rl.on('close', () => { void queue.then(() => process.exit(0)); });
