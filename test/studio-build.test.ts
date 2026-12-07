import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuildOrchestrator } from '#build';
import { ContextEngine } from '#context';
import { execBin, initRepo } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry } from '#runtime';
import { openDatabase, Store } from '#store';
import { StudioService } from '#studio';

test('Full lifecycle: Studio Deepen → Axiomatic Challenge → Plan → Build → Diffmap → Review → Inbox Merge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-v2-e2e-'));
  try {
    await initRepo(tmp, 'main');
    await execBin('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    await execBin('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, 'index.js'), 'export const v = 1;\n');
    await execBin('git', ['add', '-A'], { cwd: tmp });
    await execBin('git', ['commit', '-m', 'init'], { cwd: tmp });

    const store = new Store(openDatabase(':memory:'));
    const context = new ContextEngine(store);
    const offline = new DefaultRuntimeRegistry();
    // The offline worker writes nothing; this one adds the export, so the run has a change to verify and review.
    const runtime: RuntimeRegistry = {
      detectProviders: (k) => offline.detectProviders(k),
      familyOf: (p) => offline.familyOf(p),
      tierOf: (p) => offline.tierOf(p),
      runTurn: async (req) => {
        if (req.permissionPolicy === 'workspace_write') fs.writeFileSync(path.join(req.cwd!, 'export.js'), 'export const exportJson = (data) => JSON.stringify(data);\n');
        return offline.runTurn(req);
      },
    };
    const studio = new StudioService({ store, runtime, context });
    const build = new BuildOrchestrator({ store, runtime, context });

    const project = store.createProject({
      name: 'E2E App',
      repoPath: tmp,
      settings: { checkCommands: ['node -e "process.exit(0)"'] },
    });

    // 1. Studio: Create Initiative, Deepen, Challenge, Approve
    const ini = studio.createInitiative({
      projectId: project.id,
      title: 'Add export command',
      intent: 'Export project data cleanly to JSON without external dependencies.',
    });

    const chat = await studio.sendMessage({ initiativeId: ini.id, text: '@pm @architect How should we structure this?' });
    assert.equal(chat.replies.length, 2);

    const deepened = await studio.runDeepenPass(ini.id);
    assert.ok(deepened.analysis.externalOracle.length > 10);

    const challenged = await studio.runChallengePass(ini.id);
    assert.equal(challenged.report.matrixType, 'lower_triangular');
    assert.ok(challenged.report.axiomaticMatrix.length >= 2);

    const approved = studio.approveInitiative(ini.id, store.getInitiative(ini.id)!.planRevision);
    assert.equal(approved.initiative.status, 'approved');
    assert.equal(approved.tasks.length, 1);

    // 2. Build: Run Task → Verify → Visual Diffmap → Cross-Model Review → Sacred Inbox Sign-off
    const taskId = approved.tasks[0]!.id;
    const built = await build.runTask(taskId);
    assert.equal(built.status, 'pr_open');
    assert.ok(built.diffmap?.mermaidDiagram.includes('flowchart'));
    assert.equal(built.reviews.length, 1);
    assert.equal(built.reviews[0]!.verdict, 'approve');
    assert.equal(built.verifications.length, 1);
    assert.equal(built.verifications[0]!.passed, true);

    // 3. Sacred Inbox should contain the Sign-off item; resolving with 'merge' merges task & updates map.md
    const openInbox = store.listInbox(project.id);
    const signoff = openInbox.find((i) => i.kind === 'signoff' && i.entityId === taskId);
    assert.ok(signoff, 'Expected signoff item in Sacred Inbox');

    await build.resolveInbox(signoff.id, { chosenOption: 'merge', headSha: built.headSha });
    const mergedTask = store.getTask(taskId)!;
    assert.equal(mergedTask.status, 'merged');
    assert.equal(mergedTask.worktreePath, null);

    // Verify compiled Codebase Map was synced to .assembly-line/map.md
    const mapPath = path.join(tmp, '.assembly-line', 'map.md');
    assert.equal(fs.existsSync(mapPath), true);
    assert.ok(fs.readFileSync(mapPath, 'utf8').includes('Add export command'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
