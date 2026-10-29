// Fake `claude` CLI for orchestrator tests: emits the task / hook / session-state events the org chart reads.
// Run as: node test/fixtures/fake-orch-claude.ts <claude args...>
// Env:
//   FAKE_LOG            file to append {argv, env, cwd} per invocation
//   FAKE_HELP_OMIT      comma list of flags to drop from --help
//   FAKE_ACCOUNT_KEY    apiKeySource in the initialize response (default none)
//   FAKE_INIT_KEY       apiKeySource in system/init (default none)
//   FAKE_INIT_MODEL     model reported in system/init (default: the --model value)
//   FAKE_SCENARIO       normal (default) | hang | credit_subagent | overage | exit_error
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const env = process.env;
if (env.FAKE_LOG) {
  const keep = Object.fromEntries(Object.entries(env).filter(([k]) => /ANTHROPIC|OPENAI|CLAUDE|CODEX|FAKE_/.test(k)));
  fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ argv, env: keep, cwd: process.cwd() }) + '\n');
}

const FLAGS = ['--allowedTools', '--disable-slash-commands', '--disallowedTools', '--effort', '--include-partial-messages', '--input-format',
  '--mcp-config', '--model', '--no-session-persistence', '--output-format', '--print', '--restricted', '--resume', '--session-id',
  '--setting-sources', '--settings', '--strict-mcp-config', '--system-prompt-snapshot', '--tools', '--verbose',
  '--include-hook-events', '--forward-subagent-text', '--name'];
if (argv.includes('--help')) {
  const omit = new Set((env.FAKE_HELP_OMIT ?? '').split(',').filter(Boolean));
  const lines = FLAGS.filter(f => !omit.has(f)).map(f => `  ${f === '--name' ? '-n, ' : ''}${f} <x>   description`);
  if (!omit.has('--permission-mode')) lines.push('  --permission-mode <mode>   (choices: "acceptEdits", "dontAsk", "plan")');
  if (!omit.has('--permission-prompts')) lines.push('  --permission-prompts <t>   (choices: "host", "none")');
  process.stdout.write(`Usage: claude [options]\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
if (argv.includes('--version')) { process.stdout.write('2.1.400 (Claude Code)\n'); process.exit(0); }

const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'sess';
const model = flag('--model') ?? 'claude-opus-5-5';
const scenario = env.FAKE_SCENARIO ?? 'normal';
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const sys = (subtype: string, o: Record<string, unknown> = {}) => out({ type: 'system', subtype, session_id: sessionId, ...o });

function turn(text: string) {
  sys('init', { model: env.FAKE_INIT_MODEL ?? model, apiKeySource: env.FAKE_INIT_KEY ?? 'none', claude_code_version: '2.1.400', tools: [] });
  sys('session_state_changed', { state: 'running' });
  if (scenario === 'exit_error') { process.stderr.write('boom: something broke\n'); process.exit(3); }
  if (scenario === 'hang') return;
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model, content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: {} }] } });
  sys('task_started', { task_id: 't1', tool_use_id: 'tu1', description: 'Explore the repo', task_type: 'local_agent', subagent_type: 'Explore', spawn_depth: 1 });
  sys('hook_started', { hook_event: 'SubagentStart', hook_input: { hook_event_name: 'SubagentStart', agent_id: 't1', effort: { level: 'medium' }, agent_transcript_path: '/tmp/t1.jsonl' } });
  sys('task_started', { task_id: 'sh1', description: 'npm test', task_type: 'local_bash' }); // not an agent
  out({ type: 'assistant', parent_tool_use_id: 'tu1', message: { id: 'm2', model: scenario === 'credit_subagent' ? 'claude-fable-5-1' : 'claude-haiku-5-5',
    content: [{ type: 'tool_use', id: 'tu2', name: 'Grep', input: {} }] } });
  sys('task_started', { task_id: 't2', parent_task_id: 't1', tool_use_id: 'tu3', description: 'Nested look', task_type: 'local_agent', spawn_depth: 2 });
  sys('task_progress', { task_id: 't1', usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 900 }, last_tool_name: 'Grep' });
  sys('task_notification', { task_id: 't2', status: 'completed', summary: 'Nothing nested', usage: { total_tokens: 300, tool_uses: 1, duration_ms: 200 } });
  sys('task_notification', { task_id: 't1', status: 'completed', summary: 'Found 3 files', usage: { total_tokens: 1500, tool_uses: 4, duration_ms: 1000 } });
  sys('background_tasks_changed', { tasks: [{ task_id: 'amb', ambient: true }, { task_id: 't3', task_type: 'local_agent', description: 'Late joiner', status: 'running' }] });
  out({ type: 'rate_limit_event', rate_limit_info: scenario === 'overage' ? { status: 'allowed', isUsingOverage: true } : { status: 'allowed' } });
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm3', model, content: [{ type: 'text', text: `done: ${text}` }] } });
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'done',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } });
  sys('session_state_changed', { state: 'idle' });
}

const SANDBOX_REPORT = (on: boolean) => ({ supported: true, locked: true, overrides_locked: true, enabled: on, enabled_in_settings: true, mode: 'regular',
  ...(on ? {} : { unavailable_reason: 'sandbox dependencies missing (fake)' }), unsandboxed_fallback: false, dependencies: { errors: [], warnings: [] } });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const st = m.request?.subtype;
    const response = st === 'initialize'
      ? { models: [{ value: model, displayName: model }], account: { apiKeySource: env.FAKE_ACCOUNT_KEY ?? 'none', apiProvider: 'firstParty' } }
      : st === 'get_sandbox_dialog' ? SANDBOX_REPORT(env.FAKE_SANDBOX !== 'off') : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    if (st === 'interrupt') sys('session_state_changed', { state: 'idle' });
    return;
  }
  if (m.type === 'user') turn(m.message?.content?.[0]?.text ?? '');
});
rl.on('close', () => process.exit(0));
