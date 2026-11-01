// Fake `claude` CLI for the O3 procedure tests: CTO, workers and reviewers in one binary, chosen by --name.
//   "Worker …"    takes the next entry of FAKE_SCRIPT's `worker` list for each turn
//   "Reviewer …"  takes the next entry of its `reviewer` list (one per process)
//   "Designer …"  (the designer reviewing a UI ticket) takes the next entry of its `designer` list, like a reviewer
//   "Security …"  (the security reviewer) takes the next entry of its `security` list, like a reviewer
//   "QA …"        (the QA engineer) takes the next entry of its `qa` list per turn: { write?, report? (qa_report) }
//   "Writer …"    (the technical writer) takes the next entry of its `writer` list per turn: { write?, report? (docs_report) }
//   anything else (the CTO) just answers "ok".
// Worker entry: { write?: {path: content}, report?: object, result?: subtype, api429?: true, crash?: true, sleep?: ms }
// Reviewer entry: { invalid?: object, verdict?: object, sleep?: ms }   (no verdict → the turn ends without review_submit)
// Exhausted lists: workers end the turn without changes; reviewers approve.
// Env: FAKE_SCRIPT (JSON file), FAKE_LOG (jsonl), FAKE_SANDBOX=off (sandbox reported not running).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const env = process.env;
const log = (o: unknown) => { if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, JSON.stringify(o) + '\n'); };

const FLAGS = ['--allowedTools', '--disable-slash-commands', '--disallowedTools', '--effort', '--include-partial-messages', '--input-format',
  '--mcp-config', '--model', '--no-session-persistence', '--output-format', '--print', '--restricted', '--resume', '--session-id',
  '--setting-sources', '--settings', '--strict-mcp-config', '--system-prompt-snapshot', '--tools', '--verbose',
  '--include-hook-events', '--forward-subagent-text', '--name', '--max-turns'];
if (argv.includes('--help')) {
  const lines = FLAGS.map(f => `  ${f === '--name' ? '-n, ' : ''}${f} <x>   description`);
  lines.push('  --permission-mode <mode>   (choices: "acceptEdits", "dontAsk", "plan")', '  --permission-prompts <t>   (choices: "host", "none")');
  process.stdout.write(`Usage: claude [options]\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
if (argv.includes('--version')) { process.stdout.write('2.1.400 (Claude Code)\n'); process.exit(0); }

const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const name = flag('--name') ?? '';
const role = name.startsWith('Worker') ? 'worker' : name.startsWith('Reviewer') ? 'reviewer' : name.startsWith('Designer') ? 'designer'
  : name.startsWith('Security') ? 'security' : name.startsWith('QA') ? 'qa' : name.startsWith('Writer') ? 'writer' : 'cto';
log({ argv, cwd: process.cwd(), name, role });
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'sess';
const model = flag('--model') ?? 'claude-opus-5-5';
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const sys = (subtype: string, o: Record<string, unknown> = {}) => out({ type: 'system', subtype, session_id: sessionId, ...o });

const mcpCfg = flag('--mcp-config') ? JSON.parse(fs.readFileSync(flag('--mcp-config')!, 'utf8')).mcpServers.app : undefined;
async function callTool(tool: string, args: unknown) {
  const res = await fetch(mcpCfg.url, {
    method: 'POST', headers: { ...mcpCfg.headers, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  const body = await res.json() as any;
  const r = body.result ?? {};
  log({ name, tool, output: r.content?.[0]?.text ?? JSON.stringify(body.error), isError: !!r.isError || !!body.error });
}

/** The next script entry for this role (shared across processes through an append-only counter file). */
function next(): any {
  if (!env.FAKE_SCRIPT) return undefined;
  const script = JSON.parse(fs.readFileSync(env.FAKE_SCRIPT, 'utf8'));
  const counter = `${env.FAKE_SCRIPT}.${role}.count`;
  fs.appendFileSync(counter, 'x');
  const i = fs.statSync(counter).size - 1;
  return (script[role] ?? [])[i];
}

const APPROVE = { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null };
let turns = 0;
let queue = Promise.resolve();
async function turn(text: string) {
  turns++;
  log({ name, role, turn: turns, text });
  // What this agent can read in its working directory: the context files the app writes (documents.ts CONTEXT_FILES).
  const ctx: Record<string, string | null> = {};
  for (const n of ['spec', 'design', 'tech']) { const f = path.join('.assembly-line', 'context', `${n}.md`); ctx[n] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; }
  log({ contextOf: name, contextRole: role, contextTurn: turns, contextFiles: ctx });
  sys('init', { model, apiKeySource: 'none', claude_code_version: '2.1.400', tools: [] });
  sys('session_state_changed', { state: 'running' });
  let result: Record<string, unknown> = { subtype: 'success', is_error: false };
  if (role === 'worker') {
    const s = next() ?? {};
    for (const [f, c] of Object.entries(s.write ?? {})) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(c)); }
    if (s.sleep) await new Promise(r => setTimeout(r, s.sleep));
    if (s.crash) { process.stderr.write('worker crashed\n'); process.exit(3); }
    if (s.report) await callTool('worker_report', s.report);
    if (s.api429) result = { subtype: 'error_during_execution', is_error: true, api_error_status: 429 };
    else if (s.result) result = { subtype: s.result, is_error: s.result !== 'success' };
  } else if (role === 'qa' || role === 'writer') {
    const s = next() ?? {};
    for (const [f, c] of Object.entries(s.write ?? {})) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(c)); }
    if (s.report) await callTool(role === 'qa' ? 'qa_report' : 'docs_report', s.report);
  } else if (role === 'reviewer' || role === 'designer' || role === 'security') {
    const s = next() ?? { verdict: APPROVE };
    if (s.sleep) await new Promise(r => setTimeout(r, s.sleep));
    if (s.invalid) await callTool('review_submit', s.invalid);
    if (s.verdict) await callTool('review_submit', s.verdict);
  }
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: `m${turns}`, model, content: [{ type: 'text', text: `${role} turn ${turns}` }] } });
  out({ type: 'result', ...result, num_turns: 1, result: `${role} turn ${turns}`, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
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
    if (st === 'interrupt') sys('session_state_changed', { state: 'idle' });
    return;
  }
  if (m.type === 'user') { const text = m.message?.content?.[0]?.text ?? ''; queue = queue.then(() => turn(text)); }
});
rl.on('close', () => { void queue.then(() => process.exit(0)); });
