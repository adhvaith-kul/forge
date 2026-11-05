// Phase 3 — Outputs (docs/DESIGN.md → Outputs): one-row output bars with the stage's one strong action, the header's
// status chip, Design's Notes panel, ChatGPT's document scale, toasts clear of the message box, and saved preferences
// that the store reads while it initialises. Geometry (the 90px chrome budget, one-row bars, one strong button per
// rendered page state) is measured in the browser by scripts/check-layout.mjs; these tests pin the rules in code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPref, writePref } from '../web/src/prefs.ts';
import { designChip, planChip, specChip } from '../web/src/outputChips.ts';
import { CHAT_SPLIT, parseChatPref, shownView } from '../web/src/chatView.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');

test('saved preferences: read back as written, the pre-rename prefix as a fallback, defaults for missing or malformed values', () => {
  const store = new Map<string, string>();
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  try {
    assert.equal(readPref('view.plan', 'roadmap'), 'roadmap', 'nothing saved: the default');
    writePref('view.plan', 'tech');
    assert.equal(store.get('al.view.plan'), '"tech"');
    assert.equal(readPref('view.plan', 'roadmap'), 'tech');
    store.set('fo.design.zoom', '"actual"');
    assert.equal(readPref('design.zoom', 'fit'), 'actual', 'the legacy prefix still reads');
    store.set('al.design.notes', '{not json');
    assert.equal(readPref('design.notes', false), false, 'malformed: the default');
  } finally { g.localStorage = before; }
  assert.equal(readPref('view.plan', 'roadmap'), 'roadmap', 'no storage at all: the default');
});

test('the store reads saved preferences during initialisation (the helpers come from prefs.ts, never from later in store.ts)', () => {
  const store = read('store.ts');
  // Before: readPref lived below `let state = {…}`, whose initialiser called it; its PREFIX constant was still in the
  // temporal dead zone, the read threw, the catch swallowed it and every initial read returned its default.
  assert.match(store, /^import \{ readPref, writePref \} from '\.\/prefs\.ts';$/m);
  assert.doesNotMatch(store, /function readPref|const PREFIX\b|const LEGACY_PREFIX\b/);
  assert.match(store, /planView: readPref<string>\('view\.plan', 'roadmap'\)/);
  assert.match(store, /designView: readPref<string>\('view\.design', 'screens'\)/);
  assert.match(store, /sidebar: parseSidebar\(readPref<unknown>\('sidebar', null\)\)/);
  assert.doesNotMatch(read('prefs.ts'), /^import /m, 'prefs.ts imports nothing, so it is evaluated before the store');
});

test('status chips: the output\'s name and state from explicit fields; amber waits for you, green is approved, neutral facts have no dot', () => {
  assert.deepEqual(specChip({ headNumber: 4, approvedNumber: 2 }), { text: 'Spec v4 · Draft', tone: 'draft', tip: 'Version 2 is approved; v4 has changes since' });
  assert.deepEqual(specChip({ headNumber: 1, approvedNumber: null }), { text: 'Spec v1 · Draft', tone: 'draft', tip: 'Not approved yet' });
  assert.equal(specChip({ headNumber: 3, approvedNumber: 3 }).text, 'Spec v3 · Approved');
  assert.equal(specChip({ headNumber: 3, approvedNumber: 3 }).tone, 'approved');
  assert.equal(specChip(null).tone, null);
  const s = (state: 'approved' | 'changed' | 'new') => ({ state });
  assert.deepEqual(designChip({ headNumber: 2, approvedNumber: 2 }, [s('approved'), s('changed'), s('new'), s('new')]), { text: 'Design v2 · 3 screens to approve', tone: 'draft' });
  assert.equal(designChip({ headNumber: 2, approvedNumber: 2 }, [s('changed')]).text, 'Design v2 · 1 screen to approve');
  assert.deepEqual(designChip({ headNumber: 3, approvedNumber: 2 }, [s('approved')]), { text: 'Design v3 · Draft', tone: 'draft' });
  assert.deepEqual(designChip({ headNumber: 2, approvedNumber: 2 }, [s('approved')]), { text: 'Design v2 · Approved', tone: 'approved' });
  assert.equal(designChip(null, []).text, 'Design · none yet');
  assert.equal(planChip('roadmap', 2, null).text, 'Roadmap · 2 to mark Ready');
  assert.equal(planChip('roadmap', 2, null).tone, null, 'a neutral fact, like the sidebar\'s (G13)');
  assert.equal(planChip('roadmap', 0, null).text, 'Roadmap');
  assert.deepEqual(planChip('tech', 0, { headNumber: 2, approvedNumber: 1 }), { text: 'Technical design v2 · Draft', tone: 'draft' });
});

test('chat views are kept per project and stage; the old stage-wide key carries only its width; no output yet shows chat view', () => {
  const store = new Map<string, string>();
  const get = (k: string) => store.get(k) ?? null;
  assert.deepEqual(parseChatPref('p_a.define', get), { view: 'chat', share: CHAT_SPLIT.defaultShare }, 'nothing saved: chat view');
  store.set('al.chat.define', JSON.stringify({ view: 'output', share: 0.5 }));
  assert.deepEqual(parseChatPref('p_a.define', get), { view: 'chat', share: 0.5 }, 'the old key\'s view never carries into a project');
  store.set('al.chat.p_a.define', JSON.stringify({ view: 'split', share: 0.7 }));
  assert.deepEqual(parseChatPref('p_a.define', get), { view: 'split', share: 0.7 });
  assert.equal(parseChatPref('p_b.define', get).view, 'chat', 'another project keeps its own view');
  store.set('al.chat.p_c.plan', '{oops');
  assert.equal(parseChatPref('p_c.plan', get).view, 'chat', 'malformed: the default');
  assert.equal(shownView('split', true, true), 'split');
  assert.equal(shownView('split', false, true), 'output', 'under 1180px split shows as full view');
  assert.equal(shownView('output', true, false), 'chat', 'no output yet: chat view');
  // The stage bodies key their layouts by project and stage, and pass whether the output exists.
  assert.match(read('components/Chat.tsx'), /chatLayoutId\(pid, 'define'\)[^]*?hasOutput = useStore\(s => s\.docs\.length > 0\)/);
  assert.match(read('components/design/DesignRoom.tsx'), /chatLayoutId\(pid, 'design'\)[^]*?useChatView\(layoutId, !!doc\)/);
  assert.match(read('components/Plan.tsx'), /chatLayoutId\(pid, 'plan'\)/);
  assert.match(read('store.ts'), /revealOutput\(state\.activeProjectId, 'define'\)/);
});

test('the chip replaces the bare open icon in every room\'s header, only in chat view, and opens split', () => {
  const layout = read('ui/ChatLayout.tsx');
  assert.doesNotMatch(layout, /OpenOutputButton/);
  assert.match(layout, /export function OutputChip[^]*?if \(v\.shown !== 'chat'\) return null;[^]*?onClick=\{\(\) => v\.set\('split'\)\}/);
  assert.match(read('components/Chat.tsx'), /extra=\{<OutputChip id=\{id\} hasOutput=\{hasOutput\} \{\.\.\.chip\} \/>\}/);
  assert.match(read('components/Plan.tsx'), /extra=\{<OutputChip id=\{layoutId\} \{\.\.\.chip\} \/>\}/);
  assert.match(read('components/design/DesignRoom.tsx'), /actions=\{<><OutputChip id=\{layoutId\} hasOutput=\{!!doc\} \{\.\.\.chip\} \/>/);
  for (const f of ['components/Chat.tsx', 'components/Plan.tsx', 'components/design/DesignRoom.tsx']) assert.doesNotMatch(read(f), /OpenOutputButton/, f);
});

test('one strong action per page, in the output\'s bar: Approve vN, Approve design…, Mark Ready (decision 2, principle 1)', () => {
  const strong = /variant=(?:"primary"|"positive"|\{[^}]*'primary')/g;
  // Define: the only strong button of the spec is Approve vN, inside the OutputBar.
  const spec = read('components/Spec.tsx');
  const bar = spec.slice(spec.indexOf('<OutputBar>\n        {renaming'), spec.indexOf('</OutputBar>', spec.indexOf('<OutputBar>\n        {renaming')));
  assert.match(bar, /variant="positive"[^]*?>Approve v\{head\.number\}<\/Button>/);
  assert.doesNotMatch(spec, /spec-approve|spec-top|NeedsYouHere|spec-needs/, 'the spec pane\'s three rows are gone (G7)');
  // Design: Approve design… is in the output's bar, not the page header (G8); Send to Designer is secondary.
  const design = read('components/design/DesignRoom.tsx');
  assert.doesNotMatch(design, /primary=\{/);
  assert.equal((design.match(strong) ?? []).length, 1);
  assert.match(design.slice(design.indexOf('const bar = ('), design.indexOf('const notes =')), /variant="positive"[^]*?aria-label="Approve design…"[^]*?<span className="design-approve-full">Approve design…<\/span><span className="design-approve-short" aria-hidden="true">Approve…<\/span><\/Button>/);
  assert.equal((read('components/design/Notes.tsx').match(strong) ?? []).length, 0, 'Send to Designer is a secondary button');
  // Plan: Mark Ready in the selection bar, else in the item's details — never both strong at once.
  const plan = read('components/Plan.tsx');
  assert.match(plan, /<ItemDetails key=\{selected\} id=\{selected\} onTab=\{onTab\} strong=\{checked\.size === 0\} \/>/);
  assert.match(plan, /<Button variant=\{strong \? 'primary' : 'secondary'\}[^>]*>/);
  // The chapter's Confirm no longer competes with the stage's approval.
  assert.doesNotMatch(read('components/RoomConversation.tsx'), /variant="primary" onClick=\{\(\) => void confirmChapter/);
});

test('one-row output bars: the output fills the bar through OutputBar (a portal); Plan\'s filters fold by container width; G7', () => {
  const layout = read('ui/ChatLayout.tsx');
  assert.match(layout, /export function OutputBar\(\{ children \}[^]*?createPortal\(children, slot\)/);
  assert.match(layout, /<div className="cl-bar-main">\{outputBar\}<span className="cl-bar-slot" ref=\{setSlot\} \/>\{outputActions\}<\/div>/);
  // A document that is a stage's output puts its line (title, state, Edit, ⋯) in the bar too.
  assert.match(read('components/Documents.tsx'), /return useInOutput\(\) \? <OutputBar>/);
  const shell = read('styles/shell.css');
  assert.match(shell, /\.cl-output \{ grid-area: output; container: cl-out \/ inline-size; \}/);
  assert.match(shell, /\.cl-bar-slot \{ display: contents; \}/);
  const plan = read('components/Plan.tsx');
  assert.doesNotMatch(plan, /className="pl-toolbar|pl-keys/, 'no filter row under the bar; the key legend is in How to read this');
  assert.match(plan, /<OutputBar>[^]*?pl-views-inline[^]*?pl-views-select[^]*?<\/OutputBar>/);
  const css = read('styles/plan.css');
  // A14: the views are pills in split and full view alike, a select only under a 700px output (a fixed breakpoint);
  // under 900px Changed, Proposed changes and Add fold into one ⋯ menu so the pills keep their row.
  assert.match(css, /\.pl-views-inline \{ display: inline-flex; \}\n\.pl-views-select \{ display: none; \}/);
  assert.match(css, /@container cl-out \(max-width: 699px\) \{ \.pl-views-inline \{ display: none; \} \.pl-views-select \{ display: inline-flex; \} \}/);
  assert.match(css, /@container cl-out \(min-width: 900px\) \{ \.pl-more \{ display: none; \} \}/);
  assert.match(css, /@container cl-out \(max-width: 899px\) \{\n  \.cl-bar-slot > \.pl-wide \{ display: none; \}/);
  assert.match(plan, /<span className="pl-more">\s*<Menu label="Roadmap actions"[^]*?<MenuItemCheckbox checked=\{onlyChanged\}[^]*?<MenuItemCheckbox checked=\{showProposals\}[^]*?onSelect=\{\(\) => startAdd\(selected\)\}/);
  assert.equal((plan.match(/className="pl-wide"/g) ?? []).length, 3, 'Changed, Proposed changes and Add are the wide bar\'s buttons');
  assert.match(css, /min-height: var\(--row-lg\); \}/, 'table rows are 32px');
  assert.match(css, /@container output \(min-width: 900px\) \{ \.pl-split\.has-details \{ grid-template-columns: minmax\(0, 1fr\) 320px; \} \}/);
  // The chrome budget is measured in the browser.
  const check = fs.readFileSync(path.join(web, '..', '..', 'scripts', 'check-layout.mjs'), 'utf8');
  assert.match(check, /m\.outBody\.t > 90 \+ TOL/);
  assert.match(check, /m\.strong\.length > 1/);
});

test('Design: Notes are a panel beside the screens (Figma\'s comments), counted in the bar; the conversation has no Chat | Notes tabs (G10)', () => {
  const design = read('components/design/DesignRoom.tsx');
  assert.doesNotMatch(design, /design-column-tabs|columnTab|Chat or notes/);
  assert.match(design, /conversation=\{<RoomConversation onProviders=\{actions\.onProviders\} \/>\}/);
  assert.match(design, /className="design-notes-btn"[^]*?Notes<\/span>\{drafts > 0 && <span className="seg-count">\{drafts\}<\/span>\}/);
  const screens = read('components/design/Screens.tsx');
  assert.match(screens, /\{p\.notes && <aside className="design-notes-panel" aria-label="Notes">\{p\.notes\}<\/aside>\}/);
  assert.doesNotMatch(screens, /Open the design document|design-col-foot|design-toolbar is-sub/);
  assert.doesNotMatch(screens, /role="toolbar" aria-label="Board"/, 'the board has no toolbar row of its own: device and zoom are in the bar');
  const css = read('styles/design.css');
  assert.match(css, /\.design-screens\.has-list\.has-notes \{ grid-template-columns: 240px minmax\(0, 1fr\) var\(--panel-w, 320px\); \}/);
  assert.match(css, /@container output \(max-width: 719px\) \{[^}]*grid-template-columns: minmax\(0, 1fr\); \}\s*\.design-screens > \.design-col \{ display: none; \}/);
});

test('documents at ChatGPT\'s scale (16/26, h1 24/32, h2 20/28, h3 16/24, a 768px column); full view ends clear of the floating box', () => {
  const tokens = read('styles/tokens.css');
  assert.match(tokens, /--text-doc: calc\(16px \* var\(--fs\)\);\s+--lh-doc: calc\(26px/);
  assert.match(tokens, /--text-h1: calc\(24px \* var\(--fs\)\);\s+--lh-h1: calc\(32px/);
  assert.match(tokens, /--text-h2: calc\(20px \* var\(--fs\)\);\s+--lh-h2: calc\(28px/);
  assert.match(tokens, /--text-h3: calc\(16px \* var\(--fs\)\);\s+--lh-h3: calc\(24px/);
  assert.match(tokens, /--doc-w: 768px;/);
  assert.match(read('styles/shell.css'), /\.cl\.is-output\.is-prose \.cl-output-body :is\(\.spec-page, \.doc-scroll,[^)]*\) \{\s*padding-bottom: calc\(var\(--cl-foot, 0px\) \+ var\(--s-8\)\); \}/);
});

test('toasts never cover the message box: the stack sits 16px above its measured top (--toast-bottom)', () => {
  assert.match(read('ui/ui.css'), /\.toasts \{ position: fixed; right: var\(--s-4\); bottom: var\(--toast-bottom, var\(--s-4\)\);/);
  const layout = read('ui/ChatLayout.tsx');
  assert.match(layout, /docEl\.style\.setProperty\('--toast-bottom', `\$\{Math\.round\(window\.innerHeight - r\.top \+ 16\)\}px`\)/);
  assert.match(layout, /docEl\.style\.removeProperty\('--toast-bottom'\);\s*\};/, 'removed when the conversation leaves');
});

test('Design\'s screens list names the roadmap group as roadmap items, with each one\'s state from explicit fields (A15)', () => {
  const s = read('components/design/Screens.tsx');
  assert.match(s, /<ColumnSection title="Roadmap items with a UI" count=\{needs\.length \+ designed\.length\}/);
  assert.doesNotMatch(s, /title="Needs design"|title="Designed"/);
  assert.match(s, /const linked = i\.designDocuments\.includes\(documentId\);[^]*?\{linked \? 'Linked' : 'Not linked yet'\}/);
  assert.match(s, /<span className="design-col-meta">Designed<\/span>/);
});

test('A1: in full view prose floats the box over it; tables, boards and panels dock above the box (measured by check:layout)', () => {
  const shell = read('styles/shell.css');
  assert.match(shell, /\.cl\.is-output\.is-prose \.cl-output-body :is\(\.spec-page, \.doc-scroll, \.design-notes-body\) \{\n  padding-bottom: calc\(var\(--cl-foot, 0px\) \+ var\(--s-8\)\); \}/);
  assert.match(shell, /\.cl\.is-output:not\(\.is-prose\) \.cl-output-body \{ padding-bottom: var\(--cl-foot, 0px\); \}/);
  assert.match(read('ui/ChatLayout.tsx'), /cx\('cl', `is-\$\{shown\}`, prose && 'is-prose'/);
  assert.match(read('components/Chat.tsx'), /prose=\{!notesOpen\}/, 'the spec is prose unless its Notes panel is open');
  assert.match(read('components/Plan.tsx'), /prose=\{view === 'tech' && !notesOpen\}/, 'the roadmap docks');
  assert.match(read('components/design/DesignRoom.tsx'), /prose=\{view === 'document'\}/, 'the screens dock');
  const check = fs.readFileSync(path.join(web, '..', '..', 'scripts', 'check-layout.mjs'), 'utf8');
  assert.match(check, /function checkClear\(name, c\)/);
  assert.match(check, /split-as-full 1100/);
});

test('no hint restates the control beside it: Mark Ready, the passed gates, the Add form (A7)', () => {
  const plan = read('components/Plan.tsx');
  assert.doesNotMatch(plan, /Ready is set with Mark Ready below/);
  assert.doesNotMatch(plan, /'every gate passes'/);
  assert.match(plan, /\{open > 0 && <span className="hint">\{open\} to go<\/span>\}/, 'what is left to do stays');
  assert.doesNotMatch(read('components/Knowledge.tsx'), /Items you add are approved/);
});

test('roadmap item details: Move to… another parent of the same level (B1); Delete acts at once with Undo, confirming only with sub-items (B2); plain add-row placeholder (D5)', () => {
  const plan = read('components/Plan.tsx');
  // B1: the targets are the items of the current parent's level, minus the current parent; the move appends after the last child.
  assert.match(plan, /\.filter\(p => p\.node\.level === parentLevel && p\.node\.id !== place\.parent!\.id\)/);
  assert.match(plan, /api\.moveRoadmapItem\(n\.id, \{ parentId: to\.id, afterId: to\.children\.at\(-1\)\?\.id \?\? null \}\)/);
  assert.match(plan, /\{parentLevel && <MenuItem disabled=\{!targets\.length\}[\s\S]*?>Move to…<\/MenuItem>\}/);
  // B2: the confirm only when sub-items go too; the toast carries Undo, which reverts the delete's own event.
  assert.match(plan, /if \(kids && !\(await confirmAction\(/);
  assert.match(plan, /toastUndo\(`Deleted “\$\{n\.title\}”`, async \(\) => \{\n\s+await api\.undoRoadmapEvent\(r\.eventId\);/);
  assert.doesNotMatch(plan, /undo this from its history/);
  // D5: the visible Add and Cancel say how; the placeholder names the field only.
  assert.match(plan, /placeholder=\{`\$\{LEVEL_LABEL\[adding\.level\]\} name`\}/);
  assert.doesNotMatch(plan, /Enter adds, Esc closes/);
});
