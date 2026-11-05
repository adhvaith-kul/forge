// The Run panel's and the budget settings' pure rules (web/src/runModel.ts, web/src/budgetModel.ts): what the header
// shows, the bounded log, the configuration form's explicit fields, and the limit fields' "No limit" / amount.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendLines, argvOf, argvText, formOf, formProblems, headerRun, runsPreview, toInput } from '../web/src/runModel.ts';
import { draftOf, limitPatch, pauseText, readLimit, readPercent, spendOfLimit, spendText } from '../web/src/budgetModel.ts';
import type { ProductRunStatus, RunLogLine } from '../web/src/types.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');

const st = (target: ProductRunStatus['target'], state: ProductRunStatus['state']): ProductRunStatus => ({
  target, kind: target === 'main' ? 'main' : 'ticket', ticketId: target === 'main' ? null : target.slice(7), state, runId: 'r', commitSha: null, url: null,
  pid: null, exitCode: null, signal: null, stopRequested: false, setupRan: false, error: null, checkoutPath: null, hasCheckout: false, logPath: null, startedAt: null, runningAt: null, endedAt: null,
});

test('the header shows Main, unless Main is idle while a ticket runs', () => {
  assert.equal(headerRun([])?.target, undefined);
  assert.equal(headerRun([st('main', 'running'), st('ticket:t1', 'running')])?.target, 'main');
  assert.equal(headerRun([st('main', 'failed'), st('ticket:t1', 'running')])?.target, 'main');
  assert.equal(headerRun([st('main', 'stopped'), st('ticket:t1', 'starting')])?.target, 'ticket:t1');
  assert.equal(headerRun([st('ticket:t1', 'stopped')]), null);
});

test('the log appends by seq (never twice) and keeps the newest lines', () => {
  const l = (seq: number): RunLogLine => ({ seq, stream: 'stdout', text: `line ${seq}`, at: '' });
  let have = appendLines([], [l(1), l(2)]);
  have = appendLines(have, [l(2), l(3)]);
  assert.deepEqual(have.map(x => x.seq), [1, 2, 3]);
  assert.deepEqual(appendLines(have, [l(4), l(5)], 3).map(x => x.seq), [3, 4, 5]);
});

test('the configuration form: one argument per line (nothing split or unquoted), env rows, explicit timeouts', () => {
  assert.deepEqual(argvOf('npm\nrun dev\n\n  --port=3000  \n'), ['npm', 'run dev', '--port=3000']);
  const f = formOf({ command: ['node', 'server.js'], cwd: 'web', env: { PORT: '3000' }, url: 'http://localhost:3000', setup: ['npm', 'ci'],
    healthUrl: null, healthTimeoutSec: 60, setupTimeoutSec: 600 });
  assert.equal(f.command, 'node\nserver.js');
  assert.deepEqual(toInput(f), { command: ['node', 'server.js'], cwd: 'web', env: { PORT: '3000' }, url: 'http://localhost:3000', setup: ['npm', 'ci'],
    healthUrl: null, healthTimeoutSec: 60, setupTimeoutSec: 600 });
  const empty = formOf(null);
  assert.equal(toInput({ ...empty, command: 'x' }).setup, null);
  assert.ok(formProblems(empty).command);
  assert.ok(formProblems({ ...empty, command: 'x', env: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] }).env);
  assert.ok(formProblems({ ...empty, command: 'x', healthTimeoutSec: '1.5' }).healthTimeoutSec);
  assert.deepEqual(formProblems({ ...empty, command: 'x' }), {});
  assert.equal(argvText(['echo', 'hello world']), 'echo "hello world"');
});

test('the setup form previews what runs, live: the lines as one command (nothing parsed) and the folder (A19)', () => {
  assert.deepEqual(runsPreview('npm\nrun\ndev', 'web'), { command: 'npm run dev', folder: 'web' });
  assert.deepEqual(runsPreview('  node \n\nserver/main.ts\n', '  '), { command: 'node server/main.ts', folder: null }, 'empty folder = the repository root');
  assert.deepEqual(runsPreview('echo\nhello world', ''), { command: 'echo "hello world"', folder: null }, 'one line is one argument, quoted only for display');
  assert.equal(runsPreview(' \n ', 'web'), null, 'no program yet: no preview');
  assert.match(read('components/Run.tsx'), /<RunsPreview command=\{f\.command\} cwd=\{f\.cwd\} \/>/);
  assert.match(read('components/Run.tsx'), /<RunsPreview command=\{f\.setup\} cwd=\{f\.cwd\} label="Runs first" \/>/);
});

test('one Run control everywhere: Build does not fold it to icons; Copy pull command is in Build\'s ⋯ (A11)', () => {
  assert.doesNotMatch(read('styles/run.css'), /\.build-head \.run-ctl-label \{ display: none/);
  const build = read('components/Build.tsx');
  assert.match(build, /menu=\{\(\) => <>\s*<PullMenuItem \/>/);
  assert.match(build, /<MenuItem onSelect=\{copy\} description=\{`\$\{base\.branch\} is \$\{base\.aheadOfSynced\} commit/);
  assert.doesNotMatch(build, /PullStatus/);
});

test('budget limits: "No limit" is null; tokens whole, dollars to the cent; only changed fields are sent', () => {
  assert.deepEqual(readLimit('output_tokens', { on: false, text: '5' }), { value: null });
  assert.deepEqual(readLimit('output_tokens', { on: true, text: '200000' }), { value: 200000 });
  assert.ok('error' in readLimit('output_tokens', { on: true, text: '1.5' }));
  assert.deepEqual(readLimit('cost_usd', { on: true, text: '2.50' }), { value: 2.5 });
  assert.ok('error' in readLimit('cost_usd', { on: true, text: '2.505' }));
  assert.deepEqual(draftOf(null), { on: false, text: '' });
  assert.deepEqual(limitPatch({ outputTokens: 100, costUsd: null }, { outputTokens: draftOf(100), costUsd: { on: true, text: '3' } }), { patch: { costUsd: 3 } });
  assert.deepEqual(limitPatch({ outputTokens: 100, costUsd: null }, { outputTokens: { on: false, text: '' }, costUsd: draftOf(null) }), { patch: { outputTokens: null } });
  // Thousands separators: shown in the field, accepted as typed in one explicit form (groups of three), plain in the API.
  assert.deepEqual(draftOf(2000000), { on: true, text: '2,000,000' });
  assert.deepEqual(draftOf(1250.5, 'cost_usd'), { on: true, text: '1,250.50' });
  assert.deepEqual(draftOf(5, 'cost_usd'), { on: true, text: '5' });
  assert.deepEqual(readLimit('output_tokens', { on: true, text: '2,000,000' }), { value: 2000000 });
  assert.deepEqual(readLimit('cost_usd', { on: true, text: '1,250.50' }), { value: 1250.5 });
  for (const bad of ['2,00,000', '2000,000', ',200', '2,000,']) assert.ok('error' in readLimit('output_tokens', { on: true, text: bad }), bad);
  assert.deepEqual(limitPatch({ outputTokens: 2000000, costUsd: null }, { outputTokens: draftOf(2000000), costUsd: draftOf(null) }), { patch: {} });
  assert.equal(spendOfLimit('output_tokens', 572234, 2000000), '572,234 of 2,000,000 output tokens');
  assert.equal(spendOfLimit('output_tokens', 12, null), '12 output tokens · no limit');
  assert.equal(spendOfLimit('cost_usd', 0.4, 1000), '$0.40 of $1,000');
  assert.equal(readPercent('90'), 90);
  assert.equal(readPercent('0'), null);
  assert.equal(readPercent('101'), null);
});

test('budget texts name the budget, the amounts and what was not reported', () => {
  assert.equal(pauseText({ scope: 'project', period: 'daily', unit: 'output_tokens', limit: 1000, spent: 1200 }),
    "Work is paused: the project's daily output-token budget is reached (1,200 output tokens of 1,000 output tokens).");
  const s = spendText({ from: '', to: null, outputTokens: 1500, outputNotReported: 2, costUsd: 0, costReports: 0, rows: 5 });
  assert.equal(s.tokens, '1,500 output tokens (2 not reported)');
  assert.equal(s.dollars, '$0.00 (none reported)');
});

test('wiring: the Run control is in every project page header; budget labels exist for every new server reason', () => {
  assert.match(read('ui/PageHeader.tsx'), /\{primary\}\s*\{end\}\s*\{menu &&/);
  assert.match(read('App.tsx'), /const headerEnd = projectCrumb && projectId \? <RunControl \/> : null;/);
  assert.match(read('components/build/shared.tsx'), /budget_exhausted: 'paused: budget reached'/);
  assert.match(read('teamModel.ts'), /plan_threshold: '[^']+', budget_exhausted: '[^']+'/);
  assert.match(read('components/Inbox.tsx'), /budget: 'Budget'/);
  // The store hands run and budget events to the pages that keep them.
  assert.match(read('store.ts'), /'product_run\.updated', 'product_run\.log', 'run_config\.updated', 'budget\.updated'\]/);
  // The Inbox's own decision answers use the shared decision card; a blocking question's Relax prefills the criteria.
  assert.match(read('components/Inbox.tsx'), /<DecisionCard asker=/);
  assert.match(read('components/BlockAnswer.tsx'), /useState<string\[\]>\(\(\) => \(block\.acceptance\.length \? block\.acceptance : \[''\]\)\)/);
  assert.match(read('components/build/Cto.tsx'), /\{\.\.\.\(block \? blockAnswer\.form : /);
});

test('the Run panel\'s ⋯ offers Remove this checkout (B3): confirmed, disabled while the target runs or has no checkout', () => {
  const src = read('components/Run.tsx');
  assert.match(src, /<Menu label="Run actions"/);
  assert.match(src, /const why = active \? 'Stop the run first' : !status\?\.hasCheckout \? 'There is no checkout yet' : undefined;/);
  assert.match(src, /<MenuItem danger=\{!why\} disabled=\{!!why\} description=\{why\}[^\n]*>Remove this checkout…<\/MenuItem>/);
  assert.match(src, /confirmAction\(\{ title: 'Remove this checkout\?', confirmLabel: 'Remove'/);
  assert.match(src, /api\.runRemoveCheckout\(pid, target\)/);
});
