// The setup checklist (C2; server/http/api-stage-summary.ts setup, migration 33; Sidebar.tsx SetupCard): four steps whose
// done states are explicit records — an approved spec, an approved design, a roadmap step Ready or past it, Work mode on —
// dismissable per project server-side, and gone for good once all four are done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootRooms } from './app-helpers.ts';

const quiet = async () => ({ text: 'ok' });
const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');

test('setup: each step is done from its explicit record; all four done once → gone for good', async () => {
  const t = await bootRooms(quiet);
  try {
    const setup = async () => (await t.api(`/projects/${t.project.id}/stages`)).body.setup;
    await t.api(`/projects/${t.project.id}/work-mode`, { method: 'POST', body: { on: false } });
    assert.deepEqual(await setup(), { spec: false, design: false, ready: false, work: false, dismissed: false });

    const approved = (kind: string, room: any) => {
      const doc = t.app.artifacts.create({ projectId: t.project.id, groupId: room.group.id, title: kind, content: `# ${kind}\n`, authorKind: 'agent' });
      t.app.db.prepare('UPDATE artifacts SET kind=? WHERE id=?').run(kind, doc.artifact.id);
      return doc;
    };
    const spec = approved('spec', await t.room('define'));
    assert.equal((await setup()).spec, false, 'a draft is not approved');
    await t.api(`/documents/${spec.artifact.id}/versions/${spec.version.id}/approve`, { method: 'POST' });
    assert.equal((await setup()).spec, true);

    const design = approved('design', await t.room('design'));
    t.app.db.prepare('UPDATE artifacts SET approved_version_id=head_version_id WHERE id=?').run(design.artifact.id);
    assert.equal((await setup()).design, true);

    const step = t.app.roadmap.add(t.project.id, { kind: 'owner' }, { level: 'phase', title: 'First release' });
    assert.equal((await setup()).ready, false, 'planned is not Ready');
    t.app.db.prepare("UPDATE roadmap_items SET status='in_progress' WHERE id=?").run(step.id);
    assert.equal((await setup()).ready, true, 'past Ready counts');

    assert.equal((await setup()).dismissed, false);
    await t.api(`/projects/${t.project.id}/work-mode`, { method: 'POST', body: { on: true } });
    assert.deepEqual(await setup(), { spec: true, design: true, ready: true, work: true, dismissed: true }, 'all four: recorded as gone');
    await t.api(`/projects/${t.project.id}/work-mode`, { method: 'POST', body: { on: false } });
    assert.equal((await setup()).dismissed, true, 'turning Work mode off later does not bring it back');
  } finally { await t.close(); }
});

test('setup: × dismisses it for this project only, server-side', async () => {
  const t = await bootRooms(quiet);
  try {
    const other = (await t.api('/projects', { method: 'POST', body: { name: 'Billing' } })).body;
    const res = await t.api(`/projects/${t.project.id}/setup/dismiss`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.setup.dismissed, true);
    assert.equal((await t.api(`/projects/${t.project.id}/stages`)).body.setup.dismissed, true);
    assert.equal((await t.api(`/projects/${other.id}/stages`)).body.setup.dismissed, false);
    assert.equal((await t.api('/projects/p_nope/setup/dismiss', { method: 'POST' })).status, 404);
  } finally { await t.close(); }
});

test('sidebar: the checklist sits first, on the sidebar\'s grid, links each step to its page, and leaves the rail', () => {
  const sidebar = fs.readFileSync(path.join(web, 'components', 'Sidebar.tsx'), 'utf8');
  assert.match(sidebar, /<SetupCard \/>\n\s*<div className="nav-top">/);
  assert.match(sidebar, /'Approve the spec', open: \(\) => openStage\('define'\)/);
  assert.match(sidebar, /'Approve the design', open: \(\) => openStage\('design'\)/);
  assert.match(sidebar, /'Mark steps Ready', open: \(\) => openRoadmapView\(\)/);
  assert.match(sidebar, /'Turn on Work mode', open: \(\) => openBuild\('tickets'\)/);
  assert.match(sidebar, /if \(!setup \|\| setup\.dismissed\) return null;/);
  assert.match(sidebar, /className=\{cx\('nav-row', 'setup-row'/, 'rows are the sidebar\'s own rows');
  const css = fs.readFileSync(path.join(web, 'styles', 'shell.css'), 'utf8');
  assert.match(css, /\.app\.sidebar-rail \.sidebar:not\(:hover\):not\(:focus-within\) \.setup \{ display: none; \}/);
  // New project still has no description field (the owner declined it).
  assert.doesNotMatch(fs.readFileSync(path.join(web, 'components', 'Dialogs.tsx'), 'utf8').split('export function CreateProjectDialog')[1].split('\nexport ')[0], /[Dd]escription/);
});
