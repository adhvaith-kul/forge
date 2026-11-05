// Documents in the stages' outputs (docs/DESIGN.md → Documents): one bar order for every document (A4), Undo in the
// toast of one-click actions (A5), and section links and notes (B4). Pure rules are tested directly; the components'
// wiring is pinned in their source, as the other web tests do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sectionSlugs, specSections } from '../web/src/specSections.ts';

const read = (f: string) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');
/** The order the bar's controls appear in a component's source, by a marker per control. */
const order = (src: string, marks: string[]) => marks.map(m => { const i = src.indexOf(m); assert.ok(i >= 0, `missing ${m}`); return i; });
const ascending = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] < x);

test('A4: the spec and the stage documents put their bar in one order — name, state, n changed … Notes, Review changes, Edit, Approve vN, ⋯', () => {
  const spec = read('components/Spec.tsx');
  const specBar = spec.slice(spec.indexOf('<OutputBar>\n        {renaming'), spec.indexOf('</OutputBar>', spec.indexOf('<OutputBar>\n        {renaming')));
  assert.ok(ascending(order(specBar, ['picker}', '<Status', '<ChangedSections', '"spacer"', '<NotesButton', ": 'Review changes'}", "'Done editing' : 'Edit'}</Button>", '>Approve v{head.number}<', 'label="Document actions"'])));
  assert.doesNotMatch(specBar, /description="Write a new draft version yourself">Edit<\/MenuItem>/, 'Edit is a button, not hidden in ⋯');
  assert.match(specBar, /\{mode !== 'history' && !folded && <Button/, 'Edit is in ⋯ only in a folded bar (A2 below)');
  const docs = read('components/Documents.tsx');
  const line = docs.slice(docs.indexOf('<DocLine>\n        {renaming'), docs.indexOf('</DocLine>', docs.indexOf('<DocLine>\n        {renaming')));
  assert.ok(ascending(order(line, ['picker}', '{status}', '<ChangedSections', '"spacer"', '<NotesButton', ": 'Review changes'}", "'Done editing' : 'Edit'}</Button>", '>Approve v{head.number}<', 'label="Document actions"'])));
  assert.doesNotMatch(docs, /Changes since v\$\{approved!\.number\}`/, 'no segmented switch under the bar');
});

test('A5: approving and confirming show a toast with Undo for a fixed window; Work mode off has Undo instead of a confirm', () => {
  const store = read('store.ts');
  assert.match(store, /export const UNDO_WINDOW_MS = 10_000;/);
  assert.match(store, /export function toastUndo\(text: string, undo: \(\) => Promise<unknown>\)[^]*?setTimeout\(\(\) => dismissToast\(id\), UNDO_WINDOW_MS\);/);
  assert.match(store, /export async function approveVersion[^]*?toastUndo\(text, async \(\) => \{ await api\.undoApproval\(docId, v\.approvalId!\)/);
  assert.match(store, /export async function confirmChapterWithUndo[^]*?toastUndo\('Chapter confirmed', async \(\) => \{ await api\.undoConfirmChapter\(id\)/);
  for (const f of ['components/Spec.tsx', 'components/Documents.tsx', 'components/Inbox.tsx']) assert.doesNotMatch(read(f), /api\.approveVersion\(/, `${f} approves through the store's undoable approveVersion`);
  assert.match(read('components/Inbox.tsx'), /confirmChapterWithUndo\(item\.discussionId\)/);
  const shared = read('components/build/shared.tsx');
  assert.doesNotMatch(shared, /Turn off Work mode\?/, 'Undo replaced the confirm');
  assert.match(shared, /toastUndo\(`Work mode off[^]*?await setWorkMode\(true\);/);
  assert.match(read('ui/Display.tsx'), /\{onUndo && <Button size="sm" className="toast-undo" onClick=\{onUndo\}>Undo<\/Button>\}/);
  // The web window equals the server's.
  assert.match(fs.readFileSync(new URL('../server/core/approvals.ts', import.meta.url), 'utf8'), /export const UNDO_WINDOW_MS = 10_000;/);
});

test('B4: section anchors follow GitHub\'s rule — plain text, lowercased, punctuation removed, spaces to hyphens, repeats numbered', () => {
  const md = '# Assessment engine — specification\n\n## Data **model**\n\n## Data model\n\n## Data model\n\n## Open questions?\n\n## `scores_v2` & co\n\n## !!!\n';
  assert.deepEqual(sectionSlugs(specSections(md)), [
    'assessment-engine--specification', 'data-model', 'data-model-1', 'data-model-2', 'open-questions', 'scores_v2--co', 'section']);
  assert.deepEqual(sectionSlugs([{ title: 'Café crème' }]), ['café-crème'], 'letters in any script stay');
});

test('B4: links open the document at its section; notes live in a panel beside the spec and the technical design', () => {
  const store = read('store.ts');
  assert.match(store, /\/p\/\$\{encodeURIComponent\(pid\)\}\/\$\{stage\}\?doc=\$\{encodeURIComponent\(documentId\)\}#\$\{encodeURIComponent\(slug\)\}/);
  assert.match(store, /const linkDoc = \(define \|\| design \|\| plan\) \? new URLSearchParams\(location\.search\)\.get\('doc'\) : null;/);
  assert.match(store, /setPlanView\(linkDoc \? 'tech' : 'roadmap'\);/);
  assert.match(store, /export const NOTE_KINDS: readonly string\[\] = \['spec', 'tech'\];/);
  const sections = read('components/DocSections.tsx');
  assert.doesNotMatch(sections, /useStore\([^)]*: \[\]\)/, 'no store selector returns a fresh [] (that re-renders forever)');
  assert.match(sections, /data-path=\{b\.path\} data-slug=\{slug\}/);
  assert.match(sections, /label=\{`Copy link to “\$\{name\}”`\}/);
  assert.match(sections, /label=\{`Add a note on “\$\{name\}”`\}/);
  assert.match(read('components/Spec.tsx'), /<WithSectionNotes people=\{people\}>/);
  assert.match(read('components/Plan.tsx'), /<WithSectionNotes><div className="doc-scroll pl-tech"><DocumentsTab stage="plan" \/><\/div><\/WithSectionNotes>/);
  assert.match(read('components/design/DesignRoom.tsx'), /<DocumentsTab showApprove=\{false\} stage="design" \/>/, 'the design document gets links; its notes are on screens');
});
