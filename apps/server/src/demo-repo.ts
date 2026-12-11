import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKTREES_DIRNAME } from '#git';

/**
 * A real, runnable PulseMetrics git repository for `npm run dev:demo`.
 *
 * `main` holds the first drafts (linkable session hash, unordered funnel counts) plus the synced
 * `.assembly-line/` Blueprint. The feature branch {@link DEMO_BRANCH} carries two real commits (one per
 * run of the seeded task) that harden all three files; its head SHA is what the seeded `pr_open` task
 * records, so approving the merge in the UI performs a genuine local `git merge` into `main`. The branch
 * is checked out in a task worktree, as it would be after a real run.
 */
export const DEMO_BRANCH = 'al/funnel-query-engine';
export const DEMO_REPO_DIRNAME = 'pulsemetrics';
const DEMO_REPOS_DIRNAME = 'demo-repos';
const DEMO_WORKTREE = 'funnel-query-engine';

// ---------------------------------------------------------------------------
// File contents
// ---------------------------------------------------------------------------

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: 'pulsemetrics',
    version: '0.3.0',
    private: true,
    description: 'Privacy-first product analytics for solo founders: no cookies, no third-party scripts.',
    type: 'module',
    engines: { node: '>=22.13' },
    scripts: { test: 'node --test', preview: 'node scripts/serve.js --port 3000' },
    license: 'MIT',
  },
  null,
  2,
)}\n`;

const README = `# PulseMetrics

Privacy-first product analytics for solo founders. No cookies, no fingerprinting libraries,
no third-party scripts: just a tiny collector, SQLite, and a dashboard.

## Layout

| Path | What lives there |
| --- | --- |
| \`src/ingest/session-hash.js\` | Turns request traits into an anonymous session bucket |
| \`src/db/funnel-query.js\` | Step-by-step funnel conversion over the \`events\` table |
| \`test/\` | \`node:test\` suites (run with \`npm test\`) |
| \`.assembly-line/\` | Blueprint docs synced by Assembly Line (memory, map, specs, designs) |

## Develop

\`\`\`sh
npm test
\`\`\`

Requires Node.js 22.13+ (uses the built-in \`node:sqlite\` and \`node:test\` modules; no dependencies).
`;

const GITIGNORE = `node_modules/
*.sqlite
*.sqlite-wal
*.sqlite-shm
`;

const SESSION_HASH_V1 = `import { createHash } from 'node:crypto';

/**
 * Anonymous session bucket for a visitor: a one-way hash of request traits, so no cookie
 * or raw IP is ever stored.
 *
 * Draft: the hash never rotates, so the same visitor stays linkable forever.
 */
export function sessionHash({ siteId, ip, userAgent }) {
  if (!siteId || !ip || !userAgent) {
    throw new TypeError('sessionHash needs siteId, ip and userAgent');
  }
  return createHash('sha256').update(\`\${siteId}|\${ip}|\${userAgent}\`).digest('hex').slice(0, 16);
}
`;

const SESSION_HASH_V2 = `import { createHmac } from 'node:crypto';

const DAY_MS = 86_400_000;
const MIN_SECRET_LENGTH = 16;

/** UTC day number. The salt, and therefore every session hash, rotates at midnight UTC. */
export function utcDay(timestampMs) {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new RangeError('timestampMs must be a non-negative finite number');
  }
  return Math.floor(timestampMs / DAY_MS);
}

/**
 * Anonymous session bucket for a visitor: HMAC-SHA256 of request traits keyed by a per-day salt.
 * The same visitor hashes identically within one UTC day and unlinkably across days, so funnels
 * stay accurate without cookies, persistent IDs or stored IPs.
 */
export function sessionHash({ siteId, ip, userAgent, timestampMs, secret }) {
  if (!siteId || !ip || !userAgent) {
    throw new TypeError('sessionHash needs siteId, ip and userAgent');
  }
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new TypeError(\`secret must be a string of at least \${MIN_SECRET_LENGTH} characters\`);
  }
  const daySalt = \`\${secret}:\${utcDay(timestampMs)}\`;
  return createHmac('sha256', daySalt).update(\`\${siteId}|\${ip}|\${userAgent}\`).digest('hex').slice(0, 16);
}
`;

const FUNNEL_QUERY_V1 = `/**
 * Funnel counts over the \`events\` table (session TEXT, name TEXT, ts INTEGER).
 *
 * Draft: counts each step independently, so a deep link straight to a later step
 * still counts as a conversion and steps are unbounded.
 */
export function createEventsTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS events (session TEXT NOT NULL, name TEXT NOT NULL, ts INTEGER NOT NULL)');
}

export function queryFunnel(db, steps, sinceMs) {
  const count = db.prepare('SELECT COUNT(DISTINCT session) AS n FROM events WHERE name = ? AND ts >= ?');
  return steps.map((step) => ({ step, sessions: Number(count.get(step, sinceMs).n) }));
}
`;

const FUNNEL_QUERY_V2 = `export const MIN_STEPS = 2;
export const MAX_STEPS = 5;

/** Schema for raw collector events. One row per event; \`session\` is a daily-salted hash. */
export function createEventsTable(db) {
  db.exec(\`
    CREATE TABLE IF NOT EXISTS events (
      session TEXT NOT NULL,
      name    TEXT NOT NULL,
      ts      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_name_ts ON events (name, ts);
  \`);
}

function assertSteps(steps) {
  if (!Array.isArray(steps) || steps.length < MIN_STEPS || steps.length > MAX_STEPS) {
    throw new RangeError(\`A funnel needs \${MIN_STEPS} to \${MAX_STEPS} steps\`);
  }
  if (new Set(steps).size !== steps.length) {
    throw new RangeError('Funnel steps must be distinct');
  }
}

/**
 * Strictly ordered funnel: a session reaches step N only if it hit step N-1 earlier.
 * One indexed scan over the window, then a single pass per session.
 *
 * Returns one row per step with the session count, conversion from step 1, and drop-off
 * from the previous step (both as percentages rounded to 0.1).
 */
export function queryFunnel(db, steps, sinceMs) {
  assertSteps(steps);
  const placeholders = steps.map(() => '?').join(', ');
  const rows = db
    .prepare(\`SELECT session, name FROM events WHERE ts >= ? AND name IN (\${placeholders}) ORDER BY session, ts\`)
    .all(sinceMs, ...steps);

  const stepIndex = new Map(steps.map((step, i) => [step, i]));
  const reached = new Array(steps.length).fill(0);
  let session = null;
  let next = 0;
  const flush = () => {
    for (let i = 0; i < next; i++) reached[i] += 1;
  };
  for (const row of rows) {
    if (row.session !== session) {
      flush();
      session = row.session;
      next = 0;
    }
    if (next < steps.length && stepIndex.get(row.name) === next) next += 1;
  }
  flush();

  const pct = (part, whole) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);
  return steps.map((step, i) => ({
    step,
    sessions: reached[i],
    conversionPct: pct(reached[i], reached[0]),
    dropoffPct: i === 0 || reached[i - 1] === 0 ? 0 : Math.round((100 - pct(reached[i], reached[i - 1])) * 10) / 10,
  }));
}
`;

const FUNNEL_TEST_V1 = `import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEventsTable, queryFunnel } from '../src/db/funnel-query.js';
import { sessionHash } from '../src/ingest/session-hash.js';

test('sessionHash is deterministic and never contains the raw IP', () => {
  const input = { siteId: 'pm', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' };
  assert.equal(sessionHash(input), sessionHash(input));
  assert.ok(!sessionHash(input).includes('203.0.113.7'));
});

test('queryFunnel counts sessions per step', () => {
  const db = new DatabaseSync(':memory:');
  createEventsTable(db);
  const insert = db.prepare('INSERT INTO events (session, name, ts) VALUES (?, ?, ?)');
  insert.run('a', 'visit', 1);
  insert.run('a', 'signup', 2);
  insert.run('b', 'visit', 3);
  assert.deepEqual(queryFunnel(db, ['visit', 'signup'], 0), [
    { step: 'visit', sessions: 2 },
    { step: 'signup', sessions: 1 },
  ]);
});
`;

const FUNNEL_TEST_V2 = `import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEventsTable, queryFunnel } from '../src/db/funnel-query.js';
import { sessionHash, utcDay } from '../src/ingest/session-hash.js';

const SECRET = 'test-secret-0123456789';
const DAY = 86_400_000;
const visitor = { siteId: 'pm', ip: '203.0.113.7', userAgent: 'Mozilla/5.0', secret: SECRET };

function dbWith(events) {
  const db = new DatabaseSync(':memory:');
  createEventsTable(db);
  const insert = db.prepare('INSERT INTO events (session, name, ts) VALUES (?, ?, ?)');
  for (const [session, name, ts] of events) insert.run(session, name, ts);
  return db;
}

test('sessionHash is stable within a UTC day and unlinkable across days', () => {
  const morning = sessionHash({ ...visitor, timestampMs: 10 * DAY + 1_000 });
  const evening = sessionHash({ ...visitor, timestampMs: 11 * DAY - 1_000 });
  const nextDay = sessionHash({ ...visitor, timestampMs: 11 * DAY + 1_000 });
  assert.equal(morning, evening);
  assert.notEqual(morning, nextDay);
  assert.equal(utcDay(11 * DAY - 1), 10);
});

test('sessionHash never contains the raw IP and rejects a weak secret', () => {
  assert.ok(!sessionHash({ ...visitor, timestampMs: 0 }).includes('203.0.113.7'));
  assert.throws(() => sessionHash({ ...visitor, secret: 'short', timestampMs: 0 }), TypeError);
  assert.throws(() => sessionHash({ ...visitor, timestampMs: Number.NaN }), RangeError);
});

test('queryFunnel rejects fewer than 2 or more than 5 steps, and duplicates', () => {
  const db = dbWith([]);
  assert.throws(() => queryFunnel(db, ['visit'], 0), RangeError);
  assert.throws(() => queryFunnel(db, ['a', 'b', 'c', 'd', 'e', 'f'], 0), RangeError);
  assert.throws(() => queryFunnel(db, ['visit', 'visit'], 0), RangeError);
});

test('queryFunnel only counts steps reached in order', () => {
  const db = dbWith([
    ['a', 'visit', 1], ['a', 'signup', 2], ['a', 'paid', 3],
    ['b', 'visit', 1], ['b', 'signup', 2],
    ['c', 'visit', 1],
    ['d', 'paid', 1], ['d', 'visit', 2], // deep link: paid before visit is not a conversion
  ]);
  assert.deepEqual(queryFunnel(db, ['visit', 'signup', 'paid'], 0), [
    { step: 'visit', sessions: 4, conversionPct: 100, dropoffPct: 0 },
    { step: 'signup', sessions: 2, conversionPct: 50, dropoffPct: 50 },
    { step: 'paid', sessions: 1, conversionPct: 25, dropoffPct: 50 },
  ]);
});

test('queryFunnel ignores events before the window and handles an empty funnel', () => {
  const db = dbWith([['a', 'visit', 5], ['a', 'signup', 50]]);
  assert.deepEqual(queryFunnel(db, ['visit', 'signup'], 10), [
    { step: 'visit', sessions: 0, conversionPct: 0, dropoffPct: 0 },
    { step: 'signup', sessions: 0, conversionPct: 0, dropoffPct: 0 },
  ]);
});

test('queryFunnel over 20k events stays well under the latency budget', () => {
  const db = dbWith([]);
  const insert = db.prepare('INSERT INTO events (session, name, ts) VALUES (?, ?, ?)');
  const steps = ['visit', 'signup', 'activate', 'paid'];
  db.exec('BEGIN');
  for (let s = 0; s < 5_000; s++) {
    const depth = 1 + (s % steps.length);
    for (let i = 0; i < depth; i++) insert.run(\`s\${s}\`, steps[i], s * 10 + i);
  }
  db.exec('COMMIT');
  const started = performance.now();
  const result = queryFunnel(db, steps, 0);
  const elapsedMs = performance.now() - started;
  assert.deepEqual(result.map((r) => r.sessions), [5_000, 3_750, 2_500, 1_250]);
  assert.ok(elapsedMs < 250, \`funnel query took \${elapsedMs.toFixed(1)}ms\`);
});
`;

/** Number of `test(...)` cases in the branch's suite, used for the seeded verification summary. */
export const DEMO_BRANCH_TEST_COUNT = (FUNNEL_TEST_V2.match(/^test\(/gm) ?? []).length;

const SERVE_JS = `import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

/** Every file this preview serves. Anything else is a 404. */
const PAGES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
};

const flag = process.argv.indexOf('--port');
const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.PORT);

createServer(async (req, res) => {
  const page = PAGES[new URL(req.url ?? '/', 'http://localhost').pathname];
  console.log(\`\${req.method} \${req.url} \${page ? 200 : 404}\`);
  if (!page) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  const [file, type] = page;
  res.writeHead(200, { 'content-type': type }).end(await readFile(new URL(\`../\${file}\`, import.meta.url)));
}).listen(port, '127.0.0.1', () => console.log(\`PulseMetrics preview on http://127.0.0.1:\${port}\`));
`;

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>PulseMetrics</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main>
      <h1>Checkout funnel</h1>
      <p>Last 7 days</p>
      <ol>
        <li><span>Landing visit</span><b>4,210</b><meter max="100" value="100"></meter></li>
        <li><span>Started signup</span><b>1,180</b><meter max="100" value="28"></meter></li>
        <li><span>Activated project</span><b>542</b><meter max="100" value="12.9"></meter></li>
        <li><span>Paid upgrade</span><b>118</b><meter max="100" value="2.8"></meter></li>
      </ol>
    </main>
  </body>
</html>
`;

const STYLE_CSS = `body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #1b1918; background: #faf9f7; }
main { max-width: 560px; margin: 48px auto; padding: 0 24px; }
h1 { margin: 0; font-size: 20px; }
p { margin: 4px 0 24px; color: #6b6762; }
ol { margin: 0; padding: 0; list-style: none; display: grid; gap: 16px; }
li { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; }
meter { grid-column: 1 / -1; width: 100%; }
`;

/** The preview settings of the demo project: runs offline, from any worktree of the repo. */
export const DEMO_PREVIEW = { command: 'node scripts/serve.js --port {port}', path: '/' };

/** Source files, by repo-relative path, on `main` and on the feature branch. */
export const MAIN_FILES: Record<string, string> = {
  'package.json': PACKAGE_JSON,
  'README.md': README,
  '.gitignore': GITIGNORE,
  'src/ingest/session-hash.js': SESSION_HASH_V1,
  'src/db/funnel-query.js': FUNNEL_QUERY_V1,
  'test/funnel.test.js': FUNNEL_TEST_V1,
  'scripts/serve.js': SERVE_JS,
  'public/index.html': INDEX_HTML,
  'public/style.css': STYLE_CSS,
};

/** What the branch's first commit changed. */
const FIRST_RUN_FILES: Record<string, string> = { 'src/db/funnel-query.js': FUNNEL_QUERY_V2 };

export const BRANCH_FILES: Record<string, string> = {
  'src/ingest/session-hash.js': SESSION_HASH_V2,
  'src/db/funnel-query.js': FUNNEL_QUERY_V2,
  'test/funnel.test.js': FUNNEL_TEST_V2,
};

/** One side of the branch's diff: `new` is the branch head, `old` is `main`. */
export type DemoSide = 'new' | 'old';

function demoLines(file: string, side: DemoSide): string[] {
  const text = (side === 'new' ? BRANCH_FILES : MAIN_FILES)[file];
  if (text === undefined) throw new Error(`demo-repo: ${file} is not on the ${side} side`);
  return text.split('\n');
}

function lineOf(lines: string[], file: string, needle: string, from = 0): number {
  const at = lines.findIndex((l, i) => i >= from && l.includes(needle));
  if (at < 0) throw new Error(`demo-repo: "${needle}" not found in ${file}`);
  return at;
}

/** Inclusive line span of the first line containing `needle` through the end of that top-level block. */
export function lineSpan(file: string, needle: string, side: DemoSide = 'new'): { startLine: number; endLine: number } {
  const lines = demoLines(file, side);
  const start = lineOf(lines, file, needle);
  let end = start;
  while (end + 1 < lines.length && lines[end] !== '}' && lines[end] !== '});') end += 1;
  return { startLine: start + 1, endLine: end + 1 };
}

/** Inclusive line span from the first line containing `from` to the next line (at or after it) containing `to`. */
export function lineRange(file: string, from: string, to: string, side: DemoSide = 'new'): { startLine: number; endLine: number } {
  const lines = demoLines(file, side);
  const start = lineOf(lines, file, from);
  return { startLine: start + 1, endLine: lineOf(lines, file, to, start) + 1 };
}

export function lineCount(file: string): number {
  return demoLines(file, 'new').join('\n').trimEnd().split('\n').length;
}

// ---------------------------------------------------------------------------
// Git plumbing (deterministic, isolated from the user's global git config)
// ---------------------------------------------------------------------------

export interface GitIdentity {
  name: string;
  email: string;
}

const FOUNDER: GitIdentity = { name: 'PulseMetrics Founder', email: 'founder@pulsemetrics.example' };
const WORKER: GitIdentity = { name: 'Assembly Line Worker', email: 'worker@assembly-line.local' };
const MAIN_DATE = '2026-11-20T09:00:00Z';

function git(cwd: string, args: string[], who: GitIdentity = WORKER, date = MAIN_DATE): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? os.homedir(),
      // No global/system config: no signing prompts, hooks, or templates from the host machine.
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  }).trim();
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

/**
 * Where the demo repos live: `<db dir>/demo-repos/<name>`, or a fresh directory under `os.tmpdir()` for in-memory
 * databases (tests), which the caller removes via `dispose`. Returns the PulseMetrics repo; the others are its siblings
 * (see {@link siblingRepoPath}).
 */
export function resolveDemoRepoPath(dbPath: string): { repoPath: string; ephemeralRoot: string | null } {
  if (dbPath === ':memory:') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'al-demo-'));
    return { repoPath: path.join(root, DEMO_REPO_DIRNAME), ephemeralRoot: root };
  }
  return { repoPath: path.join(path.dirname(path.resolve(dbPath)), DEMO_REPOS_DIRNAME, DEMO_REPO_DIRNAME), ephemeralRoot: null };
}

/** Another demo repo beside `repoPath`, in the same (possibly temporary) folder. */
export function siblingRepoPath(repoPath: string, dirname: string): string {
  return path.join(path.dirname(repoPath), dirname);
}

/** How a demo repo is built: `main`, then one feature branch of worker commits. */
export interface RepoRecipe {
  /** The repo's folder name: an existing folder is only ever deleted and rebuilt under this name. */
  dirname: string;
  founder: GitIdentity;
  mainFiles: Record<string, string>;
  mainMessage: string;
  branch: string;
  /** The branch's commits, oldest first, each by the worker. */
  commits: Array<{ files: Record<string, string>; message: string; date: string }>;
  /** Paths on `main` that a repo built by an earlier version may lack; one that lacks any is rebuilt. */
  requiredOnMain: string[];
}

/**
 * True when `repoPath` already holds a usable repo for `recipe`: on a clean `main`, with the feature branch present,
 * holding exactly the recipe's commits and not yet merged. Anything else is rebuilt from scratch.
 */
function isReusable(repoPath: string, recipe: RepoRecipe): boolean {
  if (!fs.existsSync(path.join(repoPath, '.git'))) return false;
  if (tryGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') return false;
  if (tryGit(repoPath, ['rev-parse', '--verify', `${recipe.branch}^{commit}`]) === null) return false;
  if (tryGit(repoPath, ['status', '--porcelain']) !== '') return false;
  if (recipe.requiredOnMain.some((rel) => tryGit(repoPath, ['cat-file', '-e', `main:${rel}`]) === null)) return false;
  if (tryGit(repoPath, ['rev-list', '--count', `main..${recipe.branch}`]) !== String(recipe.commits.length)) return false;
  // `merge-base --is-ancestor` exits 0 when the branch is already in main.
  return tryGit(repoPath, ['merge-base', '--is-ancestor', recipe.branch, 'main']) === null;
}

/**
 * Create (or reuse) a demo repo from `recipe`. `writeBlueprint` is called with the repo path after `main`'s files are
 * written and before its commit, so the synced `.assembly-line/` docs land on `main`. Returns the branch's base and its
 * commits, oldest first.
 */
export function ensureRepo(repoPath: string, recipe: RepoRecipe, writeBlueprint: (repoPath: string) => void): { baseSha: string; shas: string[] } {
  if (!isReusable(repoPath, recipe)) {
    // Only ever delete our own dedicated folder.
    if (fs.existsSync(repoPath)) {
      const parent = path.basename(path.dirname(repoPath));
      if (path.basename(repoPath) !== recipe.dirname || !(parent === DEMO_REPOS_DIRNAME || parent.startsWith('al-demo-'))) {
        throw new Error(`Refusing to rebuild unexpected demo repo path ${repoPath}`);
      }
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    writeFiles(repoPath, recipe.mainFiles);
    writeBlueprint(repoPath);
    git(repoPath, ['add', '-A']);
    git(repoPath, ['commit', '-q', '-m', recipe.mainMessage], recipe.founder);
    git(repoPath, ['switch', '-q', '-c', recipe.branch]);
    for (const commit of recipe.commits) {
      writeFiles(repoPath, commit.files);
      git(repoPath, ['add', '-A']);
      git(repoPath, ['commit', '-q', '-m', commit.message], WORKER, commit.date);
    }
    git(repoPath, ['switch', '-q', 'main']);
  }
  const shas = recipe.commits.map((_, i) => git(repoPath, ['rev-parse', `${recipe.branch}~${recipe.commits.length - 1 - i}`]));
  return { baseSha: git(repoPath, ['merge-base', 'main', recipe.branch]), shas };
}

/** Synced Blueprint files every PulseMetrics repo must have on `main` (older builds lack the later ones). */
const PULSE_BLUEPRINT_FILES = [
  '.assembly-line/memory.md',
  '.assembly-line/map.md',
  '.assembly-line/spec/funnel-conversion.md',
  '.assembly-line/design/funnel-ui.md',
  '.assembly-line/tech/funnel-architecture.md',
];

const PULSE_RECIPE: RepoRecipe = {
  dirname: DEMO_REPO_DIRNAME,
  founder: FOUNDER,
  mainFiles: MAIN_FILES,
  mainMessage: 'PulseMetrics: collector drafts, funnel counts, Assembly Line Blueprint',
  branch: DEMO_BRANCH,
  commits: [
    {
      files: FIRST_RUN_FILES,
      message: 'Ordered 2-5 step funnel query\n\n- funnel-query: strict step order, 2..5 distinct steps asserted, conversion and drop-off',
      date: '2026-11-21T14:05:00Z',
    },
    {
      files: BRANCH_FILES,
      message:
        'Daily-salted session hash and ground-truth tests\n\n' +
        '- session-hash: HMAC keyed by a per-UTC-day salt; unlinkable across days\n' +
        '- tests: rotation, bounds, deep-link ordering, empty window, 20k-event latency',
      date: '2026-11-21T14:30:00Z',
    },
  ],
  requiredOnMain: ['scripts/serve.js', ...PULSE_BLUEPRINT_FILES],
};

export interface DemoRepo {
  repoPath: string;
  branch: string;
  /** Where the branch left `main`. */
  baseSha: string;
  /** The branch's first commit (run 1). */
  firstSha: string;
  /** The branch's head (run 2). */
  headSha: string;
  worktreePath: string;
}

/**
 * Create (or reuse) the PulseMetrics repo. `writeBlueprint` is called with the repo path after the source files are
 * written and before the initial commit, so the synced `.assembly-line/` docs land on `main`.
 */
export function ensureDemoRepo(repoPath: string, writeBlueprint: (repoPath: string) => void): DemoRepo {
  const { baseSha, shas } = ensureRepo(repoPath, PULSE_RECIPE, writeBlueprint);
  // Where the worker left its branch: "Open in editor" and the app preview work from it, Merge removes it.
  const worktreePath = path.join(repoPath, WORKTREES_DIRNAME, DEMO_WORKTREE);
  if (!fs.existsSync(worktreePath)) {
    const exclude = path.join(repoPath, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const line = `/${WORKTREES_DIRNAME}/`;
    if (!fs.existsSync(exclude) || !fs.readFileSync(exclude, 'utf8').split('\n').includes(line)) fs.appendFileSync(exclude, `\n${line}\n`);
    git(repoPath, ['worktree', 'prune']);
    git(repoPath, ['worktree', 'add', '-q', worktreePath, DEMO_BRANCH]);
  }
  return { repoPath, branch: DEMO_BRANCH, baseSha, firstSha: shas[0]!, headSha: shas[1]!, worktreePath };
}

