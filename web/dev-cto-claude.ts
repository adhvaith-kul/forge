// Dev-only fake `claude` CLI for the CTO in the offline playground (web/dev-server.ts). No network beyond the app's own
// local MCP endpoint, no model calls. It answers with scripted text and calls the app's real CTO tools, so the Work view
// shows a live CTO: thinking, status posts, @CTO replies in discussions, decisions after your answers.
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
// Every flag the app checks for in `claude --help` (server/providers/claude-cli/flags.ts, server/orchestrator/claudeArgs.ts).
const FLAGS = ['--allowedTools', '--disable-slash-commands', '--disallowedTools', '--effort', '--include-partial-messages', '--input-format',
  '--mcp-config', '--model', '--no-session-persistence', '--output-format', '--print', '--restricted', '--resume', '--session-id',
  '--setting-sources', '--settings', '--strict-mcp-config', '--system-prompt-snapshot', '--tools', '--verbose', '--system-prompt-file',
  '--include-hook-events', '--forward-subagent-text', '--name', '--max-turns'];
if (argv.includes('--help')) {
  const lines = FLAGS.map(f => `  ${f === '--name' ? '-n, ' : ''}${f} <x>   description`);
  lines.push('  --permission-mode <mode>   (choices: "acceptEdits", "dontAsk", "plan")', '  --permission-prompts <t>   (choices: "host", "none")');
  process.stdout.write(`Usage: claude [options]\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
if (argv.includes('--version')) { process.stdout.write('2.1.400 (Claude Code)\n'); process.exit(0); }

const flag = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'dev-session';
const model = flag('--model') ?? 'claude-opus-5-5';
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const sys = (subtype: string, o: Record<string, unknown> = {}) => out({ type: 'system', subtype, session_id: sessionId, ...o });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const mcp = flag('--mcp-config') ? JSON.parse(fs.readFileSync(flag('--mcp-config')!, 'utf8')).mcpServers.app : undefined;

let toolSeq = 0;
async function call(name: string, args: Record<string, unknown>) {
  const id = `tu_${++toolSeq}`;
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: `m_${id}`, model, content: [{ type: 'tool_use', id, name: `mcp__app__${name}`, input: args }] } });
  let text = '';
  try {
    const res = await fetch(mcp.url, {
      method: 'POST', headers: { ...mcp.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: toolSeq, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.json() as any;
    text = body.result?.content?.[0]?.text ?? JSON.stringify(body.error ?? body);
  } catch (e) { text = String(e); }
  out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  return text;
}

const STATUS = `**Where things stand**
- *Append-only attempt log* — output 2 of attempt 1. The reviewer (GPT) asked for the admin fix-up script to stop updating rows in place; the worker is on it.
- *Item response model v1* — attempt 2 is waiting on your answer about the IRT library.
- *Show worked solution after submit* — approved by its reviewer, waiting to merge.
- *Pin rubric version on each score* — ticket cut; it starts when the attempt log lands (dependency).`;

async function turn(text: string) {
  sys('init', { model, apiKeySource: 'none', claude_code_version: '2.1.400', tools: [] });
  sys('session_state_changed', { state: 'running' });
  await sleep(1400);
  let reply = 'Noted.';
  const mention = /discussion_reply \(message_id "([^"]+)"\)/.exec(text);
  if (mention) {
    await call('discussion_reply', { message_id: mention[1], text: `${STATUS}\n\nNothing in flight conflicts with re-scoring; I'd start it after the attempt log merges, since both touch the score writer.` });
    reply = 'Answered in the discussion.';
  }
  if (text.includes('Owner answered your question')) {
    const choice = /option \d+ "([^"]+)"/.exec(text)?.[1] ?? 'your answer';
    await call('decision_record', { text: `Item response model: ${choice}`, rationale: 'The owner chose this when asked which IRT approach the worker may use.' });
    await call('status_post', { text: `Recorded your choice (*${choice}*) as a decision. I'll put it in the ticket instructions for attempt 2 of *Item response model v1*.` });
    reply = 'Recorded the decision and updated the plan.';
  }
  if (text.includes('[simulate work]')) {
    await call('status_post', { text: 'Starting a worker on the next open ticket (*Pin rubric version on each score*); a GPT reviewer follows when its output is ready.' });
    reply = 'Starting the next ticket.';
  }
  const finished = /"([^"]+)" \[[^\]]+\](?: on ticket \S+)? finished its turn/.exec(text);
  if (finished && !text.includes('[simulate work]')) {
    await call('status_post', { text: `${finished[1]} finished its turn. Sending the output on to checks and review.` });
    reply = 'Moved the output on to checks and review.';
  }
  if (/Owner, in your CTO chat:/.test(text) && !text.includes('[simulate work]')) reply = STATUS;
  out({ type: 'assistant', parent_tool_use_id: null, message: { id: `m_final_${toolSeq}`, model, content: [{ type: 'text', text: reply }] } });
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 + toolSeq, result: reply,
    usage: { input_tokens: 9_800, output_tokens: 640, cache_read_input_tokens: 31_000, cache_creation_input_tokens: 1_200 } });
  sys('session_state_changed', { state: 'idle' });
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize'
      ? { models: [{ value: model, displayName: model }], account: { apiKeySource: 'none', apiProvider: 'firstParty' } } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type === 'user') { const text = m.message?.content?.[0]?.text ?? ''; queue = queue.then(() => turn(text)); }
});
rl.on('close', () => { void queue.then(() => process.exit(0)); });
