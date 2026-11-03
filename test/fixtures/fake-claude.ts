// Fake `claude` CLI for tests. Run as: node test/fixtures/fake-claude.ts <claude args...>
//
// Env:
//   FAKE_CLAUDE_LOG        file to append one JSON line per invocation {argv, env, cwd, pid}
//   FAKE_SCENARIO          comma list applied to every turn (see SCENARIOS); turns can also
//                          carry [[tag]] markers in their content
//   FAKE_AUTH              claude.ai (default) | api_key | logged_out   (for `auth status`)
//   FAKE_HELP_OMIT         comma list of flags to drop from --help
//   FAKE_REJECT_FLAG       a flag that makes the CLI fail with "unknown option"
//   FAKE_MISSING_SESSIONS  comma list of session ids (or *) that --resume cannot find
//   FAKE_ACCOUNT_KEY       apiKeySource reported in the initialize account
//   FAKE_DELAY_MS          per-delta delay (default 2)
//   FAKE_CLAUDE_INPUTS     file to append each stream-json user message's content to (one JSON line each)
//
// Scenarios: mismatch_init, mismatch_assistant, refusal_fallback, rate_limit, crash, api_key,
//   mcp_tool, mcp_modern, slow, ignore_interrupt, compact, noise

import fs from 'node:fs';
import readline from 'node:readline';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const env = process.env;

if (env.FAKE_CLAUDE_LOG) {
  const keep = Object.fromEntries(Object.entries(env).filter(([k]) =>
    /ANTHROPIC|OPENAI|CLAUDE|CODEX|OPENROUTER|ENABLE_TOOL_SEARCH|AWS_BEARER|FAKE_/.test(k)));
  fs.appendFileSync(env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, env: keep, envKeys: Object.keys(env), cwd: process.cwd(), pid: process.pid }) + '\n');
}

const HELP = `Usage: claude [options] [command] [prompt]

Options:
  --allowedTools, --allowed-tools <tools...>  Comma or space-separated list of tool names to allow
  --disable-slash-commands              Disable all skills and commands
  --disallowedTools, --disallowed-tools <tools...>  deny list
  --effort <level>                      Effort level (low, medium, high, xhigh, max)
  --fallback-model <model>              Enable automatic fallback
  --include-partial-messages            Include partial message chunks
  --input-format <format>               Input format (choices: "text", "stream-json")
  --mcp-config <configs...>             Load MCP servers from JSON files or strings
  --model <model>                       Model for the current session
  --no-session-persistence              Disable session persistence
  --output-format <format>              Output format (choices: "text", "json", "stream-json")
  --permission-mode <mode>              Permission mode (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")
  --permission-prompts <target>         Who answers permission prompts (choices: "host", "none", default: "host")
  -p, --print                           Print response and exit
  --restricted                          Restricted mode
  -r, --resume [value]                  Resume a conversation
  --session-id <uuid>                   Use a specific session ID
  --setting-sources <sources>           Comma-separated list of setting sources
  --settings <file-or-json>             Settings JSON
  --strict-mcp-config                   Only use MCP servers from --mcp-config
  --system-prompt <prompt>              System prompt
  --system-prompt-snapshot <on|off>     Snapshot (choices: "on", "off")
  --tools <tools...>                    Built-in tools
  --verbose                             Verbose
  -v, --version                         Output the version number
`;

function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (argv[0] === '--help' || argv[0] === '-h') {
  const omit = (env.FAKE_HELP_OMIT ?? '').split(',').filter(Boolean);
  process.stdout.write(HELP.split('\n').filter((l) => !omit.some((f) => new RegExp(`(^|[\\s,])${f}(?=[\\s,<]|$)`).test(l))).join('\n'));
  process.exit(0);
}
if (argv[0] === '--version' || argv[0] === '-v') { process.stdout.write('2.1.308 (Claude Code)\n'); process.exit(0); }
if (argv[0] === 'auth' && argv[1] === 'status') {
  const a = env.FAKE_AUTH ?? 'claude.ai';
  const out = a === 'logged_out' ? { loggedIn: false }
    : a === 'api_key' ? { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }
      : { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'owner@example.com', subscriptionType: 'max', orgId: 'org-x' };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(0);
}
if (!argv.includes('-p')) { process.stderr.write('fake-claude: interactive mode unsupported\n'); process.exit(2); }
if (env.FAKE_REJECT_FLAG && argv.includes(env.FAKE_REJECT_FLAG)) {
  process.stderr.write(`error: unknown option '${env.FAKE_REJECT_FLAG}'\n`);
  process.exit(1);
}
const resumeId = flag('--resume');
if (resumeId) {
  const missing = (env.FAKE_MISSING_SESSIONS ?? '').split(',');
  if (missing.includes('*') || missing.includes(resumeId)) {
    process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
    process.exit(1);
  }
}
const sessionId = resumeId ?? flag('--session-id') ?? crypto.randomUUID();
const requested = flag('--model');
const ALIAS: Record<string, string> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5', haiku: 'claude-haiku-4-5' };
const base = requested ? (ALIAS[requested] ?? requested) : 'claude-opus-5-5';
const reportedModel = base.startsWith('claude-') && !base.includes('[') ? `${base}-20261001` : base;
const delay = Number(env.FAKE_DELAY_MS ?? 2);

const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();

let interrupted = false;
let turnNo = 0;
const queue: string[] = [];
let running = false;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m: any;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const sub = m.request?.subtype;
    if (sub === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        commands: [], agents: [], output_style: 'default', available_output_styles: ['default'],
        models: [
          { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku', description: 'Haiku 4.5', supportsEffort: false },
          { value: 'fable', resolvedModel: 'claude-fable-1', displayName: 'Fable', description: 'Fable' },
          { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus 1M', description: '1M context' },
        ],
        account: { email: 'owner@example.com', subscriptionType: 'max', tokenSource: 'claude.ai', apiProvider: 'firstParty',
          ...(env.FAKE_ACCOUNT_KEY ? { apiKeySource: env.FAKE_ACCOUNT_KEY } : {}) },
        claude_code_version: '2.1.308',
      } } });
    } else if (sub === 'interrupt') {
      const ignore = (env.FAKE_SCENARIO ?? '').includes('ignore_interrupt') || currentTags.has('ignore_interrupt');
      if (!ignore) {
        interrupted = true;
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { still_queued: [] } } });
      }
    } else {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `unknown subtype ${sub}` } });
    }
    return;
  }
  if (m.type === 'control_response') return;
  if (m.type === 'user') {
    if (env.FAKE_CLAUDE_INPUTS) fs.appendFileSync(env.FAKE_CLAUDE_INPUTS, JSON.stringify(m.message?.content) + '\n');
    queue.push(typeof m.message?.content === 'string' ? m.message.content : JSON.stringify(m.message?.content));
    void pump();
  }
});
rl.on('close', async () => { while (running) await sleep(5); process.exit(0); });

let currentTags = new Set<string>();

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await turn(queue.shift()!);
  running = false;
}

function result(extra: Record<string, unknown>) {
  out({
    type: 'result', subtype: 'success', is_error: false, duration_ms: 10, duration_api_ms: 8, num_turns: 1,
    result: '', stop_reason: 'end_turn', session_id: sessionId, total_cost_usd: 0.1234,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 2 },
    modelUsage: { [reportedModel]: { inputTokens: 10, outputTokens: 5 } },
    permission_denials: [], terminal_reason: 'completed', uuid: uuid(), ...extra,
  });
}

async function streamText(textOut: string, model: string, chunk: number, ms: number): Promise<string | null> {
  out({ type: 'stream_event', event: { type: 'message_start', message: { model, id: 'msg_1' } }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  let sent = '';
  for (let i = 0; i < textOut.length; i += chunk) {
    if (interrupted) return sent;
    const d = textOut.slice(i, i + chunk);
    sent += d;
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: d } }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    await sleep(ms);
  }
  out({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  return null;
}

async function mcpCall(modern: boolean): Promise<{ name: string; text: string; status: number[] }> {
  const raw = flag('--mcp-config')!;
  const cfg = JSON.parse(fs.existsSync(raw) ? fs.readFileSync(raw, 'utf8') : raw);
  const srv = cfg.mcpServers.app;
  const statuses: number[] = [];
  let id = 0;
  const post = async (method: string, params: Record<string, unknown> = {}, notify = false) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...srv.headers };
    const body: Record<string, unknown> = { jsonrpc: '2.0', method, params };
    if (!notify) body.id = ++id;
    if (modern) {
      params._meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'fake', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
      headers['mcp-protocol-version'] = '2026-07-28';
      headers['mcp-method'] = method;
      if (typeof params.name === 'string') headers['mcp-name'] = params.name;
    } else if (method !== 'initialize') headers['mcp-protocol-version'] = '2025-11-25';
    const r = await fetch(srv.url, { method: 'POST', headers, body: JSON.stringify(body) });
    statuses.push(r.status);
    return r.status === 202 ? null : await r.json();
  };
  if (!modern) {
    await post('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    await post('notifications/initialized', {}, true);
  }
  const list = await post('tools/list');
  const name = list.result.tools[0].name;
  const call = await post('tools/call', { name, arguments: { text: 'from-fake' } });
  return { name, text: call.result.content[0].text, status: statuses };
}

async function turn(content: string) {
  turnNo++;
  interrupted = false;
  const tags = new Set([...(env.FAKE_SCENARIO ?? '').split(',').filter(Boolean), ...[...content.matchAll(/\[\[(\w+)\]\]/g)].map((x) => x[1])]);
  currentTags = tags;
  const clean = content.replace(/\[\[\w+\]\]/g, '').trim();
  const initModel = tags.has('mismatch_init') ? 'claude-sonnet-9-9-20260101' : reportedModel;
  const asstModel = tags.has('mismatch_assistant') ? 'claude-sonnet-9-9-20260101' : reportedModel;

  out({ type: 'system', subtype: 'init', session_id: sessionId, model: initModel, cwd: process.cwd(),
    tools: argv.includes('--restricted') ? ['Read', 'Grep', 'Glob'] : [], mcp_servers: flag('--mcp-config') ? [{ name: 'app', status: 'connected' }] : [],
    permissionMode: flag('--permission-mode'), apiKeySource: tags.has('api_key') ? 'ANTHROPIC_API_KEY' : 'none',
    claude_code_version: '2.1.308', slash_commands: [], output_style: 'default', skills: [], plugins: [], uuid: uuid() });
  if (tags.has('noise')) {
    out({ type: 'totally_new_event', foo: 1 });
    process.stdout.write('not json at all\n');
    out({ type: 'system', subtype: 'hook_started' });
  }
  if (tags.has('compact')) out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 123456 }, session_id: sessionId, uuid: uuid() });

  if (tags.has('refusal_fallback')) {
    out({ type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', original_model: reportedModel, fallback_model: 'claude-sonnet-5-20261001', content: 'fell back', session_id: sessionId, uuid: uuid() });
  }

  if (tags.has('rate_limit')) {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1793300000, utilization: 1 }, session_id: sessionId, uuid: uuid() });
    out({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your limit · resets 5pm" }] }, error: 'rate_limit', parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    result({ subtype: 'success', is_error: true, result: "You've hit your limit · resets 5pm", modelUsage: {}, usage: { input_tokens: 0, output_tokens: 0 } });
    return;
  }

  let prefix = '';
  if (tags.has('mcp_tool') || tags.has('mcp_modern')) {
    // [[narrate]]: a text block before the tool call ("Now the tool."), streamed like Claude Code streams one.
    if (tags.has('narrate')) await streamText('Now the tool.', asstModel, 5, 1);
    const r = await mcpCall(tags.has('mcp_modern'));
    out({ type: 'assistant', message: { model: asstModel, role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: `mcp__app__${r.name}`, input: { text: 'from-fake' } }] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: r.text }] }] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    prefix = `Tool said: ${r.text}. `;
  }

  // Thinking (shapes of Claude Code stream-json): streamed deltas + the full block in the assistant message
  // ([[thinking]]), only the full block ([[thinking_full]]), or a redacted block ([[thinking_redacted]]).
  if (tags.has('thinking') || tags.has('thinking_redacted')) {
    const ev = (event: Record<string, unknown>) => out({ type: 'stream_event', event, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    ev({ type: 'message_start', message: { model: asstModel, id: 'msg_t' } });
    if (tags.has('thinking_redacted')) ev({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'xyz' } });
    else {
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
      for (const d of ['Let me check ', 'the repository.']) ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: d } });
      ev({ type: 'content_block_stop', index: 0 });
    }
    out({ type: 'assistant', message: { model: asstModel, role: 'assistant', id: 'msg_t', content: [tags.has('thinking_redacted') ? { type: 'redacted_thinking', data: 'xyz' } : { type: 'thinking', thinking: 'Let me check the repository.', signature: 's' }] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  }
  if (tags.has('thinking_full')) {
    out({ type: 'assistant', message: { model: asstModel, role: 'assistant', id: 'msg_f', content: [{ type: 'thinking', thinking: 'Whole block only.', signature: 's' }] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  }

  const reply = `${prefix}Echo(turn=${turnNo}): ${clean}`;
  const slow = tags.has('slow') || tags.has('ignore_interrupt');
  if (tags.has('crash')) {
    await streamText(reply.slice(0, 4), asstModel, 4, 1);
    process.exit(3);
  }
  const partial = await streamText(reply, asstModel, slow ? 2 : 5, slow ? 40 : delay);
  if (partial !== null) {
    out({ type: 'assistant', message: { model: asstModel, role: 'assistant', content: [{ type: 'text', text: partial }] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
    result({ subtype: 'error_during_execution', is_error: true, result: '', terminal_reason: 'aborted_streaming', errors: ['aborted'] });
    return;
  }
  out({ type: 'assistant', message: { model: asstModel, role: 'assistant', content: [{ type: 'text', text: reply }], usage: { input_tokens: 10, output_tokens: 5 } }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1793300000, rateLimitType: 'five_hour', utilization: 0.04,
    unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: 1793300000 }, seven_day: { utilization: 0.2, resetsAt: 1793800000 } } }, session_id: sessionId, uuid: uuid() });
  result({ result: reply });
}
