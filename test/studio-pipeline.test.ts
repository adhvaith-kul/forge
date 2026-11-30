import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContextEngine } from '#context';
import {
  DefaultRuntimeRegistry,
  FakeRuntime,
  type RuntimeRegistry,
  type RuntimeTurnRequest,
  type RuntimeTurnResult,
} from '#runtime';
import { RailUpdateMetaSchema, type ArchitectureDraft, type Initiative, type ProviderKind, type RailUpdateMeta, type ScopeBrief, type StudioMessage, type TurnReceipt } from '#shared';
import { openDatabase, Store } from '#store';
import { StudioService, renderScopeBrief } from '#studio';
import { createApp } from '../apps/server/src/app.ts';

/** Routes every provider to the offline FakeRuntime but reports each provider's REAL model family. */
class RecordingRuntime implements RuntimeRegistry {
  readonly calls: RuntimeTurnRequest[] = [];
  private readonly families = new DefaultRuntimeRegistry();
  private readonly fake = new FakeRuntime();

  detectProviders() {
    return this.families.detectProviders();
  }
  tierOf() {
    return 'owned' as const;
  }
  familyOf(provider: ProviderKind) {
    return this.families.familyOf(provider);
  }
  /** When set, the next model call waits for it (or fails with it). */
  gate: Promise<void> | null = null;
  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    this.calls.push(req);
    const gate = this.gate;
    this.gate = null;
    if (gate) await gate;
    const result = await this.fake.runTurn(req);
    return { ...result, provider: req.provider, family: this.familyOf(req.provider) };
  }
}

function setup(opts: { crossFamily?: boolean } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-pipeline-'));
  const store = new Store(openDatabase(':memory:'));
  const context = new ContextEngine(store);
  const runtime = new RecordingRuntime();
  const studio = new StudioService({ store, runtime, context });
  const project = store.createProject({
    name: 'Pipeline',
    repoPath: repo,
    settings: opts.crossFamily
      ? {
          roles: {
            pm: { provider: 'pi-anthropic', model: 'claude-sonnet-4-6' },
            architect: { provider: 'pi-anthropic', model: 'claude-opus-4-6' },
            reviewer: { provider: 'pi-openai', model: 'gpt-5.3' },
          },
        }
      : {},
  });
  const initiative = studio.createInitiative({
    projectId: project.id,
    title: 'Usage export',
    intent: 'Let users export their usage data as CSV.',
  });
  /** The plan as it is now. */
  const revision = () => store.getInitiative(initiative.id)!.planRevision;
  return { repo, store, context, runtime, studio, project, initiative, revision, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

function receiptOf(msg: StudioMessage): TurnReceipt {
  const receipt = msg.meta.receipt as TurnReceipt | undefined;
  assert.ok(receipt, `message ${msg.authorName} has a receipt`);
  return receipt;
}

function railUpdateOf(msg: StudioMessage): RailUpdateMeta {
  const parsed = RailUpdateMetaSchema.safeParse(msg.meta.railUpdate);
  assert.ok(parsed.success, `message ${msg.authorName} has a valid meta.railUpdate`);
  return parsed.data;
}

/** The chat shows natural prose: no headings, no bullet dumps, no structured-field labels. */
function assertNaturalProse(text: string): void {
  assert.ok(text.trim().length > 0);
  assert.ok(!/^#{1,6}\s/m.test(text), 'no markdown headings in chat');
  assert.ok(!/^\s*[-*]\s/m.test(text), 'no bullet lists in chat');
  assert.ok(!/\*\*(Directions|Flaws|Open-source check|v1|Deferred|Assumptions|Open questions|Verification|Proposed Tasks|Coupling risks|Hidden assumptions)/i.test(text), 'no structured-field labels in chat');
}

function findFile(dir: string, predicate: (content: string) => boolean): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(full, predicate);
      if (hit) return hit;
    } else if (predicate(fs.readFileSync(full, 'utf8'))) return full;
  }
  return undefined;
}

test('Scope: one call covers all six ideation bases, raises choice questions as Decisions, records a receipt', async () => {
  const { store, runtime, studio, project, initiative, cleanup } = setup();
  try {
    await studio.sendMessage({ initiativeId: initiative.id, text: 'Founders mostly want monthly totals. DISCOVERY-MARKER' });
    runtime.calls.length = 0;

    const { brief, message, initiative: updated } = await studio.draftScope(initiative.id);
    assert.equal(runtime.calls.length, 1, 'exactly one model call, zero hidden fan-out');
    assert.ok(runtime.calls[0]!.systemPrompt.includes('SCOPE_BRIEF_SCHEMA'));
    assert.ok(runtime.calls[0]!.messages[0]!.content.includes('DISCOVERY-MARKER'), 'Scope sees the discovery transcript');

    assert.ok(brief.summary.length > 0);
    assert.ok(brief.directions.length > 0);
    assert.ok(brief.flaws.length > 0);
    assert.ok(Array.isArray(brief.ossTools));
    assert.ok(brief.priorities.v1.length > 0);
    assert.ok(brief.assumptions.length > 0);
    assert.ok(brief.openQuestions.length > 0);
    assert.equal(updated.phase, 'scope');
    assert.deepEqual(store.getInitiative(initiative.id)!.scopeBrief, brief);

    // Only questions with 2+ options become Inbox decisions, and they are linked back.
    const choice = brief.openQuestions.find((q) => q.options.length >= 2)!;
    const plain = brief.openQuestions.find((q) => q.options.length === 0)!;
    assert.ok(choice.decisionId);
    assert.equal(plain.decisionId, null);
    const decision = store.getInboxItem(choice.decisionId)!;
    assert.equal(decision.kind, 'decision');
    assert.equal(decision.entityId, initiative.id);
    assert.equal(decision.options.length, choice.options.length);

    const receipt = receiptOf(message);
    assert.equal(receipt.provider, 'fake');
    assert.ok(receipt.sessionId.length > 0);
    assert.ok(receipt.inputTokens > 0 && receipt.outputTokens > 0);
    assert.deepEqual(receipt.toolsUsed, []);
    assert.equal(message.meta.phase, 'scope');

    // Chat is the model's natural chatReply, not the mechanical brief dump; the rail carries the structure.
    assertNaturalProse(message.text);
    assert.ok(!message.text.includes('## Directions') && !message.text.includes('Flaws & blind spots'));
    assert.ok(!message.text.includes(renderScopeBrief(brief)));
    assert.deepEqual(railUpdateOf(message), { tab: 'scope', label: 'Updated Scope', detail: '6 bases checked · 1 decision' });
    assert.deepEqual((message.meta.scopeBrief as ScopeBrief).openQuestions.map((q) => q.id), brief.openQuestions.map((q) => q.id));

    // A redraft supersedes the earlier decision instead of piling up Inbox items.
    const again = await studio.draftScope(initiative.id);
    assert.equal(store.getInboxItem(choice.decisionId)!.status, 'dismissed');
    const open = store.listInbox(project.id).filter((i) => i.entityId === initiative.id);
    assert.equal(open.length, 1);
    assert.equal(open[0]!.id, again.brief.openQuestions.find((q) => q.decisionId)!.decisionId);
  } finally {
    cleanup();
  }
});

test('Architecture: one call by default, carries only the locked Scope Brief, and keeps the living spec in sync', async () => {
  const { store, runtime, studio, project, initiative, cleanup } = setup();
  try {
    await studio.sendMessage({ initiativeId: initiative.id, text: 'Long brainstorm. DISCOVERY-MARKER' });
    await studio.draftScope(initiative.id);
    runtime.calls.length = 0;

    const { draft, messages, secondOpinion, initiative: updated } = await studio.draftArchitecture(initiative.id);
    assert.equal(runtime.calls.length, 1, 'no hidden second call without opt-in');
    assert.equal(secondOpinion, null);
    assert.equal(messages.length, 1);

    const call = runtime.calls[0]!;
    assert.ok(call.systemPrompt.includes('ARCHITECTURE_DRAFT_SCHEMA'));
    assert.ok(call.messages[0]!.content.includes('Locked Scope Brief'));
    assert.ok(!call.messages[0]!.content.includes('DISCOVERY-MARKER'), 'discovery transcript is not carried forward');
    assert.equal(call.messages.length, 1);

    assert.equal(updated.phase, 'architecture');
    assert.equal(updated.verificationOracle, draft.verification);
    assert.ok(['decoupled', 'coupled'].includes(draft.couplingStatus));
    assert.ok(draft.proposedTasks.length >= 2 && draft.proposedTasks.every((t) => t.enabled));
    assert.ok(draft.simplicityCuts.length > 0 && draft.simplicityCuts.every((c) => c.applied && c.source === 'architect'));
    assert.equal(draft.secondOpinion, null);

    assertNaturalProse(messages[0]!.text);
    assert.ok(!messages[0]!.text.includes('### Architecture') && !messages[0]!.text.includes('Proposed Tasks'));
    assert.deepEqual(railUpdateOf(messages[0]!), {
      tab: 'spec',
      label: 'Drafted Architecture',
      detail: `${draft.proposedTasks.length} tasks · ${draft.simplicityCuts.length} cuts applied · Decoupled`,
    });
    assert.ok(draft.proposedTasks.every((t) => t.dependsOn.length === 0 || t.dependsOn.every((d) => draft.proposedTasks.findIndex((x) => x.id === d) < draft.proposedTasks.findIndex((x) => x.id === t.id))), 'decoupled, lower-triangular tasks');

    const receipt = receiptOf(messages[0]!);
    assert.match(receipt.note ?? '', /Carried forward locked Scope Brief .* dropped \d+ discovery messages/);

    const spec = store.listBlueprintDocs(project.id, 'spec').find((d) => d.initiativeId === initiative.id)!;
    assert.ok(spec.content.includes('## Verification'));
    assert.ok(spec.content.includes('## Simplicity Cuts (out of scope)'));
    assert.equal(spec.approvedVersion, null, 'the living spec stays a draft until Build approval');

    // Chat in the Architecture phase: the phase lead answers and the discovery transcript is slimmed out.
    runtime.calls.length = 0;
    const chat = await studio.sendMessage({ initiativeId: initiative.id, text: 'Is the CSV module separate from the query?' });
    assert.equal(chat.replies.length, 1);
    assert.equal(chat.replies[0]!.role, 'architect');
    const history = runtime.calls[0]!.messages.map((m) => m.content).join('\n');
    assert.ok(!history.includes('DISCOVERY-MARKER'));
    assert.ok(runtime.calls[0]!.systemPrompt.includes('Locked Scope Brief'));
    assert.match(receiptOf(chat.replies[0]!).note ?? '', /dropped \d+ earlier messages/);
  } finally {
    cleanup();
  }
});

test('Architecture + Second Opinion: exactly two calls, the second from a different model family', async () => {
  const { store, runtime, studio, project, initiative, cleanup } = setup({ crossFamily: true });
  try {
    await studio.draftScope(initiative.id);
    runtime.calls.length = 0;

    const result = await studio.draftArchitecture(initiative.id, { secondOpinion: true });
    assert.equal(runtime.calls.length, 2);
    assert.equal(runtime.calls[0]!.provider, 'pi-anthropic');
    assert.equal(runtime.calls[1]!.provider, 'pi-openai');
    assert.ok(runtime.calls[1]!.systemPrompt.includes('SECOND_OPINION_SCHEMA'));
    assert.equal(result.messages.length, 2);

    const so = result.secondOpinion!;
    assert.equal(so.crossFamily, true);
    assert.equal(so.family, 'openai');
    assert.deepEqual(so.warnings, []);
    assert.ok(so.couplingRisks.length > 0 && so.hiddenAssumptions.length > 0);

    const draft = store.getInitiative(initiative.id)!.architectureDraft!;
    assert.deepEqual(draft.secondOpinion, so);
    const added = draft.simplicityCuts.filter((c) => c.source === 'second_opinion');
    assert.ok(added.length > 0 && added.every((c) => !c.applied), 'Second Opinion cuts wait for a one-click Apply');

    const decisionIds = result.messages[1]!.meta.decisionIds as string[];
    assert.ok(decisionIds.length >= 1);
    assert.ok(decisionIds.every((id) => store.getInboxItem(id)?.kind === 'decision'));
    assert.equal(receiptOf(result.messages[1]!).provider, 'pi-openai');

    // Second Opinion chat is the auditor's natural reply; the rail pill points at the Spec tab.
    assertNaturalProse(result.messages[1]!.text);
    assert.ok(!result.messages[1]!.text.includes('## Flaws') && !result.messages[1]!.text.includes('Suggested cuts (not applied)'));
    assert.deepEqual(railUpdateOf(result.messages[1]!), {
      tab: 'spec',
      label: 'Second Opinion',
      detail: `${so.couplingRisks.length} risk · ${added.length} suggested cut · ${decisionIds.length} decision`,
    });

    // Standalone re-run: one call, replaces the un-applied suggestions (no duplicates), supersedes decisions.
    runtime.calls.length = 0;
    const rerun = await studio.runSecondOpinion(initiative.id);
    assert.equal(runtime.calls.length, 1);
    const after = store.getInitiative(initiative.id)!.architectureDraft!;
    assert.equal(after.simplicityCuts.filter((c) => c.source === 'second_opinion').length, added.length);
    assert.ok(decisionIds.every((id) => store.getInboxItem(id)!.status === 'dismissed'));
    assert.ok((rerun.message.meta.decisionIds as string[]).every((id) => store.getInboxItem(id)!.status === 'open'));
    assert.equal(store.listInbox(project.id).filter((i) => i.requestedBy === 'agent:second_opinion').length, (rerun.message.meta.decisionIds as string[]).length);
  } finally {
    cleanup();
  }
});

test('Second Opinion on the same family or the simulator is flagged, never presented as cross-family', async () => {
  const { studio, initiative, cleanup } = setup();
  try {
    await assert.rejects(studio.runSecondOpinion(initiative.id), /NO_ARCHITECTURE_DRAFT|Draft the Architecture/);
    await studio.draftArchitecture(initiative.id);
    const { secondOpinion } = await studio.runSecondOpinion(initiative.id);
    assert.equal(secondOpinion.crossFamily, false);
    assert.ok(secondOpinion.warnings.some((w) => /NOT a cross-family check/.test(w)));
  } finally {
    cleanup();
  }
});

test('Plan edits: Apply/Restore cuts, disable tasks, edit Verification; Approve builds only enabled tasks and locks the spec', async () => {
  const { repo, store, studio, project, initiative, revision, cleanup } = setup();
  try {
    await studio.draftScope(initiative.id);
    await studio.draftArchitecture(initiative.id);
    await studio.runSecondOpinion(initiative.id);
    const draft = store.getInitiative(initiative.id)!.architectureDraft!;
    const [guard, core, view] = draft.proposedTasks;
    assert.ok(guard && core && view);
    assert.deepEqual(core.dependsOn, [guard.id]);

    // Restore an architect cut, Apply a Second Opinion cut, disable the view task, edit Verification inline.
    const restored = draft.simplicityCuts.find((c) => c.source === 'architect')!;
    const applied = draft.simplicityCuts.find((c) => c.source === 'second_opinion')!;
    const edited = studio.updateInitiativePlan(initiative.id, {
      architectureDraft: {
        verification: 'npm test && npx playwright test export.spec.ts',
        simplicityCuts: draft.simplicityCuts.map((c) => (c.id === restored.id ? { ...c, applied: false } : c.id === applied.id ? { ...c, applied: true } : c)),
        proposedTasks: draft.proposedTasks.map((t) => (t.id === view.id ? { ...t, enabled: false } : t)),
        // Server-written fields from the client are ignored.
        secondOpinion: null,
        model: 'spoofed',
      },
    }, revision());
    const nextDraft = edited.architectureDraft!;
    assert.equal(edited.verificationOracle, 'npm test && npx playwright test export.spec.ts', 'Verification has one value');
    assert.ok(nextDraft.secondOpinion, 'Second Opinion cannot be cleared by the client');
    assert.equal(nextDraft.model, draft.model);
    assert.equal(nextDraft.simplicityCuts.find((c) => c.id === restored.id)!.applied, false);
    assert.equal(nextDraft.simplicityCuts.find((c) => c.id === applied.id)!.applied, true);

    const spec = store.listBlueprintDocs(project.id, 'spec').find((d) => d.initiativeId === initiative.id)!;
    assert.ok(spec.content.includes('## Restored (back in scope)') && spec.content.includes(restored.text));
    assert.ok(spec.content.includes(applied.text));
    assert.ok(spec.content.includes('npx playwright test export.spec.ts'));
    assert.ok(!spec.content.includes(view.title), 'disabled modules leave the spec');

    // Editing verificationOracle directly keeps the draft in sync too.
    const viaOracle = studio.updateInitiativePlan(initiative.id, { verificationOracle: 'npm test' }, revision());
    assert.equal(viaOracle.architectureDraft!.verification, 'npm test');

    // Invariants: lower-triangular task order, design phase needs UI, build only via Approve.
    assert.throws(
      () => studio.updateInitiativePlan(initiative.id, { architectureDraft: { proposedTasks: [{ ...guard, dependsOn: [core.id] }, core] } }),
      /ARCH_TASK_ORDER|not an earlier task/,
    );
    assert.throws(() => studio.updateInitiativePlan(initiative.id, { phase: 'design' }), /UI\/UX phase/);
    assert.equal(studio.updateInitiativePlan(initiative.id, { hasUi: true, phase: 'design' }).phase, 'design');
    assert.throws(
      () =>
        studio.updateInitiativePlan(initiative.id, {
          architectureDraft: { proposedTasks: nextDraft.proposedTasks.map((t) => ({ ...t, enabled: false })) },
        }, revision()) && studio.approveInitiative(initiative.id, revision()),
      /NO_ENABLED_TASKS|Enable at least one/,
    );
    studio.updateInitiativePlan(initiative.id, { architectureDraft: { proposedTasks: nextDraft.proposedTasks } }, revision());

    const { tasks, initiative: approved } = studio.approveInitiative(initiative.id, revision());
    assert.equal(approved.phase, 'build');
    assert.equal(approved.status, 'approved');
    assert.deepEqual(tasks.map((t) => t.title), [guard.title, core.title], 'only enabled proposed tasks are promoted');
    assert.ok(tasks.every((t) => t.status === 'ready'));
    assert.deepEqual(tasks[1]!.dependsOn, [tasks[0]!.id], 'dependsOn is mapped to real task ids');
    assert.equal(tasks[0]!.verificationOracle, guard.verification);
    assert.deepEqual(tasks[0]!.acceptanceCriteria, guard.acceptanceCriteria);

    const locked = store.getBlueprintDoc(spec.id)!;
    assert.equal(locked.approvedVersion, locked.version, 'spec is locked at approval');
    assert.ok(findFile(path.join(repo, '.assembly-line'), (c) => c.includes('## Restored (back in scope)')), 'locked spec synced to .assembly-line/');

    // The plan is locked in Build.
    assert.throws(() => studio.updateInitiativePlan(initiative.id, { hasUi: false }), /INITIATIVE_LOCKED|locked/);
    await assert.rejects(studio.draftArchitecture(initiative.id), /INITIATIVE_LOCKED|locked/);
    assert.equal(studio.updateInitiativePlan(initiative.id, { title: 'Usage export v1' }).title, 'Usage export v1');
  } finally {
    cleanup();
  }
});

test('Receipts: every agent Studio message carries a structured receipt', async () => {
  const { store, studio, initiative, cleanup } = setup();
  try {
    await studio.sendMessage({ initiativeId: initiative.id, text: '@pm @architect thoughts?' });
    await studio.runDeepenPass(initiative.id);
    await studio.draftScope(initiative.id);
    await studio.draftArchitecture(initiative.id, { secondOpinion: true });
    const agentMessages = store.listStudioMessages(initiative.id).filter((m) => m.authorKind === 'agent');
    assert.equal(agentMessages.length, 6);
    for (const msg of agentMessages) {
      const r = receiptOf(msg);
      assert.equal(typeof r.model, 'string');
      assert.equal(r.tier, 'owned');
      assert.ok(r.sessionId.length > 0);
      assert.ok(Number.isInteger(r.durationMs) && r.durationMs >= 0);
      assert.ok(Array.isArray(r.toolsUsed));
    }
    // Human messages are tagged with their phase so later phases can slim them out.
    assert.ok(store.listStudioMessages(initiative.id).filter((m) => m.authorKind === 'human').every((m) => m.meta.phase === 'scope'));
  } finally {
    cleanup();
  }
});

test('SQLite migration: an existing initiatives table gains the pipeline columns without losing data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-migrate-'));
  const dbPath = path.join(dir, 'old.db');
  try {
    // A database created by the pre-pipeline build.
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL,
        github_repo TEXT, icon TEXT NOT NULL DEFAULT 'layers', color TEXT NOT NULL DEFAULT 'neutral', settings_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE initiatives (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'framing', verification_oracle TEXT, deepen_json TEXT, challenge_json TEXT,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects (id, name, repo_path, created_at, updated_at) VALUES ('prj_old', 'Old', '/tmp/old', 'x', 'x');
      INSERT INTO initiatives (id, project_id, title, intent, status, verification_oracle, created_by, created_at, updated_at)
        VALUES ('ini_old', 'prj_old', 'Legacy', 'Kept intact', 'challenged', 'npm test', 'human:local', 'x', 'x');
    `);
    old.close();

    const db = openDatabase(dbPath);
    const cols = (db.prepare('PRAGMA table_info(initiatives)').all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['phase', 'has_ui', 'scope_brief_json', 'architecture_draft_json']) assert.ok(cols.includes(col), `${col} added`);

    const store = new Store(db);
    const legacy = store.getInitiative('ini_old') as Initiative;
    assert.equal(legacy.title, 'Legacy');
    assert.equal(legacy.status, 'challenged');
    assert.equal(legacy.verificationOracle, 'npm test');
    assert.equal(legacy.phase, 'scope');
    assert.equal(legacy.hasUi, false);
    assert.equal(legacy.scopeBrief, null);
    assert.equal(legacy.architectureDraft, null);
    const updated = store.updateInitiative('ini_old', { phase: 'architecture', hasUi: true })!;
    assert.equal(updated.phase, 'architecture');
    assert.equal(updated.hasUi, true);
    db.close();

    // Re-opening is idempotent.
    const again = openDatabase(dbPath);
    assert.equal(new Store(again).getInitiative('ini_old')!.phase, 'architecture');
    again.close();

    // Invalid plan data is rejected before it reaches SQLite.
    const s2 = new Store(openDatabase(':memory:'));
    const p = s2.createProject({ name: 'P', repoPath: '/tmp/p' });
    const i = s2.createInitiative({ projectId: p.id, title: 'T', intent: 'x' });
    assert.throws(() => s2.updateInitiative(i.id, { architectureDraft: { specMarkdown: '' } as unknown as ArchitectureDraft }));
    assert.equal(s2.getInitiative(i.id)!.architectureDraft, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP: pipeline routes, strict PATCH validation, legacy routes, and the seeded demo pipeline', async (t) => {
  const instance = createApp({ dbPath: ':memory:', demo: true });
  t.after(() => instance.dispose());
  const { app } = instance;
  const json = (method: string, body?: unknown) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const { projects } = (await (await app.request('/api/projects')).json()) as { projects: Array<{ id: string }> };
  const projectId = projects[0]!.id;
  const { initiatives } = (await (await app.request(`/api/projects/${projectId}/initiatives`)).json()) as { initiatives: Initiative[] };

  // Demo: the Funnel initiative showcases the full pipeline state.
  const funnel = initiatives.find((i) => i.title === 'Funnel Conversion Breakdown')!;
  assert.equal(funnel.phase, 'architecture');
  assert.equal(funnel.hasUi, true);
  const brief = funnel.scopeBrief!;
  for (const list of [brief.directions, brief.flaws, brief.ossTools, brief.priorities.v1, brief.priorities.defer, brief.assumptions, brief.openQuestions]) {
    assert.ok(list.length > 0);
  }
  assert.ok(brief.openQuestions.some((q) => q.decisionId));
  const draft = funnel.architectureDraft!;
  assert.equal(draft.couplingStatus, 'decoupled');
  assert.ok(draft.proposedTasks.some((t) => !t.enabled) && draft.proposedTasks.some((t) => t.enabled));
  assert.ok(draft.simplicityCuts.some((c) => c.applied) && draft.simplicityCuts.some((c) => !c.applied));
  assert.ok(draft.secondOpinion?.summary);
  assert.equal(funnel.verificationOracle, draft.verification);
  const detail = (await (await app.request(`/api/initiatives/${funnel.id}`)).json()) as { messages: StudioMessage[] };
  const agentMsgs = detail.messages.filter((m) => m.authorKind === 'agent');
  assert.ok(agentMsgs.length >= 3 && agentMsgs.every((m) => m.meta.receipt));
  const sessions = (await (await app.request(`/api/projects/${projectId}/sessions`)).json()) as { sessions: Array<{ sessionId: string }> };
  const sessionIds = new Set(sessions.sessions.map((s) => s.sessionId));
  assert.ok(agentMsgs.every((m) => sessionIds.has((m.meta.receipt as TurnReceipt).sessionId)), 'receipts point at real /context sessions');

  // Toggle a cut over HTTP (Apply the Second Opinion suggestion).
  const cut = draft.simplicityCuts.find((c) => !c.applied)!;
  const patched = await app.request(
    `/api/initiatives/${funnel.id}`,
    json('PATCH', { architectureDraft: { simplicityCuts: draft.simplicityCuts.map((c) => (c.id === cut.id ? { ...c, applied: true } : c)) }, planRevision: funnel.planRevision }),
  );
  assert.equal(patched.status, 200);
  const { initiative: afterPatch } = (await patched.json()) as { initiative: Initiative };
  assert.equal(afterPatch.architectureDraft!.simplicityCuts.find((c) => c.id === cut.id)!.applied, true);

  // Strict PATCH: unknown keys, phase 'build', and invalid shapes are 400; unknown ids are 404.
  assert.equal((await app.request(`/api/initiatives/${funnel.id}`, json('PATCH', { status: 'approved' }))).status, 400);
  assert.equal((await app.request(`/api/initiatives/${funnel.id}`, json('PATCH', { phase: 'build' }))).status, 400);
  assert.equal((await app.request(`/api/initiatives/${funnel.id}`, json('PATCH', { architectureDraft: { proposedTasks: [] } }))).status, 400);
  assert.equal((await app.request('/api/initiatives/ini_missing', json('PATCH', { hasUi: true }))).status, 404);

  // A fresh initiative through every pipeline route.
  const created = await app.request(`/api/projects/${projectId}/initiatives`, json('POST', { title: 'Weekly digest', intent: 'Email a weekly summary.' }));
  const { initiative } = (await created.json()) as { initiative: Initiative };
  assert.equal(initiative.phase, 'scope');
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/second-opinion`, json('POST'))).status, 400, 'needs a draft first');

  const scopeRes = await app.request(`/api/initiatives/${initiative.id}/scope`, json('POST'));
  assert.equal(scopeRes.status, 200);
  assert.ok(((await scopeRes.json()) as { brief: { summary: string } }).brief.summary);

  assert.equal((await app.request(`/api/initiatives/${initiative.id}/architecture`, json('POST', { secondOpinion: 'yes' }))).status, 400);
  const archRes = await app.request(`/api/initiatives/${initiative.id}/architecture`, json('POST', { secondOpinion: true }));
  assert.equal(archRes.status, 200);
  const arch = (await archRes.json()) as { messages: StudioMessage[]; secondOpinion: { summary: string } | null };
  assert.equal(arch.messages.length, 2);
  assert.ok(arch.secondOpinion?.summary);
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/architecture`, { method: 'POST' })).status, 200, 'empty body is allowed');
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/second-opinion`, json('POST'))).status, 200);

  // Legacy routes keep working.
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/deepen`, json('POST'))).status, 200);
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/challenge`, json('POST'))).status, 200);

  const { planRevision } = instance.store.getInitiative(initiative.id)!;
  const approveRes = await app.request(`/api/initiatives/${initiative.id}/approve`, json('POST', { planRevision }));
  assert.equal(approveRes.status, 200);
  const approved = (await approveRes.json()) as { initiative: Initiative; tasks: unknown[] };
  assert.equal(approved.initiative.phase, 'build');
  assert.equal(approved.tasks.length, approved.initiative.architectureDraft!.proposedTasks.filter((t) => t.enabled).length);
  assert.equal((await app.request(`/api/initiatives/${initiative.id}/scope`, json('POST'))).status, 400, 'plan is locked in Build');
});

test('chatReply: a missing or blank chatReply falls back to the structured summary, never a mechanical dump', async () => {
  const { store, runtime, studio, initiative, cleanup } = setup({ crossFamily: true });
  const original = runtime.runTurn.bind(runtime);
  let mode: 'missing' | 'blank' = 'missing';
  runtime.runTurn = async (req) => {
    const result = await original(req);
    const json = JSON.parse(result.text) as Record<string, unknown>;
    if (mode === 'blank') json.chatReply = '   ';
    else delete json.chatReply;
    return { ...result, text: JSON.stringify(json) };
  };
  try {
    for (mode of ['missing', 'blank'] as const) {
      const scope = await studio.draftScope(initiative.id);
      assert.equal(scope.message.text, scope.brief.summary);
      assert.equal(railUpdateOf(scope.message).tab, 'scope');

      const arch = await studio.draftArchitecture(initiative.id, { secondOpinion: true });
      assert.equal(arch.messages[0]!.text, arch.draft.couplingSummary);
      assert.equal(arch.messages[1]!.text, arch.secondOpinion!.summary);
      assert.equal(railUpdateOf(arch.messages[1]!).tab, 'spec');
    }
    assert.ok(store.getInitiative(initiative.id)!.architectureDraft!.proposedTasks.length > 0);
  } finally {
    cleanup();
  }
});

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('While a model call writes the plan, edits, approval and other calls are refused; its late answer undoes nothing', async () => {
  const { store, studio, runtime, initiative, revision, cleanup } = setup();
  try {
    await studio.draftScope(initiative.id);
    await studio.draftArchitecture(initiative.id);
    const calls = runtime.calls.length;
    const gate = deferred();
    runtime.gate = gate.promise;
    const redraft = studio.draftArchitecture(initiative.id);

    assert.throws(() => studio.approveInitiative(initiative.id, revision()), /PLAN_BUSY/);
    assert.throws(() => studio.updateInitiativePlan(initiative.id, { verificationOracle: 'npm test' }), /PLAN_BUSY/);
    await assert.rejects(studio.draftScope(initiative.id), /PLAN_BUSY/);
    await assert.rejects(studio.runSecondOpinion(initiative.id), /PLAN_BUSY/);
    assert.equal(runtime.calls.length, calls + 1, 'a refused call costs nothing');
    assert.equal(studio.updateInitiativePlan(initiative.id, { title: 'Renamed' }).title, 'Renamed', 'the title is not the plan');

    gate.resolve();
    await redraft;
    assert.equal(studio.approveInitiative(initiative.id, revision()).initiative.phase, 'build');
    await assert.rejects(studio.draftArchitecture(initiative.id), /INITIATIVE_LOCKED/);
    await assert.rejects(studio.runDeepenPass(initiative.id), /INITIATIVE_LOCKED/);
    await assert.rejects(studio.runChallengePass(initiative.id), /INITIATIVE_LOCKED/);
    assert.equal(store.getInitiative(initiative.id)!.status, 'approved');
  } finally {
    cleanup();
  }
});

test('A failed model call frees the plan, and the Second Opinion inside a draft does not block itself', async () => {
  const { studio, runtime, initiative, cleanup } = setup({ crossFamily: true });
  try {
    await studio.draftScope(initiative.id);
    const gate = deferred();
    runtime.gate = gate.promise;
    const failing = studio.draftArchitecture(initiative.id);
    gate.reject(new Error('provider down'));
    await assert.rejects(failing, /provider down/);
    const { secondOpinion } = await studio.draftArchitecture(initiative.id, { secondOpinion: true });
    assert.ok(secondOpinion);
    assert.ok(studio.updateInitiativePlan(initiative.id, { hasUi: true }).hasUi);
  } finally {
    cleanup();
  }
});

test('A failed approval leaves nothing behind: no tasks, no approved docs, no changed files, no events', async () => {
  const { store, runtime, repo, project, initiative, revision, cleanup } = setup();
  try {
    const events: string[] = [];
    const studio = new StudioService({
      store,
      runtime,
      context: new ContextEngine(store),
      hooks: { onBlueprintUpdated: (_p, id) => events.push(id), onInitiativeUpdated: (_p, id) => events.push(id) },
    });
    await studio.draftScope(initiative.id);
    await studio.draftArchitecture(initiative.id);
    const spec = store.listBlueprintDocs(project.id, 'spec').find((d) => d.initiativeId === initiative.id)!;
    studio.saveBlueprintDoc({ projectId: project.id, initiativeId: initiative.id, kind: 'design', slug: 'flows', title: 'Flows', content: '# Flows v1', approve: true });
    const design = studio.saveBlueprintDoc({ projectId: project.id, initiativeId: initiative.id, kind: 'design', slug: 'flows', title: 'Flows', content: '# Flows v2' });
    const designFile = path.join(repo, '.assembly-line', 'design', 'flows.md');
    const specFile = path.join(repo, '.assembly-line', 'spec', `${spec.slug}.md`);
    const before = fs.readFileSync(designFile, 'utf8');
    assert.match(before, /Flows v1/);

    // The spec's path is taken by a directory, so one of the two files cannot be written.
    fs.mkdirSync(specFile, { recursive: true });
    events.length = 0;
    assert.throws(() => studio.approveInitiative(initiative.id, revision()), /BLUEPRINT_NOT_FILE|not a regular file/);
    assert.equal(store.getInitiative(initiative.id)!.phase, 'architecture');
    assert.equal(store.listTasks(project.id).length, 0);
    assert.equal(store.getBlueprintDoc(design.id)!.approvedVersion, 1);
    assert.equal(store.getBlueprintDoc(spec.id)!.approvedVersion, null);
    assert.equal(fs.readFileSync(designFile, 'utf8'), before, 'an already written file is put back');
    assert.equal(events.length, 0, 'nothing happened, so nothing is announced');
    assert.deepEqual(fs.readdirSync(path.dirname(designFile)), ['flows.md'], 'no temporary files stay behind');

    // Approving one doc whose file cannot be written rolls back the same way.
    assert.throws(() => studio.approveBlueprintDoc(spec.id), /not a regular file/);
    assert.equal(store.getBlueprintDoc(spec.id)!.approvedVersion, null);

    fs.rmdirSync(specFile);
    const { tasks } = studio.approveInitiative(initiative.id, revision());
    assert.ok(tasks.length > 0);
    assert.match(fs.readFileSync(designFile, 'utf8'), /Flows v2/);
    assert.ok(fs.statSync(specFile).isFile());
    assert.ok(events.includes(design.id) && events.includes(spec.id) && events.includes(initiative.id));
  } finally {
    cleanup();
  }
});
