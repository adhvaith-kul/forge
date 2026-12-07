import assert from 'node:assert/strict';
import test from 'node:test';
import { ContextEngine } from '#context';
import { prunableItems } from '#shared';
import { openDatabase, Store } from '#store';

test('ContextVault isolates large tool outputs behind queryable FTS5 handles', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Test', repoPath: '/tmp/test-repo' });

  const hugeLog = Array.from({ length: 120 }, (_, i) => `line ${i + 1}: ${i === 77 ? 'CRITICAL_ERROR: token expired' : 'ok'}`).join('\n');
  const cap = engine.vault.captureIfLarge({
    projectId: project.id,
    sourceTool: 'npm_test',
    label: 'npm test',
    rawContent: hugeLog,
    inlineLimit: 500,
  });

  assert.equal(cap.vaulted, true);
  assert.ok(cap.handle?.startsWith('vlt_'));
  assert.ok(cap.inlineText.includes('context_query'));

  const lineHit = engine.vault.query(project.id, { handle: cap.handle!, query: 'CRITICAL_ERROR' });
  assert.ok(lineHit.includes('78: line 78: CRITICAL_ERROR'));

  const ftsHit = engine.vault.query(project.id, { query: 'CRITICAL_ERROR' });
  assert.ok(ftsHit.includes(cap.handle!));
});

test('ContextEngine epoch-prunes superseded file reads & respects pins (Tier 1)', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Test', repoPath: '/tmp/test-repo' });

  const ses = engine.ensureSession({
    projectId: project.id,
    agentRole: 'build:orchestrator',
    scopeType: 'project',
    scopeId: project.id,
    provider: 'pi-anthropic',
    model: 'claude-sonnet-4-6',
    tier: 'owned',
  });

  engine.recordItem({ sessionId: ses.id, category: 'system', label: 'Policy', content: 'Be concise.', pinned: true });
  const oldRead = engine.recordItem({
    sessionId: ses.id,
    category: 'tools',
    label: 'Read app.ts (v1)',
    content: 'const old = 1;\n'.repeat(100),
    filePath: 'src/app.ts',
  });
  const newRead = engine.recordItem({
    sessionId: ses.id,
    category: 'tools',
    label: 'Read app.ts (v2)',
    content: 'const next = 2;\n'.repeat(40),
    filePath: 'src/app.ts',
  });
  const pinnedRead = engine.recordItem({
    sessionId: ses.id,
    category: 'tools',
    label: 'Pinned file',
    content: 'const keep = true;\n'.repeat(80),
    filePath: 'src/pinned.ts',
    pinned: true,
  });

  const before = engine.snapshot(ses.id);
  const prune = engine.runEpochPrune(ses.id);

  assert.ok(prune.prunedItemIds.includes(oldRead.id));
  assert.ok(!prune.prunedItemIds.includes(newRead.id));
  assert.ok(!prune.prunedItemIds.includes(pinnedRead.id));
  assert.ok(prune.tokensSaved > 100);
  assert.ok(prune.snapshot.usedTokens < before.usedTokens);
});

test('ContextEngine refuses surgical pruning on Tier 2 ACP CLIs and uses Compiled Handoff rotation', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Test', repoPath: '/tmp/test-repo' });

  store.upsertBlueprintDoc({
    projectId: project.id,
    kind: 'memory',
    slug: 'memory',
    title: 'Project Memory',
    content: '# Memory\n- Always run tests with --test-concurrency=1',
    authorId: 'human:local',
    approve: true,
  });

  const ses = engine.ensureSession({
    projectId: project.id,
    agentRole: 'build:orchestrator',
    scopeType: 'project',
    scopeId: project.id,
    provider: 'claude-acp',
    model: 'claude-sonnet-4-6',
    tier: 'managed_cli',
  });
  store.updateSession(ses.id, { externalSessionId: 'acp_ext_123' });

  const item = engine.recordItem({
    sessionId: ses.id,
    category: 'conversation',
    label: 'Long chatter',
    content: 'verbose discussion '.repeat(400),
  });
  const pinned = engine.recordItem({
    sessionId: ses.id,
    category: 'task',
    label: 'Critical Constraint',
    content: 'Never mutate billing table without migration.',
    pinned: true,
  });

  assert.throws(() => engine.pruneItem(ses.id, item.id), /Managed CLI sessions/);

  const preview = engine.previewHandoff(ses.id);
  assert.equal(preview.fromEpoch, 1);
  assert.equal(preview.toEpoch, 2);
  assert.equal(preview.pinnedItemCount, 1);
  assert.ok(preview.compiledBrief.includes('--test-concurrency=1'));
  assert.ok(preview.compiledBrief.includes('Never mutate billing table'));

  const rotated = engine.rotateHandoff(ses.id);
  assert.equal(rotated.snapshot.epoch, 2);
  assert.equal(rotated.snapshot.handoffCount, 1);
  assert.equal(store.getSession(ses.id)?.externalSessionId, null);
  assert.ok(rotated.snapshot.items.some((i) => i.label === pinned.label && i.pinned));
});

test('ContextEngine.ensureSession forgets the external session when the provider, tier or model changes', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Switch', repoPath: '/tmp/switch-repo' });
  const base = {
    projectId: project.id,
    agentRole: 'studio:architect',
    scopeType: 'project',
    scopeId: project.id,
    provider: 'claude-acp' as const,
    model: 'claude-sonnet-5-5',
    tier: 'managed_cli' as const,
  };
  const ses = engine.ensureSession(base);
  store.updateSession(ses.id, { externalSessionId: 'claude-sess-1' });

  // Same provider, tier and model: the session resumes.
  assert.equal(engine.ensureSession(base).externalSessionId, 'claude-sess-1');
  // A window-only change keeps it too.
  assert.equal(engine.ensureSession({ ...base, modelWindow: 500_000 }).externalSessionId, 'claude-sess-1');

  // Another model of the same provider: never resume the old one's session.
  assert.equal(engine.ensureSession({ ...base, model: 'claude-opus-5-5' }).externalSessionId, null);

  store.updateSession(ses.id, { externalSessionId: 'claude-sess-2' });
  const switched = engine.ensureSession({ ...base, provider: 'codex-acp', model: 'gpt-6.2-sol' });
  assert.equal(switched.id, ses.id, 'the same session row');
  assert.equal(switched.provider, 'codex-acp');
  assert.equal(switched.externalSessionId, null, 'a Codex turn never tries to resume a Claude session id');

  store.updateSession(ses.id, { externalSessionId: 'codex-sess-1' });
  assert.equal(engine.ensureSession({ ...base, provider: 'pi-openai', model: 'gpt-6.2-sol', tier: 'owned' }).externalSessionId, null);
});

test('Prune Stale is enabled exactly when an epoch prune would fold something, and for the same items', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Test', repoPath: '/tmp/test-repo' });
  const ses = engine.ensureSession({
    projectId: project.id,
    agentRole: 'build:orchestrator',
    scopeType: 'project',
    scopeId: project.id,
    provider: 'pi-anthropic',
    model: 'claude-sonnet-4-6',
    tier: 'owned',
  });
  const big = 'x'.repeat(1000);
  const tool = (label: string, extra: { filePath?: string; pinned?: boolean; content?: string } = {}) =>
    engine.recordItem({ sessionId: ses.id, category: 'tools', label, content: extra.content ?? big, ...extra });

  // Nothing stale yet: the system prompt and the conversation are never folded.
  engine.recordItem({ sessionId: ses.id, category: 'system', label: 'Policy', content: big });
  engine.recordItem({ sessionId: ses.id, category: 'conversation', label: 'Reply', content: big });
  assert.deepEqual(prunableItems(engine.snapshot(ses.id).items), []);
  assert.equal(engine.runEpochPrune(ses.id).prunedItemIds.length, 0);

  const kept = tool('pinned old', { pinned: true });
  const small = tool('small old', { content: 'tiny' });
  tool('t1');
  tool('t2');
  tool('t3');
  tool('t4');
  tool('re-read', { filePath: 'a.ts' });
  tool('re-read again', { filePath: 'a.ts' });

  const predicted = prunableItems(engine.snapshot(ses.id).items).map((p) => p.item.id);
  const pruned = engine.runEpochPrune(ses.id).prunedItemIds;
  assert.ok(predicted.length > 0);
  assert.deepEqual(pruned, predicted);
  assert.ok(!pruned.includes(kept.id) && !pruned.includes(small.id), 'a pinned or tiny output is left alone');
  // Folded once: nothing is left to do.
  assert.deepEqual(prunableItems(engine.snapshot(ses.id).items), []);
});

test('ContextEngine: usage the agent reported drives the snapshot, fill meter and auto-handoff; otherwise the ledger estimate', () => {
  const store = new Store(openDatabase(':memory:'));
  const engine = new ContextEngine(store);
  const project = store.createProject({ name: 'Reported', repoPath: '/tmp/test-repo' });
  const base = {
    projectId: project.id,
    agentRole: 'worker:t1',
    scopeType: 'task',
    scopeId: 't1',
    provider: 'claude-acp' as const,
    model: 'sonnet',
    tier: 'managed_cli' as const,
    handoffThreshold: 0.65,
    modelWindow: 100_000,
  };
  const ses = engine.ensureSession(base);
  engine.recordItem({ sessionId: ses.id, category: 'system', label: 'Rules', content: 'x'.repeat(3_800) }); // ~1k tokens

  // Nothing reported: the ledger against the known window, said to be an estimate.
  let snap = engine.snapshot(ses.id);
  assert.equal(snap.usageSource, 'estimated');
  assert.equal(snap.usedTokens, 1_000);
  assert.equal(snap.ledgerTokens, 1_000);
  assert.equal(snap.modelWindow, 100_000);
  assert.equal(snap.fillRatio, 0.01);
  assert.equal(snap.reportedAt, undefined);
  assert.equal(engine.shouldAutoRotate(ses.id), false);

  // Reported: the agent's own use and window, which also decide the handoff.
  engine.recordReportedUsage(ses.id, { contextUsed: 140_000, contextWindow: 200_000 });
  snap = engine.snapshot(ses.id);
  assert.equal(snap.usageSource, 'reported');
  assert.equal(snap.usedTokens, 140_000);
  assert.equal(snap.modelWindow, 200_000);
  assert.equal(snap.fillRatio, 0.7);
  assert.equal(snap.freeTokens, 60_000);
  assert.equal(snap.ledgerTokens, 1_000, 'the ledger stays what it recorded');
  assert.equal(snap.categories.find((c) => c.category === 'system')!.percentage, 0.5);
  assert.ok(snap.reportedAt);
  assert.equal(engine.shouldAutoRotate(ses.id), true);

  // A turn that reported nothing (or no window) clears the report: back to the estimate.
  engine.recordReportedUsage(ses.id, { contextUsed: 5 });
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated');
  engine.recordReportedUsage(ses.id, {});
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated');
  // A window that rounds to 0 tokens is no window.
  engine.recordReportedUsage(ses.id, { contextUsed: 0, contextWindow: 0.4 });
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated');

  // A report holds only for the session as it was: a lost CLI session, a rotation, another model each drop it.
  engine.recordReportedUsage(ses.id, { contextUsed: 10_000, contextWindow: 200_000 });
  store.updateSession(ses.id, { externalSessionId: 'cli-1' });
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated', 'reported for another CLI session');
  engine.recordReportedUsage(ses.id, { contextUsed: 10_000, contextWindow: 200_000 });
  assert.equal(engine.snapshot(ses.id).usageSource, 'reported');
  engine.rotateHandoff(ses.id);
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated', 'a new epoch has reported nothing yet');
  engine.recordReportedUsage(ses.id, { contextUsed: 10_000, contextWindow: 200_000 });
  engine.ensureSession({ ...base, model: 'opus' });
  assert.equal(engine.snapshot(ses.id).usageSource, 'estimated', 'another model');
});
