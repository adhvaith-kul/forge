// S3: the designer reviews UI changes in Build — the explicit review rule "the ticket's roadmap item has a UI" adds a
// required designer review (Claude Code, its own prompt, the approved design + bound mockups, area-tagged findings).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { REVIEW_RULES, ruleReviewers } from '../server/orchestrator/reviewRules.ts';
import { DEFAULT_SETTINGS } from '../server/orchestrator/settings.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const APPROVE = { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null };
const DESIGN_CHANGES = { verdict: 'request_changes', flag_for_owner: false, flag_reason: null,
  findings: [{ file: 'app.txt', line: 1, severity: 'major', summary: 'The add button has no visible focus ring', area: 'accessibility' }] };

const dataDir = tmp('al-design-review-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30 },
});
after(async () => { await app.close(); });

async function until<T>(fn: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)); }
}
const readLog = (f: string): any[] => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

async function setup(name: string, hasUi: boolean, script: Record<string, unknown[]>) {
  const scriptFile = path.join(tmp('al-script-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  const logFile = path.join(path.dirname(scriptFile), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const project = app.store.createProject({ name });
  app.store.setWorkMode(project.id, true);
  const src = tmp('al-src-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(project.id, { localPath: src });
  await done;
  await app.cto.updateSettings(project.id, { repoId: repo.id });
  // The S4 specialists (QA before workers, security by path rule) are tested in specialists.test.ts.
  app.orchSettings.update(project.id, { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }], specialists: { qa: { enabled: false }, security: { enabled: false } } }, { openrouterReady: false });
  const owner = { kind: 'owner' as const };
  const phase = app.roadmap.add(project.id, owner, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(project.id, owner, { parentId: phase.id, level: 'feature', title: `${name} screen`, acceptance: ['Matches the design'], hasUi });
  // An approved design with one bound mockup, linked to the item.
  const { artifact } = app.artifacts.create({ projectId: project.id, title: 'Week plan design', content: '# Design\n\n## Week plan\nA grid of 7 days.', kind: 'design', authorKind: 'owner' });
  app.mockups.create({ documentId: artifact.id, screen: 'week-plan', title: 'Week plan', html: '<!doctype html><button>Add meal</button>', authorKind: 'owner' });
  const approved = app.artifacts.approveVersion(app.artifacts.head(artifact.id).id);
  if (hasUi) app.roadmap.addLink(item.id, owner, { type: 'design', ref: artifact.id, version: approved.number });
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup');
  const ticket = app.tickets.create(project.id, item.id);
  const spawn = async () => (await app.cto['execute'](project.id, { id: 'x', name: 'worker_spawn',
    arguments: { ticket_id: ticket.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it' } })).output;
  return { project, item, ticket, spawn, t: () => app.tickets.get(ticket.id)!, work: () => app.controller.view(ticket.id), log: () => readLog(logFile) };
}

test('review rules: the designer joins only when the item explicitly has a UI', () => {
  assert.deepEqual(REVIEW_RULES.map(r => [r.id, r.role]), [['designer-ui', 'designer'], ['security-paths', 'security']]);
  const s = { ...DEFAULT_SETTINGS, designer: { model: 'claude-opus-5-5', effort: 'high' } };
  // (Security is off here: these assertions are about the designer rule.)
  const sd = { ...s, specialists: { ...s.specialists, security: { ...s.specialists.security, enabled: false } } };
  assert.deepEqual(ruleReviewers({ hasUi: true } as any, sd).map(x => x.reviewer), [{ kind: 'claude', model: 'claude-opus-5-5', effort: 'high', role: 'designer' }]);
  assert.deepEqual(ruleReviewers({ hasUi: false } as any, sd), []);
  assert.deepEqual(ruleReviewers(undefined, sd), []);
});

test('a UI ticket: every output needs the designer too; its area-tagged findings go back to the worker; the merge waits on its approval', async () => {
  const s = await setup('Planner', true, {
    worker: [{ write: { 'app.txt': 'v1\n' } }, { write: { 'app.txt': 'v2\n' } }],
    codex: [{ message: APPROVE }, { message: APPROVE }],
    designer: [{ verdict: DESIGN_CHANGES }, { verdict: APPROVE }],
  });
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'awaiting merge');
  await app.controller.idle();

  const reviews = s.work().reviews.map(r => [r.output, r.reviewer, r.role, r.status]);
  assert.deepEqual(reviews.sort(), [[1, 'claude', 'designer', 'changes'], [1, 'gpt', null, 'approved'], [2, 'claude', 'designer', 'approved'], [2, 'gpt', null, 'approved']]);
  const log = s.log();
  // The designer: its own process name, the area-tagged verdict tool, read-only, and the approved design in its prompt.
  const designer = log.find(l => l.argv && l.role === 'designer');
  const da: string[] = designer.argv;
  assert.match(da[da.indexOf('--name') + 1], /^Designer · /);
  assert.equal(da[da.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(da[da.indexOf('--model') + 1], 'claude-opus-5-5');
  const prompt = log.find(l => l.role === 'designer' && l.turn === 1).text;
  assert.match(prompt, /## The approved design for this item/);
  assert.match(prompt, /"Week plan design" v1 \(approved\)/);
  assert.match(prompt, /Mockup "week-plan" — "Week plan" v1/);
  // Its findings reach the worker's next output, labelled and tagged with the area.
  const turn2 = log.find(l => l.role === 'worker' && l.turn === 2).text;
  assert.match(turn2, /Designer \(claude-opus-5-5\): \[major · accessibility\] app\.txt:1 — The add button has no visible focus ring/);
  // Merge readiness counts the designer as a required reviewer (it approved output 2).
  const reasons = s.work().merges[0].reasons;
  assert.ok(reasons.includes('Merge policy: the owner approves every merge.'));
  assert.ok(!reasons.some(r => /designer/i.test(r)), `the designer approved, so it is not a missing reviewer: ${reasons.join(' | ')}`);
  // Before its approval it would have been missing: merge readiness lists the designer among the required reviewers.
  const { mergeReasons } = await import('../server/orchestrator/mergePolicy.ts');
  const missing = mergeReasons({ policy: 'cto_merges_eligible', selectedReviewers: ['gpt', 'designer'], reviews: [{ reviewer: 'gpt', verdict: 'approve' }],
    ci: 'passed', cleanApply: true, changedPaths: [], protectedGlobs: [], itemNeedsOwner: false }).map(r => r.text);
  assert.deepEqual(missing, ['The Designer reviewer has not reviewed this change.']);
  const node = app.agents.roots(s.project.id).find(n => n.name.startsWith('Designer'));
  assert.equal(node?.kind, 'reviewer');
  await app.supervisor.stopAll();
});

test('a non-UI ticket: only the reviewers the owner selected', async () => {
  const s = await setup('Library', false, { worker: [{ write: { 'lib.txt': 'v1\n' } }], codex: [{ message: APPROVE }] });
  await s.spawn();
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'awaiting merge');
  await app.controller.idle();
  assert.deepEqual(s.work().reviews.map(r => [r.reviewer, r.role]), [['gpt', null]]);
  await app.supervisor.stopAll();
});
