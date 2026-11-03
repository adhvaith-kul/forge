// A room's page header and its first view (docs/DESIGN.md → PageHeader, RoomConversation): the chapter switcher, the
// chapter actions as icon buttons (unavailable ones say why; folded into ⋯ by a fixed page width), the agents' avatar
// stack and popover, the intro card's agent rows, and that the owner can no longer create documents by hand. Pure parts
// are run; the components are .tsx (not loadable by node --test), so their structure is checked in the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chapterActionReason, switcherRows } from '../web/src/chapters.ts';
import { HEADER_FOLD, chapterActionsFolded } from '../web/src/layout.ts';
import { replyBehaviour } from '../web/src/lib.ts';
import { Archive, ListChecks } from 'lucide-react';
import { CODICON, LUCIDE } from '../web/src/ui/icons.ts';
import type { ChapterView } from '../web/src/types.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
const room = read('components/RoomConversation.tsx');
const between = (src: string, a: string, b: string) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));

const ch = (o: Partial<ChapterView>): ChapterView => ({
  id: 'c', n: 1, title: '', state: 'closed', summary: '', proposedTitle: null, proposedSummary: null, createdAt: '2026-10-29T09:00:00',
  closedAt: '2026-10-30T09:00:00', messageCount: 4, documents: [], decisions: 0, knowledge: 0, roadmapChanges: 0, proposalError: null, ...o,
});

test('chapter switcher: the open chapter checked first, then the filed ones newest first with their closed date or "to confirm"', () => {
  const chapters = [
    ch({ id: 'a', n: 1, title: 'Scope', closedAt: '2026-10-26T10:00:00' }),
    ch({ id: 'b', n: 2, title: 'Scoring', closedAt: '2026-10-28T10:00:00' }),
    ch({ id: 'c', n: 3, state: 'proposed', proposedTitle: 'Billing', closedAt: '2026-10-30T10:00:00' }),
    ch({ id: 'd', n: 4, state: 'open', closedAt: null }),
  ];
  assert.deepEqual(switcherRows(chapters, 'd'), [
    { id: 'd', group: 'Current', title: 'Chapter 4', detail: 'open', checked: true },
    { id: 'c', group: 'Past chapters', title: 'Billing', detail: 'to confirm', checked: false },
    { id: 'b', group: 'Past chapters', title: 'Scoring', detail: '28 Oct', checked: false },
    { id: 'a', group: 'Past chapters', title: 'Scope', detail: '26 Oct', checked: false },
  ]);
  // A filed chapter that is shown is the checked one; a room with one chapter lists only it.
  assert.deepEqual(switcherRows(chapters, 'b').filter(r => r.checked).map(r => r.id), ['b']);
  assert.deepEqual(switcherRows([ch({ id: 'x', state: 'open', title: 'Kickoff' })], 'x'), [{ id: 'x', group: 'Current', title: 'Kickoff', detail: 'open', checked: true }]);
});

test('chapter actions: unavailable with an explicit reason (closed, or no messages yet); a message from you or an agent enables them', () => {
  const msgs = (...kinds: string[]) => kinds.map(authorKind => ({ authorKind }));
  assert.equal(chapterActionReason({ ended: false, state: 'open', messages: [] }), 'This chapter has no messages yet');
  assert.equal(chapterActionReason({ ended: false, state: 'open', messages: msgs('system') }), 'This chapter has no messages yet');
  assert.equal(chapterActionReason({ ended: false, state: 'open', messages: msgs('system', 'owner') }), null);
  assert.equal(chapterActionReason({ ended: false, state: 'open', messages: msgs('agent') }), null);
  assert.equal(chapterActionReason({ ended: true, state: 'open', messages: msgs('owner') }), 'This chapter is closed');
  for (const state of ['closing', 'proposed', 'closed'] as const) assert.equal(chapterActionReason({ ended: false, state, messages: msgs('owner') }), 'This chapter is closed');
});

test('chapter actions are the header\'s icon buttons: name, description and shortcut in the tip, aria-disabled with the reason when unavailable', () => {
  assert.equal(LUCIDE.wrapUp, ListChecks);
  assert.equal(LUCIDE.closeChapter, Archive);
  assert.equal(CODICON.wrapUp, 'checklist');
  assert.equal(CODICON.closeChapter, 'archive');
  const actions = between(room, 'export function useChapterActions', 'export function ChapterCrumb');
  assert.match(actions, /label: 'Wrap up', desc: '[^']+', reason, run: openWrapUp/);
  assert.match(actions, /label: 'Close chapter', desc: '[^']+', keys: keysOf\('room\.newTopic'\), reason/);
  assert.match(actions, /const actionTip = \(a: ChapterAction\) => `\$\{a\.label\}\$\{a\.keys \? ` · \$\{a\.keys\}` : ''\}\\n\$\{a\.reason \?\? a\.desc\}`/);
  assert.match(actions, /<IconButton icon="wrapUp" label=\{actions\.wrap\.label\} tip=\{actionTip\(actions\.wrap\)\} unavailable=\{!!actions\.wrap\.reason\}/);
  assert.match(actions, /<IconButton icon="closeChapter" label=\{actions\.close\.label\} tip=\{actionTip\(actions\.close\)\} unavailable=\{!!actions\.close\.reason\}/);
  // Folded into ⋯: the same actions as menu items, disabled with the reason as their description.
  assert.match(actions, /<MenuItem key=\{a\.label\} onSelect=\{a\.run\} disabled=\{!!a\.reason\} secondary=\{a\.keys\} description=\{a\.reason \?\? a\.desc\}>/);
  // IconButton's unavailable state: aria-disabled (still focusable, so the reason is reachable), and clicking does nothing.
  const btn = read('ui/Button.tsx');
  assert.match(btn, /aria-disabled=\{unavailable \|\| undefined\}/);
  assert.match(btn, /onClick=\{unavailable \? undefined : onClick\}/);
  assert.match(read('ui/ui.css'), /\.icon-btn:disabled, \.icon-btn\[aria-disabled="true"\] \{ opacity: \.4; \}/);
});

test('the header folds the chapter actions into ⋯ below a fixed 900px page width (where the breadcrumb\'s object hides)', () => {
  assert.equal(HEADER_FOLD, 900);
  assert.equal(chapterActionsFolded(0), false, 'not measured yet: the buttons show');
  assert.equal(chapterActionsFolded(899), true);
  assert.equal(chapterActionsFolded(900), false);
  assert.equal(chapterActionsFolded(1152), false);
  for (const f of ['components/Chat.tsx', 'components/design/DesignRoom.tsx']) {
    const src = read(f);
    assert.match(src, /const folded = chapterActionsFolded\(headW\)/, f);
    assert.match(src, /<RoomParticipants onSettings=\{actions\.onSettings\} \/>\{!folded && <ChapterActions \/>\}/, f);
    assert.match(src, /roomMenuItems\(\{ onBriefing: actions\.onBriefing, onSettings: \(\) => actions\.onSettings\(\), chapterActions: folded \}\)/, f);
  }
  assert.match(read('styles/shell.css'), /@container page \(max-width: 899px\) \{ \.crumb-object \{ display: none; \}/);
});

test('the agents\' avatar stack (Slack\'s members button): up to three overlapping marks and the count; its popover lists the rows and Manage agents…', () => {
  const menu = between(room, 'function ParticipantsMenu', 'function ParticipantsPanel');
  assert.match(room, /const PEOPLE_SHOWN = 3;/);
  assert.match(menu, /<span className="people-stack" aria-hidden="true">\s*\{ordered\.slice\(0, PEOPLE_SHOWN\)/);
  assert.match(menu, /<span className="people-count" aria-hidden="true">\{people\.length\}<\/span>/);
  assert.match(menu, /aria-label=\{`Agents: \$\{names\}`\}/);
  assert.doesNotMatch(menu, /Twisty|people-more/, 'no chevron, no "+n": the count says how many');
  const css = read('styles/app.css');
  assert.match(css, /\.people-stack > \.people-avatar \+ \.people-avatar \{ margin-left: -4px; \}/);
  assert.match(css, /\.people-stack \.role-mark \{ box-shadow: 0 0 0 2px var\(--canvas\); \}/);
  const panel = between(room, 'function ParticipantsPanel', 'const joinList');
  assert.match(panel, /<AgentRow p=\{x\} lead=\{x\.id === leadId\} d=\{d\} state=\{states\[x\.id\]\} \/>/);
  // The existing management flows: a row opens that agent's model settings (with Edit role…), Manage agents… opens Chat settings.
  assert.match(panel, /onClick=\{\(\) => setSelected\(x\.id\)\}/);
  assert.match(panel, /<ParticipantPopover /);
  assert.match(panel, /<Button size="sm" onClick=\{onManage\}[^>]*>Manage agents…<\/Button>/);
  assert.match(menu, /onManage=\{\(\) => \{ close\(\); onSettings\(\); \}\}/);
});

test('the intro card lists each agent as a row: mark, name, Lead tag, role, model and how it replies (no run-on line)', () => {
  const row = between(room, 'function AgentRow', 'const leadFirst');
  assert.match(row, /<RoleMark p=\{p\} size=\{24\} \/>/);
  assert.match(row, /<span className="agent-row-name">\{p\.name\}<\/span>/);
  assert.match(row, /\{lead && <Tag [^>]*>Lead<\/Tag>\}/);
  assert.match(row, /<span className="agent-row-role">\{p\.roleTitle\}<\/span>/);
  assert.match(row, /\{providerLabel\(p\.provider\)\} · <ModelName provider=\{p\.provider\} id=\{model\} \/>/, "the model by its catalog name (raw id in the tooltip)");
  assert.match(row, /replyBehaviour\(d\.mode, d\.mode === 'settle' \? d\.settleCeiling : d\.autoLimit\)/);
  assert.equal(replyBehaviour('manual', 3), 'Replies when addressed');
  assert.equal(replyBehaviour('auto', 3), 'Replies when addressed and to other agents, up to 3 automatic replies');
  assert.equal(replyBehaviour('auto', 1), 'Replies when addressed and to other agents, up to 1 automatic reply');
  assert.equal(replyBehaviour('settle', 8), 'Replies when addressed and to other agents until they agree');
  // Define's card: the purpose, the spec line only when there is a spec, then the rows; the old line is gone.
  const spec = read('components/Spec.tsx');
  const welcome = spec.slice(spec.indexOf('export function DefineWelcome'));
  assert.match(welcome, /<AgentList people=\{room\.participants\.filter\(p => p\.active\)\} leadId=\{room\.leadId\} d=\{d\} \/>/);
  assert.match(welcome, /const state = !doc \? null/);
  assert.match(welcome, /\{state && <p className="define-welcome-spec">/);
  assert.doesNotMatch(welcome, /\(lead\)|modeLabel|className="hint"/);
  // The other rooms' card uses the same rows.
  assert.match(between(room, 'function Welcome', 'function ChapterDivider'), /<AgentList people=\{people\} leadId=\{room\?\.leadId \?\? null\} d=\{d\} \/>/);
});

test('documents are not created by hand: no New document in Spec or Documents, no create call in the web API; the empty state names the writer', () => {
  for (const f of ['components/Spec.tsx', 'components/Documents.tsx']) {
    const src = read(f);
    assert.doesNotMatch(src, /New document|createDocument|onNewDocument|setCreating|New document title/, f);
    assert.match(src, /, the lead agent, writes /, f);
  }
  assert.doesNotMatch(read('api.ts'), /createDocument|'POST', `\/projects\/\$\{projectId\}\/documents`/);
  // The Library's Sources upload is a separate path and stays.
  assert.match(read('api.ts'), /export (async )?function uploadSource\(projectId: string, file: File/);
});
