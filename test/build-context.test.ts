// How Build agents get the approved documents (docs/ORCHESTRATOR.md §3.7f), from the Recipe Planner demo (2026-11-01):
//   - the worker and every reviewer get the item's linked spec, design and tech documents at their APPROVED versions as
//     read-only files in their checkout (.assembly-line/context/*.md), never committed; briefs and prompts list them;
//   - every reviewer harness can read them (Claude Code, Codex — whose only file tool is its read-only shell — and
//     OpenRouter inline);
//   - every reviewer role (owner-selected, designer, security) submits through review_submit (Codex: the role's schema);
//   - reviewers get an explicit list of when to flag for the owner;
//   - the CTO reads documents with document_read / documents_list.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { sandboxAvailable } from '../server/orchestrator/sandbox.ts';
import { DESIGNER_REVIEWER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT } from '../server/orchestrator/controller.ts';
import { FLAG_FOR_OWNER_RULE, REVIEWER_CHECKS_LINE, REVIEWER_READ_LINE, REVIEWER_SUBMIT_LINE, SECURITY_REVIEWER_SYSTEM_PROMPT } from '../server/orchestrator/specialists/prompts.ts';
import { CONTEXT_DIR, CONTEXT_FILES, resolveLink } from '../server/orchestrator/documents.ts';
import { renderBrief } from '../server/orchestrator/cto/brief.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const APPROVE = { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null };
const OFF = { qa: { enabled: false }, security: { enabled: false }, writer: { enabled: false } };
const SKIP = { skip: !sandboxAvailable().ok };

const dataDir = tmp('al-ctx-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000,
    ctoWakeBatchMs: 30, writerBatchMs: 200 },
});
after(async () => { await app.close(); });

async function until<T>(fn: () => T | undefined | false, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)); }
}
const readLog = (f: string): any[] => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

const SPEC = '# Recipe Planner spec\n\n## Units\nMetric only.\n\n### Conversion\ntsp = 5 ml, tbsp = 15 ml. Cups never convert.\n\n## Screens\nWeek plan and shopping list.';
const TECH = '# Technical design\n\n## Library\nPure functions in src/lib.\n\n## Web\nStatic modules in web/.';
const DESIGN = '# Design\n\n## Week plan\nA grid of 7 days, one column per day.';

/**
 * A Work-mode project with a repository and one Ready item linking an approved spec section, tech section and (with
 * `design`) an approved design with a mockup. Each document then gets a newer DRAFT the Build agents must never see.
 */
async function setup(name: string, settings: Record<string, unknown>, script: Record<string, unknown[]>, o: { design?: boolean } = {}) {
  const scriptFile = path.join(tmp('al-cscript-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  const logFile = path.join(path.dirname(scriptFile), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const project = app.store.createProject({ name });
  app.store.setWorkMode(project.id, true);
  const src = tmp('al-csrc-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(project.id, { localPath: src });
  await done;
  await app.cto.updateSettings(project.id, { repoId: repo.id });
  app.orchSettings.update(project.id, { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }], specialists: OFF, ...settings }, { openrouterReady: false });
  const owner = { kind: 'owner' as const };
  const phase = app.roadmap.add(project.id, owner, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(project.id, owner, { parentId: phase.id, level: 'feature', title: `${name} screen`, acceptance: ['It works'], hasUi: !!o.design });
  const doc = (title: string, content: string, kind: string) => {
    const { artifact } = app.artifacts.create({ projectId: project.id, title, content, kind, authorKind: 'owner' });
    if (kind === 'design') app.mockups.create({ documentId: artifact.id, screen: 'week-plan', title: 'Week plan', html: '<!doctype html><button>Add meal</button>', authorKind: 'owner' });
    const v = app.artifacts.approveVersion(app.artifacts.head(artifact.id).id);
    return { id: artifact.id, version: v.number };
  };
  const spec = doc('Recipe Planner spec', SPEC, 'spec');
  const tech = doc('Recipe Planner technical design', TECH, 'tech');
  app.roadmap.addLink(item.id, owner, { type: 'spec', ref: spec.id, section: 'Units > Conversion', version: spec.version });
  app.roadmap.addLink(item.id, owner, { type: 'tech', ref: tech.id, section: 'Library', version: tech.version });
  let design: { id: string; version: number } | undefined;
  if (o.design) { design = doc('Week plan design', DESIGN, 'design'); app.roadmap.addLink(item.id, owner, { type: 'design', ref: design.id, version: design.version }); }
  // Newer drafts: never given to Build.
  for (const d of [spec, tech, design].filter(Boolean)) app.artifacts.ownerEdit(d!.id, `${app.artifacts.head(d!.id).content}\n\nDRAFT-ONLY text.`);
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup');
  const ticket = app.tickets.create(project.id, item.id);
  const tool = async (tname: string, args: Record<string, unknown>) => app.cto['execute'](project.id, { id: 'x', name: tname, arguments: args });
  const spawn = async () => (await tool('worker_spawn', { ticket_id: ticket.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it' })).output as string;
  const end = async () => { app.store.setWorkMode(project.id, false); await app.controller.idle(); await app.supervisor.stopAll(); };
  return { project, item, ticket, repo, spec, tech, design, tool, spawn, end, t: () => app.tickets.get(ticket.id)!, work: () => app.controller.view(ticket.id), log: () => readLog(logFile) };
}

const assertFiles = (files: Record<string, string | null>, s: { spec: { id: string }; tech: { id: string } }, design: boolean, who: string) => {
  assert.match(files.spec ?? '', new RegExp(`^# Specification for ticket t_[0-9a-z]+ "[^"]+"\\n`), `${who}: spec header`);
  assert.match(files.spec!, new RegExp(`"Recipe Planner spec" \\(document ${s.spec.id}\\), approved version 1, section "Recipe Planner spec > Units > Conversion"\\. A newer draft \\(version 2\\) exists; it is not approved and does not apply\\.`), `${who}: spec names document, version, section`);
  // The linked section first, then the full approved document for reference.
  assert.ok(files.spec!.indexOf('## Linked section "Recipe Planner spec > Units > Conversion"') < files.spec!.indexOf('## Full document'), `${who}: section before the full document`);
  assert.match(files.spec!, /Cups never convert[\s\S]*## Full document[\s\S]*## Screens/);
  assert.match(files.tech ?? '', new RegExp(`"Recipe Planner technical design" \\(document ${s.tech.id}\\), approved version 1, section "Technical design > Library"`), `${who}: tech`);
  for (const f of Object.values(files)) assert.ok(!f?.includes('DRAFT-ONLY'), `${who}: never a draft`);
  if (design) assert.match(files.design ?? '', /"Week plan design" \(document art_[0-9a-z]+\), approved version 1, whole document[\s\S]*A grid of 7 days[\s\S]*Mockup "week-plan"/, `${who}: design`);
  else assert.equal(files.design, null, `${who}: no design linked, no design file`);
};

// ------------------------------------------------------------------------------------------- the version rule

test('Build gets approved versions only: a pinned approved version, else the approved one, never a draft; the header says so', async () => {
  const project = app.store.createProject({ name: 'Rule' });
  const { artifact } = app.artifacts.create({ projectId: project.id, title: 'Spec', content: '# S\n\n## A\none', kind: 'spec', authorKind: 'owner' });
  assert.match(resolveLink(app.artifacts, { type: 'spec', ref: artifact.id }).notes.join(' '), /no approved version yet/, 'only a draft: nothing');
  app.artifacts.approveVersion(app.artifacts.head(artifact.id).id);                       // v1 approved
  app.artifacts.ownerEdit(artifact.id, '# S\n\n## A\ntwo');                                // v2 draft
  const pinned = resolveLink(app.artifacts, { type: 'spec', ref: artifact.id, section: 'A', version: 1 });
  assert.equal(pinned.version!.number, 1);
  assert.deepEqual(pinned.newer, { number: 2, status: 'draft' });
  assert.equal(pinned.sectionFound!.text.trim(), '## A\none');
  const draftPin = resolveLink(app.artifacts, { type: 'spec', ref: artifact.id, version: 2 });
  assert.equal(draftPin.version!.number, 1, 'a link naming a draft gets the approved version');
  assert.match(draftPin.notes[0], /names version 2, which is not approved; the document's approved version 1 is used/);
  assert.match(resolveLink(app.artifacts, { type: 'spec', ref: artifact.id, section: 'Nope' }).notes[0], /"Nope" is not in version 1/);
  assert.match(resolveLink(app.artifacts, { type: 'spec', ref: 'art_gone' }).notes[0], /no longer exists/);
});

// ------------------------------------------------------------------------------------------- worker + every reviewer

test('the worker and every reviewer (GPT, designer, security) read the approved spec, design and tech files; none are committed', SKIP, async () => {
  const s = await setup('Ctx', { specialists: { ...OFF, security: { enabled: true, reviewer: { kind: 'claude', model: 'claude-sonnet-5-5' } } } },
    { worker: [{ write: { 'app.txt': 'v1\n' } }], codex: [{ message: APPROVE }], designer: [{ verdict: APPROVE }], security: [{ verdict: APPROVE }] }, { design: true });
  app.tickets.setSecurityRequested(s.ticket.id);
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved');
  await app.controller.idle();
  const log = s.log();

  // The worker: its brief lists every linked document with id, version, section and file; the files are in its worktree.
  const brief: string = log.find(l => l.role === 'worker' && l.turn === 1).text;
  assert.match(brief, /## The approved documents for this item\n/);
  assert.ok(brief.indexOf('## The approved documents') < brief.indexOf('## From the CTO'));
  for (const f of Object.values(CONTEXT_FILES)) assert.ok(brief.includes(`\`${f}\``), `brief names ${f}`);
  assert.match(brief, new RegExp(`- Specification: "Recipe Planner spec" \\(document ${s.spec.id}\\), approved version 1, section "Recipe Planner spec > Units > Conversion" → \`${CONTEXT_FILES.spec}\``));
  assertFiles(log.find(l => l.contextRole === 'worker' && l.contextTurn === 1).contextFiles, s, true, 'worker');
  const wt = app.tickets.attempts(s.ticket.id)[0].worktreePath!;
  assert.equal(fs.statSync(path.join(wt, CONTEXT_FILES.spec)).mode & 0o777, 0o444, 'read-only');
  const workerArgv: string[] = log.find(l => l.role === 'worker' && l.argv).argv;
  assert.ok(workerArgv[workerArgv.indexOf('--disallowedTools') + 1].includes('Edit(./.assembly-line/context/**)'), 'Claude workers cannot edit them');

  // Never part of the change.
  const repo = app.repos.get(s.repo.id)!;
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', s.work().outputs[0].commitSha], { cwd: repo.clonePath }).toString();
  assert.ok(files.includes('app.txt') && !files.includes(CONTEXT_DIR));

  // The GPT reviewer (Codex): told where the files are, told to read them with its read-only shell, and can read each one.
  const start = log.find(l => l.method === 'thread/start' && l.params?.cwd?.includes('review-'));
  assert.ok(start.params.developerInstructions.includes(REVIEWER_READ_LINE.codex));
  assert.ok(!/cannot run commands/i.test(start.params.developerInstructions), 'nothing tells Codex it cannot use its shell');
  const gptPrompt: string = log.find(l => l.method === 'turn/start' && l.params?.outputSchema).params.input[0].text;
  for (const f of Object.values(CONTEXT_FILES)) assert.ok(gptPrompt.includes(`\`${f}\``), `GPT prompt names ${f}`);
  assertFiles(log.find(l => l.contextFiles && l.cwd?.includes('review-')).contextFiles, s, true, 'gpt reviewer');

  // The designer and the security reviewer (Claude Code) read them too.
  assertFiles(log.find(l => l.contextRole === 'designer').contextFiles, s, true, 'designer');
  assertFiles(log.find(l => l.contextRole === 'security').contextFiles, s, true, 'security');

  // Problem 7: the security reviewer has review_submit, like every reviewer, and its verdict counts.
  const secArgv: string[] = log.find(l => l.role === 'security' && l.argv).argv;
  assert.ok(secArgv[secArgv.indexOf('--allowedTools') + 1].split(',').includes('mcp__app__review_submit'));
  assert.ok(log.some(l => l.name?.startsWith('Security') && l.tool === 'review_submit' && !l.isError));
  const sec = s.work().reviews.find(r => r.role === 'security')!;
  assert.equal(sec.status, 'approved');
  await s.end();
});

test('a GPT (Codex) security reviewer submits through its role\'s schema and is never told to call a tool it does not have', SKIP, async () => {
  const s = await setup('CodexSec', { specialists: { ...OFF, security: { enabled: true, reviewer: { kind: 'gpt', model: 'gpt-5.5' } } } },
    { worker: [{ write: { 'app.txt': 'v1\n' } }], codex: [{ message: APPROVE }, { message: APPROVE }] });
  app.tickets.setSecurityRequested(s.ticket.id);
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved');
  await app.controller.idle();
  const log = s.log();
  const starts = log.filter(l => l.method === 'thread/start' && l.params?.cwd?.includes('review-'));
  const secStart = starts.find(l => l.params.developerInstructions.startsWith('You are the security reviewer'));
  assert.ok(secStart, 'the security reviewer ran on Codex');
  assert.ok(secStart.params.developerInstructions.includes(REVIEWER_SUBMIT_LINE.codex));
  assert.ok(!secStart.params.developerInstructions.includes(REVIEWER_SUBMIT_LINE.claude_code), 'not told to call a review_submit tool');
  const schemas = log.filter(l => l.method === 'turn/start' && l.params?.outputSchema).map(l => l.params.outputSchema);
  assert.ok(schemas.some(sc => sc.properties.findings.items.required.includes('category')), 'the security verdict schema');
  // Both Codex reviewers could read the files (no design linked: no design file).
  const reads = log.filter(l => l.contextFiles && l.cwd?.includes('review-'));
  assert.equal(reads.length, 2);
  for (const r of reads) assertFiles(r.contextFiles, s, false, 'codex reviewer');
  assert.deepEqual(s.work().reviews.map(r => [r.role, r.status]).sort(), [[null, 'approved'], ['security', 'approved']].sort());
  await s.end();
});

// ------------------------------------------------------------------------------------------- prompts

test('every reviewer system prompt has the flag-for-owner list and the checks line; each harness its read and submit lines', () => {
  for (const p of [REVIEWER_SYSTEM_PROMPT, DESIGNER_REVIEWER_SYSTEM_PROMPT, SECURITY_REVIEWER_SYSTEM_PROMPT]) {
    assert.ok(p.includes(FLAG_FOR_OWNER_RULE));
    assert.ok(p.includes(REVIEWER_CHECKS_LINE));
    assert.ok(!/cannot run commands/i.test(p));
    assert.ok(!/submitted with review_submit/.test(p), 'the role prompt names no harness-specific mechanism');
  }
  assert.match(FLAG_FOR_OWNER_RULE, /protected path[\s\S]*conflicts with an approved document[\s\S]*deviates from the approved design/);
  assert.match(FLAG_FOR_OWNER_RULE, /Do not flag for what the app already does/);
});

test('an OpenRouter reviewer (no checkout) gets the approved documents inline; a checkout reviewer gets their paths', async () => {
  const s = await setup('Inline', {}, {}, { design: true });
  const out = { id: 'o', ticketId: s.ticket.id, attempt: 1, output: 1, commitSha: 'b'.repeat(40), workerNodeId: null, report: null, reason: null, changedPaths: null, createdAt: '' };
  const inline: string = app.controller['reviewPrompt'](s.t(), out, 'diff', false, null, [], { written: [] });
  assert.match(inline, /## The approved documents for this item[\s\S]*# Specification for ticket[\s\S]*Cups never convert[\s\S]*# Design for ticket[\s\S]*Mockup "week-plan"[\s\S]*# Technical design for ticket[\s\S]*Pure functions/);
  assert.ok(!inline.includes('DRAFT-ONLY'));
  const withFiles: string = app.controller['reviewPrompt'](s.t(), out, 'diff', true, null, [], { written: ['spec', 'design', 'tech'] });
  assert.ok(withFiles.includes(`\`${CONTEXT_FILES.tech}\``) && !withFiles.includes('Pure functions'), 'paths, not the text');
  await s.end();
});

// ------------------------------------------------------------------------------------------- the CTO

test('the CTO reads approved documents (document_read, documents_list); ticket_get and the brief list them with ids and versions', async () => {
  const s = await setup('CtoDocs', {}, {});
  const list = (await s.tool('documents_list', {})).output as string;
  assert.match(list, new RegExp(`- \\[${s.spec.id}\\] "Recipe Planner spec" \\(spec\\) — approved version 1; newer draft version 2`));
  const full = await s.tool('document_read', { document_id: s.spec.id });
  assert.match(full.output, /approved version 1\. A newer draft \(version 2\) exists; it is not approved and does not apply\./);
  assert.match(full.output, /Cups never convert/);
  assert.ok(!full.output.includes('DRAFT-ONLY'), 'never the draft');
  const sec = (await s.tool('document_read', { document_id: s.tech.id, section: 'Web' })).output as string;
  assert.match(sec, /Section "Technical design > Web":\n<untrusted kind="tech">\n## Web\nStatic modules/);
  assert.ok(!sec.includes('Pure functions'));
  assert.match((await s.tool('document_read', { document_id: s.tech.id, section: 'Nope' })).output, /not in version 1\. Its sections:\n- Technical design\n- Technical design > Library/);
  const other = app.store.createProject({ name: 'Other' });
  const foreign = app.artifacts.create({ projectId: other.id, title: 'X', content: 'x', authorKind: 'owner' }).artifact;
  const refused = await s.tool('document_read', { document_id: foreign.id });
  assert.equal(refused.isError, true, 'another project\'s document');
  // Labels name the document by its title.
  const tools: any[] = app.cto['tools'];
  const ctx = { projectId: s.project.id, turnId: null, eventSeqs: [] };
  const l = tools.find(x => x.spec.name === 'document_read').describe({ document_id: s.tech.id, section: 'Web' }, ctx);
  assert.deepEqual([l.verb, l.noun, l.object, l.detail, l.link], ['read', 'technical design', 'Recipe Planner technical design', '› Web', { kind: 'document', documentId: s.tech.id }]);

  const got = (await s.tool('ticket_get', { ticket_id: s.ticket.id })).output as string;
  assert.match(got, new RegExp(`Linked documents[^\\n]*\\n- Specification: "Recipe Planner spec" \\(document ${s.spec.id}\\), approved version 1, section "Recipe Planner spec > Units > Conversion"\\.`));
  assert.match(got, /- Design: none linked\./);
  const brief = renderBrief(app.cto['o'], s.project.id);
  assert.match(brief, /Project documents \(read them with document_read[^\n]*\n- \[art_[0-9a-z]+\] "Recipe Planner/);
  await s.end();
});
