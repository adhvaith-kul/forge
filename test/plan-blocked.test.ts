// Plan shows the steps Build stopped on (docs/DESIGN.md → Plan; docs/ORCHESTRATOR.md §2.2a): the row's amber "Blocked"
// marker with the reason in its tooltip, the details' Blocked section (reason, since, ticket and message links, the
// resolution), and the header chip's count — all from the item's explicit `blocked` marker and explicit question ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCK_OPTION_LABELS as SERVER_LABELS, BLOCK_REASONS, BLOCK_RESOLUTIONS as SERVER_RESOLUTIONS } from '../server/core/roadmap.ts';
import { BLOCK_RESOLUTIONS } from '../web/src/types.ts';
import type { InboxItem, RoadmapBlocked, RoadmapNode } from '../web/src/types.ts';
import {
  BLOCK_NEEDS, BLOCK_OPTION_LABELS, BLOCK_REASON_LABEL, TARGET_ROOM, blockInboxItem, cleanCriteria, blockQuestionIds, blockReasonText, blockedSteps, blockedTip,
} from '../web/src/planBlocked.ts';
import { planChip } from '../web/src/outputChips.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
const block = (b: Partial<RoadmapBlocked>): RoadmapBlocked => ({ reason: 'escalated', since: '2026-11-01T10:00:00Z', ticketId: 't1', questionId: null, messageId: null, detail: '', ...b });
const node = (title: string, blocked: RoadmapBlocked | null, children: RoadmapNode[] = []) =>
  ({ id: title, title, blocked, children, acceptance: [] } as unknown as RoadmapNode);

test('the options and reasons match the server\'s tables (same order: a blocking question\'s option index picks the resolution)', () => {
  assert.deepEqual([...BLOCK_RESOLUTIONS], [...SERVER_RESOLUTIONS]);
  assert.deepEqual(BLOCK_OPTION_LABELS, SERVER_LABELS);
  assert.deepEqual(Object.keys(BLOCK_NEEDS).sort(), [...SERVER_RESOLUTIONS].sort());
  assert.deepEqual(Object.keys(BLOCK_REASON_LABEL).sort(), [...BLOCK_REASONS].sort());
});

test('the row marker: the reason and what clears it, from explicit fields; a spec issue names its document kind', () => {
  assert.equal(blockReasonText(block({ reason: 'attempts_failed' })), 'Its ticket failed twice');
  assert.equal(blockReasonText(block({ reason: 'spec_issue', target: 'tech' })), 'The CTO raised an issue with its technical design');
  assert.equal(blockedTip(block({ reason: 'escalated', questionId: 'q1' })),
    'Blocked: The CTO escalated its ticket. Waits for you: answer its question in its details or the Inbox.');
  assert.equal(blockedTip(block({ reason: 'cancelled' })), 'Blocked: Its ticket was cancelled. Waits for you: choose how to go on in its details.');
  // Plan renders it in place of the status word, amber (state colour), with the item's status in the tooltip.
  const plan = read('components/Plan.tsx');
  assert.match(plan, /\{n\.blocked \? <BlockedWord b=\{n\.blocked\} status=\{s\} \/> : <StatusWord level=\{n\.level\} status=\{s\} \/>\}/);
  assert.match(plan, /function BlockedWord[^]*?className="pl-status is-blocked" role="img" aria-label=\{tip\} data-tip=\{tip\}[^]*?Blocked<\/span>/);
  assert.match(read('styles/plan.css'), /\.pl-status\.is-blocked \{ color: var\(--draft\);/);
});

test('linked questions: every id, the first first; the Inbox item is found by its explicit question id', () => {
  assert.deepEqual(blockQuestionIds(block({ questionId: 'q1', questionIds: ['q1', 'q2'] })), ['q1', 'q2']);
  assert.deepEqual(blockQuestionIds(block({ questionId: 'q0', questionIds: ['q2'] })), ['q0', 'q2'], 'older markers carry only questionId');
  assert.deepEqual(blockQuestionIds(block({})), []);
  const items = [
    { id: 'cto_question:q9', kind: 'cto_question', questionId: 'q9', stage: 'build' },
    { id: 'cto_question:q2', kind: 'cto_question', questionId: 'q2', stage: 'build' },
  ] as unknown as InboxItem[];
  assert.equal(blockInboxItem(block({ questionId: 'q1', questionIds: ['q1', 'q2'] }), items)?.id, 'cto_question:q2');
  assert.equal(blockInboxItem(block({ questionId: 'q1' }), items), undefined);
  assert.equal(blockInboxItem(block({ questionId: 'q1' }), undefined), undefined);
});

test('the details\' Blocked section: reason, since, ticket and message links; the one answer form — a linked question\'s card inline, otherwise the same form resolves here', () => {
  const plan = read('components/Plan.tsx');
  assert.match(plan, /\{leaf && n\.blocked && <BlockedSection node=\{n\} b=\{n\.blocked\} ticket=\{ticket\} onTab=\{onTab\} \/>\}/);
  const section = plan.slice(plan.indexOf('function BlockedSection'), plan.indexOf('function openInboxItem'));
  assert.match(section, /<section className="pl-section" aria-label="Blocked">/);
  assert.match(section, /since \{timeLabel\(b\.since\)\}/);
  assert.match(section, /\{blockReasonText\(b\)\}/);
  assert.match(section, /b\.ticketId && <li><LinkButton onClick=\{\(\) => openTicket\(b\.ticketId\)\}>/);
  assert.match(section, /b\.messageId && <li><LinkButton onClick=\{\(\) => void attempt\(\(\) => openMessage\(b\.messageId!\)\)\}>/);
  assert.match(section, /<DocLink type=\{b\.target\} docId=\{b\.documentId\}/);
  // A linked question: the Inbox's own card (QuestionCard), answered inline; only when the Inbox has not loaded it, a button opens it there.
  assert.match(section, /\{!asked \? <ResolveForm node=\{n\} \/>\s*: question\?\.kind === 'cto_question'\s*\? <QuestionCard key=\{question\.questionId\} q=\{asQuestion\(question\)\}/);
  assert.match(section, /<Button size="sm" onClick=\{\(\) => openInboxItem\(question\)\}>Answer in the Inbox<\/Button>/);
  assert.match(read('components/Inbox.tsx'), /<QuestionCard q=\{asQuestion\(item\)\}/);
  const open = plan.slice(plan.indexOf('function openInboxItem'), plan.indexOf('function ResolveForm'));
  assert.match(open, /openInbox\(item\?\.stage \?\? 'all'\)/);
  assert.match(open, /\[data-inbox-row="\$\{CSS\.escape\(item\.id\)\}"\]/);
  // Without a question: the same form (BlockAnswer.tsx useBlockAnswer) without the card → resolve-block.
  const form = plan.slice(plan.indexOf('function ResolveForm'));
  assert.match(form, /useBlockAnswer\(\{ acceptance: n\.acceptance, target: n\.blocked\?\.target \?\? null \}\)/);
  assert.match(form, /<DecisionForm \{\.\.\.answer\.form\} legend="How should Build go on\?" answerLabel="Resolve" onAnswer=\{resolve\} \/>/);
  assert.match(form, /api\.resolveRoadmapBlock\(n\.id, \{ resolution, text: note \|\| undefined, acceptance: answer\.acceptance\(option\) \}\)/);
  assert.match(read('components/build/Cto.tsx'), /useBlockAnswer\(block \?\? \{ acceptance: \[\] \}, q\.options\)/);
  // The one form: Clarify needs the text, Relax at least one criterion (prefilled, editable rows).
  const shared = read('components/BlockAnswer.tsx');
  assert.match(shared, /if \(r === 'clarify' && !note\) return 'Write your clarification below\.';/);
  assert.match(shared, /if \(r === 'relax' && !cleanCriteria\(criteria\)\.length\) return 'Keep at least one acceptance criterion\.';/);
  assert.deepEqual(cleanCriteria([' Rows are appended ', '', '  Fix-ups add a correction row']), ['Rows are appended', 'Fix-ups add a correction row']);
  assert.match(read('api.ts'), /'POST', `\/roadmap\/items\/\$\{id\}\/resolve-block`/);
  // A blocked Ready step goes back only through its resolution.
  assert.match(plan, /\{!n\.blocked && <Button size="sm" onClick=\{\(\) => void set\(back\)\}/);
});

test('the header chip counts the blocked steps (leaves with a marker), amber: "Roadmap · 1 blocked ●"', () => {
  const tree = [node('Phase', null, [node('a', block({})), node('b', null), node('Feature', null, [node('c', block({ reason: 'cancelled' }))])])];
  assert.deepEqual(blockedSteps(tree).map(n => n.title), ['a', 'c']);
  assert.equal(planChip('roadmap', 2, null, 1).text, 'Roadmap · 1 blocked');
  assert.equal(planChip('roadmap', 2, null, 1).tone, 'draft', 'amber: it waits for you');
  assert.equal(planChip('roadmap', 2, null, 0).text, 'Roadmap · 2 to mark Ready', 'none blocked: as before');
  assert.match(read('components/Plan.tsx'), /const chip = planChip\(view, toMark, tech, blocked\);/);
  // The sidebar's Plan fact counts the same thing (server: leaves with a block marker); the wider view has its own name.
  assert.match(fs.readFileSync(path.join(web, '..', '..', 'server', 'http', 'api-stage-summary.ts'), 'utf8'), /blocked: leaves\.filter\(l => l\.blocked\)\.length,/);
  assert.match(read('components/Plan.tsx'), /blocked: 'Held up'/);
});

test('the Clarify hint names the chat that owns the document, never a "room" (docs/COPY.md)', () => {
  assert.deepEqual(TARGET_ROOM, { spec: 'the Product chat', design: 'the Design chat', tech: 'the Engineering chat' });
  assert.match(BLOCK_NEEDS.clarify(TARGET_ROOM.spec), /It goes to the Product chat to update the document/);
});
