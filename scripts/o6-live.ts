// O6 live run (docs/LIVE-VERIFICATION.md §O6): drives the RUNNING app through one small, real piece of work on a
// throwaway repository. Nothing live happens without an explicit step and --yes; `setup` and `status` make no model calls.
//
//   node scripts/o6-live.ts setup --reviewer-model <codex model id> [--port 4317]
//       Creates a throwaway repo in <data dir>-o6-live/ (next to the app's data dir), a project "O6 live check" connected to it, reviewers = GPT
//       (Codex, the given model), check command `node --test`, and one Ready roadmap step. Work mode stays OFF.
//   node scripts/o6-live.ts status                     read-only summary (project, CTO, agents, tickets, merges)
//   node scripts/o6-live.ts cto-hello --yes            Work mode ON + one CTO turn (Claude, your plan)
//   node scripts/o6-live.ts ticket --yes               the CTO cuts a ticket and starts one Claude worker; reviews follow
//   node scripts/o6-live.ts merge --yes                you approve the waiting merge (the app merges in its own clone)
//   node scripts/o6-live.ts revert --yes               reverts that merge (roadmap item back to Ready)
//   node scripts/o6-live.ts off --yes                  Work mode OFF (stops every agent of the project)
//
// Never: API keys, pushes, or anything outside the throwaway repo and the app's own clone of it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const step = args[0];
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const yes = args.includes('--yes');
const port = Number(flag('--port') ?? process.env.AL_PORT ?? 4317);
const base = `http://127.0.0.1:${port}`;
const dataDir = process.env.AL_DATA_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'AssemblyLine');
const liveDir = path.join(dataDir, 'o6-live');
const stateFile = path.join(liveDir, 'state.json');
/** The throwaway repo lives next to the data dir: the app refuses to connect a local repo inside its own data dir. */
const repoParent = `${dataDir.replace(/\/+$/, '')}-o6-live`;

type State = { projectId: string; repoPath: string; repoId: string; itemId: string; createdAt: string };
const readState = (): State => {
  if (!fs.existsSync(stateFile)) die(`No O6 project yet. Run: node scripts/o6-live.ts setup --reviewer-model <id>`);
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
};
function die(msg: string): never { console.error(msg); process.exit(1); }

let token = '';
async function api(p: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  if (!token) {
    const html = await (await fetch(`${base}/`)).text().catch(() => die(`The app is not running at ${base}.`));
    token = /name="al-token" content="([^"]+)"/.exec(html)?.[1] ?? die('Could not read the app token from the page.');
  }
  const res = await fetch(`${base}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': token, 'content-type': 'application/json', origin: base },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) die(`${init.method ?? 'GET'} ${p} → ${res.status}: ${body.error ?? JSON.stringify(body)}${body.code ? ` (${body.code})` : ''}`);
  return body;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Prints the plan and exits unless --yes was given. */
function confirm(what: string[]) {
  console.log(`This step will:\n${what.map(w => `  - ${w}`).join('\n')}`);
  if (!yes) { console.log('\nNothing was done. Re-run with --yes to go ahead.'); process.exit(0); }
  console.log('');
}

// ------------------------------------------------------------------------------------------------ steps

async function setup() {
  const reviewerModel = flag('--reviewer-model') ?? die('setup needs --reviewer-model <Codex model id> (the GPT reviewer; pick one your ChatGPT plan offers in Codex).');
  if (fs.existsSync(stateFile)) die(`An O6 project already exists (${stateFile}). Remove that file first to start over.`);
  console.log('Setup makes no model calls: it creates a local repo and a project in the running app (Work mode stays off).\n');
  const repoPath = path.join(repoParent, `repo-${Date.now()}`);
  fs.mkdirSync(liveDir, { recursive: true });
  fs.mkdirSync(repoPath, { recursive: true });
  const w = (f: string, c: string) => { fs.mkdirSync(path.dirname(path.join(repoPath, f)), { recursive: true }); fs.writeFileSync(path.join(repoPath, f), c); };
  w('README.md', '# O6 live check\n\nA throwaway repository for Assembly Line\'s first live orchestrator run. Safe to delete.\n');
  w('package.json', JSON.stringify({ name: 'o6-live-check', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  w('src/greet.ts', 'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n');
  w('test/greet.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.ts';\n\ntest('greet', () => assert.equal(greet('Ada'), 'Hello, Ada'));\n");
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repoPath, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'o6@assembly-line.local'); g('config', 'user.name', 'O6 live check');
  g('add', '.'); g('commit', '-qm', 'Initial commit');
  console.log(`Repo: ${repoPath}`);

  const project = await api('/projects', { method: 'POST', body: { name: 'O6 live check', description: 'Throwaway project for the first live orchestrator run.' } });
  const repo = await api(`/projects/${project.id}/repos`, { method: 'POST', body: { localPath: repoPath, wait: true } });
  const repoId = repo.id ?? repo.repo?.id ?? die(`Unexpected repo response: ${JSON.stringify(repo)}`);
  await api(`/projects/${project.id}/cto/settings`, { method: 'PATCH', body: { repoId } });
  await api(`/projects/${project.id}/orchestrator/settings`, { method: 'PATCH', body: {
    reviewers: [{ kind: 'gpt', model: reviewerModel }], checkCommands: ['node --test'], workerMaxTurns: 20,
  } });
  const add = (b: Record<string, unknown>) => api(`/projects/${project.id}/roadmap/items`, { method: 'POST', body: b });
  const phase = await add({ level: 'phase', title: 'Live check' });
  const feature = await add({ level: 'feature', parentId: phase.id, title: 'Greetings' });
  const sub = await add({ level: 'subfeature', parentId: feature.id, title: 'Formal greeting' });
  const item = await add({ level: 'step', parentId: sub.id, title: 'Add greetFormally(name) returning "Good day, <name>."',
    summary: 'A tiny change for the live check: one function in src/greet.ts and its test.',
    acceptance: ['greetFormally("Ada") returns "Good day, Ada."', 'A test in test/greet.test.ts covers it', '`node --test` passes'] });
  // A throwaway project has no spec document to approve, so Ready goes through the owner's explicit, audited override.
  await api(`/roadmap/items/${item.id}/ready-override`, { method: 'POST', body: { reason: 'O6 live check: throwaway project without a spec' } });
  const state: State = { projectId: project.id, repoPath, repoId, itemId: item.id, createdAt: new Date().toISOString() };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(`Project: ${project.id} ("O6 live check"), reviewer gpt ${reviewerModel}, check \`node --test\`, Ready step ${item.id}.`);
  console.log(`\nNext (live, uses your Claude plan): node scripts/o6-live.ts cto-hello --yes`);
}

async function status() {
  const s = readState();
  const [cto, agents, tickets, merges] = await Promise.all([
    api(`/projects/${s.projectId}/cto`), api(`/projects/${s.projectId}/agents`), api(`/projects/${s.projectId}/tickets`), api(`/projects/${s.projectId}/merges`)]);
  console.log(`Project ${s.projectId} · Work mode ${agents.workMode ? 'ON' : 'off'} · repo ${s.repoPath}`);
  console.log(`CTO: session ${cto.session.sessionId ?? '—'} · ${cto.session.busy ? 'thinking' : cto.session.running ? 'idle' : 'not running'} · ${cto.pendingEvents} queued${cto.blocked ? ` · blocked: ${cto.blocked.reason} (${cto.blocked.detail})` : ''}`);
  for (const m of cto.messages.slice(-4)) console.log(`  [${m.role}] ${String(m.text).replace(/\s+/g, ' ').slice(0, 200)}`);
  console.log('Agents:');
  for (const n of agents.nodes.filter((x: any) => x.parentId === null)) {
    console.log(`  ${n.kind.padEnd(8)} ${n.name.padEnd(28)} ${n.state.padEnd(14)} ${n.modelObserved ?? n.modelRequested ?? ''} · ${n.tokens.total} tokens${n.error ? ` · ${n.error}` : ''}`);
  }
  console.log('Tickets:');
  for (const t of tickets.tickets) console.log(`  ${t.id} ${t.title} · ${t.state.phase}${t.state.paused ? ` (paused: ${t.state.paused.reason})` : ''} · attempt ${t.state.attempt} output ${t.state.output}`);
  const mm = merges.merges ?? merges;
  if (Array.isArray(mm) && mm.length) { console.log('Merges:'); for (const m of mm) console.log(`  ${m.ticketId} ${m.status} ${m.commitSha?.slice(0, 12) ?? ''}${m.mergeCommit ? ` → ${m.mergeCommit.slice(0, 12)}` : ''}`); }
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  process.stdout.write(`Waiting for ${what}`);
  for (;;) {
    const v = await fn();
    if (v) { process.stdout.write(' ✓\n'); return v; }
    if (Date.now() > end) { process.stdout.write(' — timed out (it may still finish; check `status`)\n'); process.exit(2); }
    process.stdout.write('.');
    await sleep(3000);
  }
}

async function ctoHello() {
  const s = readState();
  confirm(['turn Work mode ON for "O6 live check" (only this project)',
    'send the CTO one message; the CTO starts as a Claude Code session on your Claude plan (one turn, read-only)',
    'the CTO is asked not to start any work in this step']);
  await api(`/projects/${s.projectId}/work-mode`, { method: 'POST', body: { on: true } });
  const before = (await api(`/projects/${s.projectId}/cto`)).messages.length;
  await api(`/projects/${s.projectId}/cto/messages`, { method: 'POST', body: { text:
    'This is the first live check of Assembly Line\'s orchestrator. Reply with two sentences: what is Next up on the roadmap, and which reviewers and check command are configured? Do not cut tickets or start workers yet.' } });
  const reply = await waitFor('the CTO\'s reply', async () => {
    const v = await api(`/projects/${s.projectId}/cto`);
    return !v.session.busy && v.pendingEvents === 0 && v.messages.slice(before).find((m: any) => m.role === 'cto');
  }, 5 * 60_000);
  console.log(`\nCTO: ${reply.text}\n`);
  await status();
  console.log('\nRecord the results in docs/LIVE-VERIFICATION.md (O6: session start, reply text, usage). Next: node scripts/o6-live.ts ticket --yes');
}

async function ticket() {
  const s = readState();
  confirm(['ask the CTO to cut one ticket for the Ready step and start ONE Claude worker (claude-sonnet-5-5, low effort, max 20 turns) in a sandboxed worktree',
    'when the worker ends its turn the app commits its output, runs `node --test` in the OS sandbox and starts the GPT reviewer (Codex, your ChatGPT plan)',
    'the merge waits for you (merge policy: you approve every merge)']);
  await api(`/projects/${s.projectId}/work-mode`, { method: 'POST', body: { on: true } });
  await api(`/projects/${s.projectId}/cto/messages`, { method: 'POST', body: { text:
    `Cut a ticket for roadmap item ${s.itemId} and start exactly one worker on it: harness claude_code, model claude-sonnet-5-5, effort low, max_turns 20. Keep the instructions short. Do not start anything else.` } });
  const t = await waitFor('a ticket', async () => (await api(`/projects/${s.projectId}/tickets`)).tickets[0], 5 * 60_000);
  console.log(`Ticket ${t.id}: ${t.title}`);
  const done = await waitFor('the ticket to reach a decision point (awaiting merge, paused, escalated)', async () => {
    const x = (await api(`/tickets/${t.id}`)).ticket;
    return (['awaiting_merge', 'escalated', 'merged', 'cancelled'].includes(x.state.phase) || x.state.paused) && x;
  }, 30 * 60_000);
  console.log(`Ticket phase: ${done.state.phase}${done.state.paused ? ` (paused: ${done.state.paused.reason})` : ''}`);
  await status();
  console.log('\nInspect the worker and reviewer transcripts in the Work screen, then: node scripts/o6-live.ts merge --yes');
}

async function merge() {
  const s = readState();
  const tickets = (await api(`/projects/${s.projectId}/tickets`)).tickets;
  const t = tickets.find((x: any) => x.state.phase === 'awaiting_merge') ?? die('No ticket is waiting for a merge.');
  const card = (await api(`/projects/${s.projectId}/review`)).merges?.find((m: any) => m.ticketId === t.id) ?? die('No merge card waits for you.');
  confirm([`approve the merge of "${t.title}" at commit ${card.commitSha.slice(0, 12)} (reasons shown to you: ${card.reasons.join('; ') || 'none'})`,
    'the app re-checks it and merges into the base branch of ITS OWN clone of the throwaway repo (nothing is pushed)']);
  const r = await api(`/tickets/${t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: card.commitSha, note: 'O6 live check' } });
  console.log(`Merge: ${r.merge.status}`);
  await waitFor('the merge to finish', async () => { const x = (await api(`/tickets/${t.id}`)).ticket; return ['merged', 'working'].includes(x.state.phase) && x; }, 10 * 60_000);
  await status();
  console.log(`\nThe pull command shown in the Work screen brings the merge into ${s.repoPath}. Optional: node scripts/o6-live.ts revert --yes`);
}

async function revert() {
  const s = readState();
  const t = (await api(`/projects/${s.projectId}/tickets`)).tickets.find((x: any) => x.state.phase === 'merged') ?? die('No merged ticket to revert.');
  confirm([`revert the merge of "${t.title}" with a revert commit in the app's clone; the roadmap item goes back to Ready`]);
  const r = await api(`/tickets/${t.id}/revert`, { method: 'POST', body: {} });
  console.log(`Revert: ${r.merge.status} ${r.merge.revertCommit ?? ''}`);
  await status();
}

async function off() {
  const s = readState();
  confirm(['turn Work mode OFF for "O6 live check" (stops its CTO, workers and reviewers; recorded as stopped)']);
  const r = await api(`/projects/${s.projectId}/work-mode`, { method: 'POST', body: { on: false } });
  console.log(`Work mode off; ${r.stopped} agent(s) stopped.`);
}

const STEPS: Record<string, () => Promise<void>> = { setup, status, 'cto-hello': ctoHello, ticket, merge, revert, off };
if (!step || !STEPS[step]) {
  console.log(`Usage: node scripts/o6-live.ts <${Object.keys(STEPS).join(' | ')}> [--yes]\nSee the header of this file and docs/LIVE-VERIFICATION.md.`);
  process.exit(step ? 1 : 0);
}
await STEPS[step]();
