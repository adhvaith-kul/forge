// Fake `codex app-server` for orchestrator tests (JSON-RPC over JSONL).
// Run as: node test/fixtures/fake-codex.ts app-server
// Env:
//   FAKE_LOG               file to append every received message
//   FAKE_CODEX_ACCOUNT     account type from account/read (default chatgpt)
//   FAKE_CODEX_PROVIDER    modelProvider from thread/start (default openai)
//   FAKE_SCENARIO          normal (default) | hang
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const env = process.env;
const scenario = env.FAKE_SCENARIO ?? 'normal';
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const note = (method: string, params: unknown) => out({ method, params });
const log = (o: unknown) => { if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, JSON.stringify(o) + '\n'); };
log({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(env).filter(([k]) => /OPENAI|CODEX/.test(k))) });

const thread = (id: string, extra: Record<string, unknown> = {}) => ({ id, parentThreadId: null, model: 'gpt-5.5', reasoningEffort: 'medium', cliVersion: '0.200.0',
  agentNickname: null, agentRole: null, ...extra });

function runTurn(text: string) {
  note('turn/started', { threadId: 'th_main', turn: { id: 'turn1', status: 'inProgress' } });
  if (scenario === 'hang') return;
  note('item/started', { threadId: 'th_main', turnId: 'turn1', startedAtMs: 1, item: { type: 'collabAgentToolCall', id: 'c1', receiverThreadIds: ['th_sub'], model: 'gpt-5.5-mini', reasoningEffort: 'low' } });
  note('thread/started', { thread: thread('th_sub', { parentThreadId: 'th_main', agentNickname: 'Scout', agentRole: 'explorer', model: 'gpt-5.5-mini', reasoningEffort: 'low' }) });
  note('item/completed', { threadId: 'th_main', turnId: 'turn1', item: { type: 'collabAgentToolCall', id: 'c1', receiverThreadIds: ['th_sub'], model: 'gpt-5.5-mini', reasoningEffort: 'low' } });
  note('turn/started', { threadId: 'th_sub', turn: { id: 'turn_s', status: 'inProgress' } });
  note('item/started', { threadId: 'th_sub', turnId: 'turn_s', startedAtMs: 2, item: { type: 'commandExecution', id: 'x1', command: 'ls' } });
  note('thread/tokenUsage/updated', { threadId: 'th_sub', turnId: 'turn_s', tokenUsage: { total: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 40, reasoningOutputTokens: 5, totalTokens: 440 } } });
  note('turn/completed', { threadId: 'th_sub', turn: { id: 'turn_s', status: 'completed', durationMs: 321 } });
  out({ id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: 'th_main', command: 'rm -rf /' } });
  note('thread/tokenUsage/updated', { threadId: 'th_main', turnId: 'turn1', tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100, reasoningOutputTokens: 20, totalTokens: 1100 } } });
  note('item/completed', { threadId: 'th_main', turnId: 'turn1', item: { type: 'agentMessage', id: 'a1', text: `done: ${text}` } });
  note('turn/completed', { threadId: 'th_main', turn: { id: 'turn1', status: 'completed' } });
}

/**
 * Turns with an output schema (reviews, reports) under FAKE_SCRIPT: the next entry of the script's `codex` list,
 * shared across processes. Entry: { message?: string | object, status?: 'completed' | 'failed', errorInfo?: string }.
 * Exhausted: an approving verdict.
 */
function scriptedTurn() {
  const script = JSON.parse(fs.readFileSync(env.FAKE_SCRIPT!, 'utf8'));
  const counter = `${env.FAKE_SCRIPT}.codex.count`;
  fs.appendFileSync(counter, 'x');
  const e = (script.codex ?? [])[fs.statSync(counter).size - 1] ?? { message: { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null } };
  note('turn/started', { threadId: 'th_main', turn: { id: 'turn1', status: 'inProgress' } });
  if (e.message !== undefined) {
    note('item/completed', { threadId: 'th_main', turnId: 'turn1', item: { type: 'agentMessage', id: 'a1', text: typeof e.message === 'string' ? e.message : JSON.stringify(e.message) } });
  }
  const status = e.status ?? 'completed';
  note('turn/completed', { threadId: 'th_main', turn: { id: 'turn1', status, ...(status === 'failed' ? { error: { message: 'failed', codexErrorInfo: e.errorInfo ?? 'other' } } : {}) } });
}

let threadCwd: string | null = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  log(m);
  if (m.method === undefined) return; // a response to our approval request
  const reply = (result: unknown) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ userAgent: 'fake-codex' });
    case 'initialized': return;
    case 'account/read': return reply({ account: { type: env.FAKE_CODEX_ACCOUNT ?? 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: false });
    case 'thread/start':
      threadCwd = typeof m.params.cwd === 'string' ? m.params.cwd : null;
      reply({ thread: thread('th_main'), model: 'gpt-5.5', modelProvider: env.FAKE_CODEX_PROVIDER ?? 'openai', reasoningEffort: 'medium',
        cwd: m.params.cwd, sandbox: m.params.sandbox, approvalPolicy: m.params.approvalPolicy });
      return note('thread/started', { thread: thread('th_main') });
    case 'turn/start':
      reply({ turn: { id: 'turn1', status: 'inProgress' } });
      // What this agent can read in its working directory: each context file the app writes (documents.ts CONTEXT_FILES),
      // read by the path its prompt gives, relative to the thread's cwd (as a reviewer's shell `cat` would).
      if (threadCwd) {
        const files: Record<string, string | null> = {};
        for (const name of ['spec', 'design', 'tech']) { const f = path.join(threadCwd, '.assembly-line', 'context', `${name}.md`); files[name] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; }
        log({ contextFiles: files, cwd: threadCwd });
      }
      if (m.params.outputSchema && env.FAKE_SCRIPT) return scriptedTurn();
      return runTurn(m.params.input?.[0]?.text ?? '');
    case 'turn/interrupt':
      reply({});
      return note('turn/completed', { threadId: 'th_main', turn: { id: m.params.turnId, status: 'interrupted' } });
    default: return out({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
rl.on('close', () => process.exit(0));
