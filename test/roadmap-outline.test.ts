// The sidebar's roadmap outline: explicit expansion rules (docs/DESIGN.md → Roadmap outline).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentPhaseId, outlineRows, togglePhase } from '../web/src/roadmapOutline.ts';
import type { RoadmapNode, RoadmapStatus } from '../web/src/types.ts';

let n = 0;
const node = (level: RoadmapNode['level'], status: RoadmapStatus, children: RoadmapNode[] = []): RoadmapNode => ({
  id: `${level}${++n}`, projectId: 'p', parentId: null, level, title: `${level} ${n}`, summary: '', position: n, status, acceptance: [], dependsOn: [], links: [],
  createdBy: 'owner', createdInDiscussion: null, createdAt: '', updatedAt: '', deletedAt: null, hasUi: false, needsTechDesign: false,
  effectiveStatus: status, stage: 'plan', derived: children.length > 0, progress: { done: 0, total: 1 }, children,
});

test('the current phase is the first one neither done nor dropped; it opens by default', () => {
  const step = node('step', 'ready');
  const tree = [
    node('phase', 'done', [node('feature', 'done')]),
    node('phase', 'dropped'),
    node('phase', 'in_progress', [node('feature', 'in_progress', [node('subfeature', 'ready', [step])]), node('feature', 'planned')]),
    node('phase', 'planned', [node('feature', 'planned')]),
  ];
  assert.equal(currentPhaseId(tree), tree[2].id);
  const rows = outlineRows(tree, { open: [], closed: [] });
  assert.deepEqual(rows.map(r => `${r.level}:${r.expanded ? 'open' : 'shut'}`),
    ['phase:shut', 'phase:shut', 'phase:open', 'feature:shut', 'feature:shut', 'phase:shut'], 'only the current phase shows features; steps never appear');
  assert.equal(rows[1].expandable, false, 'a phase with no features cannot expand');
});

test('the owner\'s choice wins over the default, in both directions', () => {
  const tree = [node('phase', 'done', [node('feature', 'done')]), node('phase', 'planned', [node('feature', 'planned')])];
  const cur = tree[1].id;
  let prefs = togglePhase({ open: [], closed: [] }, cur, true);
  assert.deepEqual(prefs, { open: [], closed: [cur] });
  assert.equal(outlineRows(tree, prefs).filter(r => r.level === 'feature').length, 0, 'closing the current phase sticks');
  prefs = togglePhase(prefs, tree[0].id, false);
  assert.deepEqual(outlineRows(tree, prefs).map(r => r.level), ['phase', 'feature', 'phase'], 'opening a finished phase sticks');
  prefs = togglePhase(prefs, cur, false);
  assert.deepEqual(prefs, { open: [tree[0].id, cur], closed: [] });
});

test('unseen changes mark the row that holds them, at any depth', () => {
  const step = node('step', 'ready');
  const feature = node('feature', 'planned', [node('subfeature', 'planned', [step])]);
  const tree = [node('phase', 'planned', [feature])];
  const rows = outlineRows(tree, { open: [], closed: [] }, new Set([step.id]));
  assert.deepEqual(rows.map(r => r.changed), [true, true]);
});

test('a discussion\'s Roadmap tab reads only that discussion\'s events (the explicit ?discussion= filter)', async () => {
  const fs = await import('node:fs');
  const api = fs.readFileSync(new URL('../web/src/api.ts', import.meta.url), 'utf8');
  assert.match(api, /roadmap\/events\?discussion=\$\{encodeURIComponent\(discussionId\)\}/);
  const tab = fs.readFileSync(new URL('../web/src/components/Roadmap.tsx', import.meta.url), 'utf8');
  assert.match(tab, /api\.roadmapEventsForDiscussion\(pid, did\)/);
  assert.match(tab, /n\.createdInDiscussion === did/);
});
