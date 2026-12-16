import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createApp } from '../../apps/server/src/app.ts';
import { DefaultRuntimeRegistry } from '../../packages/runtime/src/registry.ts';

const model = 'gpt-6.2-sol';
const output = resolve(process.argv[2] ?? 'output/codex-eval/run');
const scratch = mkdtempSync(join(tmpdir(), 'forge-codex-pilot-'));
mkdirSync(output, { recursive: true });
const provider = 'codex-acp';
const tasks = [
  {
    id: 'blank-title', title: 'Reject blank task titles',
    criteria: ['Reject empty and whitespace-only strings.', 'Preserve valid titles exactly as entered.'],
    files: {
      'src/task.mjs': "export function createTask(title) {\n  if (title === '') throw new Error('blank title');\n  return { title };\n}\n",
      'smoke.mjs': "import assert from 'node:assert/strict';\nimport { createTask } from './src/task.mjs';\nassert.deepEqual(createTask('Buy milk'), {title: 'Buy milk'});\n",
    },
    score: "import { createTask } from './src/task.mjs';\nassert.throws(() => createTask(''));\nassert.throws(() => createTask('   '));\nassert.throws(() => createTask('\\t\\n'));\nassert.equal(createTask(' Buy milk ').title, ' Buy milk ');",
  },
  {
    id: 'catalog-filter', title: 'Filter the catalog by category',
    criteria: ['Add an optional category argument to listItems. Match category case-insensitively.', 'Support the category query parameter in the catalog request handler.', 'Omitting the filter returns every item. An unknown category returns an empty array.'],
    files: {
      'src/catalog.mjs': "const items = [{id:1,category:'Books'}, {id:2,category:'Games'}, {id:3,category:'books'}];\nexport function listItems() { return items.slice(); }\n",
      'src/handler.mjs': "import { listItems } from './catalog.mjs';\nexport function handleCatalog(url) { return {status:200, items:listItems()}; }\n",
      'smoke.mjs': "import assert from 'node:assert/strict';\nimport { handleCatalog } from './src/handler.mjs';\nassert.equal(handleCatalog('http://localhost/catalog').items.length, 3);\n",
    },
    score: "import { listItems } from './src/catalog.mjs';\nimport { handleCatalog } from './src/handler.mjs';\nconst ids = (xs) => xs.map(x => x.id);\nassert.deepEqual(ids(listItems('BoOkS')), [1,3]);\nassert.deepEqual(ids(handleCatalog('http://localhost/catalog?category=GAMES').items), [2]);\nassert.deepEqual(handleCatalog('http://localhost/catalog?category=missing').items, []);\nassert.equal(listItems().length, 3);",
  },
  {
    id: 'retry-policy', title: 'Bring webhook retries in line with the approved policy',
    criteria: ['Use the policy in POLICY.md as the source of truth.', 'Keep the existing buildRetrySchedule function signature.', 'Preserve exponential backoff up to the limit.'],
    files: {
      'POLICY.md': '# Approved retry policy\n\nThe retry list contains successive delay durations in minutes. Start at 10 minutes and double each delay. Do not schedule more than 8 retries. The sum of scheduled delays must be at most 1440 minutes from the first failure. Omit a retry when its full delay would exceed that deadline.\n',
      'src/retry.mjs': 'export function buildRetrySchedule() {\n  return Array.from({length:8}, (_, index) => 10 * 2 ** index);\n}\n',
      'smoke.mjs': "import assert from 'node:assert/strict';\nimport { buildRetrySchedule } from './src/retry.mjs';\nassert.equal(buildRetrySchedule()[0], 10);\n",
    },
    score: "import { buildRetrySchedule } from './src/retry.mjs';\nconst schedule = buildRetrySchedule();\nassert.deepEqual(schedule, [10,20,40,80,160,320,640]);\nassert.ok(schedule.reduce((a,b)=>a+b,0)<=1440);\nassert.ok(schedule.length<=8);",
  },
];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}
function prepare(task) {
  const base = join(scratch, task.id);
  mkdirSync(base);
  git(base, 'init', '-b', 'main');
  git(base, 'config', 'user.name', 'Forge benchmark fixture');
  git(base, 'config', 'user.email', 'forge-benchmark@example.invalid');
  for (const [file, content] of Object.entries(task.files)) {
    const target = join(base, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(base, 'add', '.');
  git(base, 'commit', '-m', 'Benchmark fixture');
  const sha = git(base, 'rev-parse', 'HEAD');
  const repos = {};
  for (const arm of ['standalone', 'forge']) {
    const repo = join(scratch, task.id + '-' + arm);
    git(scratch, 'clone', '--quiet', base, repo);
    git(repo, 'remote', 'remove', 'origin');
    git(repo, 'config', 'user.name', 'Forge benchmark');
    git(repo, 'config', 'user.email', 'forge-benchmark@example.invalid');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), sha);
    repos[arm] = repo;
  }
  return { sha, repos };
}
function score(task, cwd, sha, dir) {
  const files = git(cwd, 'diff', '--name-only', sha);
  const acceptableDiff = files.split('\n').some(file => file.startsWith('src/')) &&
    files.split('\n').every(file => file.startsWith('src/') || /\.test\.mjs$/.test(file));
  const check = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import assert from 'node:assert/strict';\n" + task.score], { cwd, encoding: 'utf8', timeout: 10000 });
  writeFileSync(join(dir, 'patch.diff'), execFileSync('git', ['diff', sha], { cwd }));
  writeFileSync(join(dir, 'acceptance.log'), (check.stdout ?? '') + (check.stderr ?? ''));
  return { passed: check.status === 0 && acceptableDiff, changedFiles: files ? files.split('\n') : [] };
}
function baseline(task, repo, dir) {
  const prompt = [task.title, ...task.criteria, 'Implement the change in src/. Run node smoke.mjs. Leave smoke.mjs and policy files unchanged. Do not commit.'].join('\n');
  const p = spawnSync('codex', ['exec', '--ephemeral', '--json', '--ignore-user-config',
    '-m', model, '-c', 'model_reasoning_effort="medium"', '--sandbox', 'workspace-write', prompt],
  { cwd: repo, encoding: 'utf8', timeout: 150000, maxBuffer: 12 * 1024 * 1024 });
  writeFileSync(join(dir, 'codex.jsonl'), p.stdout ?? '');
  writeFileSync(join(dir, 'codex.stderr.log'), p.stderr ?? '');
  const events = (p.stdout ?? '').split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const usage = events.filter(e => e.type === 'turn.completed').map(e => e.usage);
  return { exit: p.status, error: p.error?.message ?? events.findLast(e => e.type === 'turn.failed')?.error?.message, usage };
}
async function forge(task, repo, dir) {
  const calls = [];
  const registry = new DefaultRuntimeRegistry();
  const runtime = {
    detectProviders: registry.detectProviders.bind(registry),
    familyOf: registry.familyOf.bind(registry),
    tierOf: registry.tierOf.bind(registry),
    async runTurn(req) {
      assert.equal(req.provider, provider, 'Only Codex can run in this pilot');
      const call = { permission: req.permissionPolicy, requestedModel: req.model };
      calls.push(call);
      try {
        const response = await registry.runTurn({ ...req, timeoutMs: 120000 });
        Object.assign(call, { model: response.model, modelNote: response.modelNote, usage: response.usage, durationMs: response.durationMs });
        return response;
      } catch (error) {
        call.error = String(error);
        throw error;
      } finally {
        writeJson(join(dir, 'forge-turns.json'), calls);
      }
    },
  };
  const instance = createApp({ dbPath: ':memory:', demo: false, runtime, prWatchIntervalMs: 0 });
  const http = instance.listen(0, '127.0.0.1');
  try {
    const role = { provider, model };
    const roles = Object.fromEntries(['pm','architect','designer','orchestrator','worker','reviewer'].map(r => [r, role]));
    const project = instance.store.createProject({ name: task.id, repoPath: repo, settings: { roles, checkCommands: ['node smoke.mjs'], playwrightEnabled: false } });
    const job = instance.store.createTask({ projectId: project.id, title: task.title, description: 'Implement the change in src/. Leave smoke.mjs and policy files unchanged.', acceptanceCriteria: task.criteria, verificationOracle: 'Run node smoke.mjs.', track: 'feature' });
    const done = await instance.build.runTask(job.id);
    const events = instance.store.taskEvents.page(job.id).events;
    writeJson(join(dir, 'forge-events.json'), events.map(e => ({ kind: e.kind, text: e.text })));
    const summary = instance.store.getObservabilitySummary(project.id);
    return { cwd: done.worktreePath ?? repo, status: done.status, blockedReason: done.blockedReason, calls, summary };
  } finally {
    await instance.dispose();
    await http.close();
  }
}

const rows = [];
for (const [index, task] of tasks.entries()) {
  if (process.env.FORGE_EVAL_TASK && process.env.FORGE_EVAL_TASK !== task.id) continue;
  const { sha, repos } = prepare(task);
  const order = index % 2 ? ['forge', 'standalone'] : ['standalone', 'forge'];
  for (const arm of order) {
    const dir = join(output, task.id, arm);
    mkdirSync(dir, { recursive: true });
    console.log('START', task.id, arm);
    const start = performance.now();
    try {
      const result = arm === 'forge' ? await forge(task, repos[arm], dir) : baseline(task, repos[arm], dir);
      const wallSeconds = (performance.now() - start) / 1000;
      const { cwd, ...metadata } = result;
      const outcome = score(task, cwd ?? repos[arm], sha, dir);
      rows.push({task: task.id, arm, wallSeconds, ...outcome, ...metadata});
    } catch (error) {
      rows.push({task: task.id, arm, passed: false, wallSeconds: (performance.now() - start) / 1000, error: String(error)});
    }
    writeJson(join(output, 'results.json'), rows);
    console.log('RESULT', JSON.stringify(rows.at(-1)));
  }
}
