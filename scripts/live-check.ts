// Owner-approved live verification against the real subscriptions, with a hard call budget.
// Usage: node scripts/live-check.ts --yes [--gpt-model <slug>] [--skip-gpt] [--skip-claude]
// Uses the app's real data dir and Keychain so the ChatGPT sign-in persists for the app.
import { execFile } from 'node:child_process';
import { loadConfig } from '../server/config.ts';
import { defaultSecretStore } from '../server/secrets/store.ts';
import { SiwcAuth } from '../server/providers/siwc/oauth.ts';
import { ChatGptAdapter, jsonFileCapabilities } from '../server/providers/siwc/adapter.ts';
import { ClaudeCliAdapter } from '../server/providers/claude-cli/index.ts';
import { createMcpRegistry } from '../server/mcp/registry.ts';
import http from 'node:http';
import type { ProviderAdapter, TurnEvent, TurnRequest } from '../server/providers/types.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (!flag('--yes')) { console.log('Refusing to make live calls without --yes.'); process.exit(1); }

const MAX_CALLS = 8;
let calls = 0;
const spend = (n = 1) => {
  if (calls + n > MAX_CALLS) throw new Error(`Call budget (${MAX_CALLS}) would be exceeded; stopping.`);
  calls += n;
};
const log = (...a: unknown[]) => console.log(...a);
const redact = (s: string) => s.replace(/(eyJ[\w-]{10,}\.[\w-]+\.[\w-]+)|(oaiapp_\w+)/g, '[redacted]');

async function turn(p: ProviderAdapter, req: TurnRequest, label: string) {
  const ev: TurnEvent[] = [];
  let text = '';
  for await (const e of p.runTurn(req)) {
    ev.push(e);
    if (e.type === 'text') text += e.delta;
  }
  const end = ev.at(-1)!;
  const model = ev.find(e => e.type === 'model');
  const usage = ev.filter(e => e.type === 'usage');
  const limits = ev.filter(e => e.type === 'limits');
  const notices = ev.filter(e => e.type === 'notice');
  const tools = ev.filter(e => e.type === 'tool_call' || e.type === 'tool_result');
  log(`\n[${label}] → ${end.type}${end.type === 'error' ? ` ${end.code}: ${redact(end.message)}` : ''}`);
  log(`  reported model: ${model && 'reported' in model ? model.reported : '(none)'}`);
  log(`  text: ${JSON.stringify(text.slice(0, 200))}`);
  if (tools.length) log(`  tool events: ${tools.map(t => t.type === 'tool_call' ? `call ${t.call.name}` : `result ${t.result.isError ? 'ERROR' : 'ok'}`).join(', ')}`);
  for (const u of usage) log(`  usage (measured): ${JSON.stringify((u as { usage: unknown }).usage)}`);
  for (const l of limits) log(`  limits (provider-reported): ${JSON.stringify((l as { limits: unknown }).limits).slice(0, 300)}`);
  for (const n of notices) log(`  notice: ${JSON.stringify(n)}`);
  return { end, text };
}

const config = loadConfig();
const secrets = defaultSecretStore(config.dataDir);
const echoTool = {
  name: 'lookup_codename',
  description: 'Returns the project codename. Call it when asked for the codename.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};
const execEcho = async (c: { id: string }) => ({ callId: c.id, output: 'The codename is BLUE HERON.' });

// ---------------------------------------------------------------- ChatGPT
if (!flag('--skip-gpt')) {
  const auth = new SiwcAuth({ secrets, appName: 'Founders Office', oauthPort: config.oauthPort });
  let st = await auth.status();
  if (!st.signedIn || !st.scopesOk) {
    const { authorizeUrl, completion } = await auth.beginSignIn({ forceConsent: st.signedIn && !st.scopesOk });
    log('\nOpen this URL to sign in with ChatGPT (opening it in your browser now):\n' + authorizeUrl + '\n');
    execFile('open', [authorizeUrl], () => {});
    await completion;
    st = await auth.status();
  }
  log(`ChatGPT: signedIn=${st.signedIn} scopesOk=${st.scopesOk} plan=${st.plan ?? '(not in token)'}`);
  const gpt = new ChatGptAdapter({ auth, capabilities: jsonFileCapabilities(config.dataDir) });
  const cat = await gpt.listModels({ refresh: true });
  log(`ChatGPT models available to this account (${cat.models.length}): ${cat.models.map(m => m.id).join(', ')}`);
  const model = opt('--gpt-model') ?? cat.models.find(m => /luna/.test(m.id))?.id ?? cat.models[0]?.id;
  if (!model) throw new Error('No ChatGPT models listed for this account');
  log(`Using ${model} for the GPT checks.`);

  spend();
  await turn(gpt, { sessionKey: 'live', model, instructions: 'You are a terse assistant.', input: [{ role: 'user', text: 'Reply with exactly: pong' }] }, 'GPT plain turn');

  spend(2);
  const caps = await gpt.probeEffort(model, ['low', 'high']);
  log(`\n[GPT effort probe low/high] ${JSON.stringify(caps)}`);

  spend(2); // tool call + follow-up request
  await turn(gpt, { sessionKey: 'live', model, instructions: 'Use tools when relevant. Be terse.',
    input: [{ role: 'user', text: 'What is the project codename? Use the tool.' }], tools: [echoTool], executeTool: execEcho, maxToolRounds: 2 }, 'GPT tool turn');
}

// ---------------------------------------------------------------- Claude
if (!flag('--skip-claude')) {
  const mcp = createMcpRegistry();
  const srv = http.createServer((req, res) => void mcp.handle(req, res));
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  const claude = new ClaudeCliAdapter({ dataDir: config.dataDir + '/live-check', bin: config.claudeBin, mcp: { registry: mcp, url: `http://127.0.0.1:${port}/mcp` } });
  log('\nClaude:', JSON.stringify(await claude.status()));
  const cat = await claude.listModels({ refresh: true });
  const haiku = cat.models.find(m => /haiku-5/.test(m.id))?.id ?? 'claude-haiku-5-5';
  const opus = cat.models.find(m => /opus-5-5/.test(m.id))?.id ?? 'claude-opus-5-5';

  spend();
  await turn(claude, { sessionKey: 'live-haiku', model: haiku, effort: 'low', instructions: 'Use tools when relevant. Be terse.',
    input: [{ role: 'user', text: 'What is the project codename? Use the tool.' }], tools: [echoTool], executeTool: execEcho, maxToolRounds: 2 }, `Claude ${haiku} tool turn via MCP`);

  spend();
  await turn(claude, { sessionKey: 'live-opus', model: opus, effort: 'low', instructions: 'You are a terse assistant.',
    input: [{ role: 'user', text: 'Reply with exactly: pong' }] }, `Claude ${opus} plain turn`);

  await claude.shutdown();
  srv.close();
}

log(`\nDone. Model requests used: ${calls}/${MAX_CALLS}.`);
process.exit(0);
