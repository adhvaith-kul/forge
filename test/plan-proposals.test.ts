// Plan's "Proposed changes" (docs/DESIGN.md → Plan): each pending roadmap proposal reads as one line written from its tool
// and arguments by a fixed rule per tool; the web's tool list is the server's; Plan lists them with Accept and Reject.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROADMAP_WRITE_TOOLS as SERVER_TOOLS } from '../server/core/roadmapProposals.ts';
import { ROADMAP_WRITE_TOOLS, proposalLine, type RoadmapWriteTool } from '../web/src/roadmapProposals.ts';

const titles: Record<string, string> = { f1: 'Scoring', s1: 'Score at submission', s2: 'Re-score job' };
const names = { item: (id: string) => titles[id], doc: (id: string) => (id === 'd1' ? 'Assessment engine spec' : undefined) };
const line = (tool: RoadmapWriteTool, args: Record<string, unknown>) => proposalLine({ tool, args }, names);

test('the web lists the same roadmap write tools as the server', () => {
  assert.deepEqual([...ROADMAP_WRITE_TOOLS], [...SERVER_TOOLS]);
});

test('one readable line per tool, from its arguments only', () => {
  assert.equal(line('roadmap_add_item', { level: 'step', parent_id: 'f1', title: 'Partial credit', reason: 'x' }), 'Add step ‘Partial credit’ under ‘Scoring’');
  assert.equal(line('roadmap_add_item', { level: 'phase', title: 'Analytics' }), 'Add phase ‘Analytics’');
  assert.equal(line('roadmap_update_item', { item_id: 's1', title: 'Score on submit', has_ui: true, acceptance: ['a'] }),
    'Edit ‘Score at submission’: rename to ‘Score on submit’; mark as having a UI; edit the acceptance criteria');
  assert.equal(line('roadmap_update_item', { item_id: 's1', needs_tech_design: false }), 'Edit ‘Score at submission’: mark as not needing a technical design');
  assert.equal(line('roadmap_move_item', { item_id: 's2', after_id: 'start' }), 'Move ‘Re-score job’ to the top');
  assert.equal(line('roadmap_move_item', { item_id: 's2', new_parent_id: 'f1', after_id: 's1' }), 'Move ‘Re-score job’ under ‘Scoring’, after ‘Score at submission’');
  assert.equal(line('roadmap_move_item', { item_id: 's2' }), 'Move ‘Re-score job’ to the end');
  assert.equal(line('roadmap_set_status', { item_id: 's1', status: 'specified' }), 'Set ‘Score at submission’ to Specified');
  assert.equal(line('roadmap_link', { item_id: 's1', type: 'spec', ref: 'd1', section: 'Scoring' }), 'Link ‘Score at submission’ to the spec ‘Assessment engine spec’ › Scoring');
  assert.equal(line('roadmap_delete_item', { item_id: 's2' }), 'Delete ‘Re-score job’');
  assert.equal(line('roadmap_delete_item', { item_id: 'gone' }), 'Delete ‘gone’', 'an item no longer in the tree shows its id');
});

test('Plan shows the proposals with Accept and a Reject that needs a reason; they reload with the roadmap', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
  const plan = fs.readFileSync(path.join(root, 'components', 'Plan.tsx'), 'utf8');
  assert.match(plan, /Proposed changes · \{proposals\.length\}/);
  assert.match(plan, /api\.acceptRoadmapProposal\(p\.id\)/);
  assert.match(plan, /disabled=\{!reason\.trim\(\)\}>Reject</);
  assert.match(fs.readFileSync(path.join(root, 'store.ts'), 'utf8'), /roadmapProposals: proposals\.proposals/);
});
