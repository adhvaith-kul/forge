// D4: exact block diff of Markdown documents (web/src/docDiff.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitBlocks, joinBlocks, diffBlocks, undoHunk } from '../web/src/docDiff.ts';

const DOC = `# Assessment engine

Intro paragraph with **bold** text.


## Data model

- Question
- QuestionVersion
  - nested item

| Entity | Purpose |
| --- | --- |
| Attempt | answers |

\`\`\`ts
# not a heading
const x = 1;
\`\`\`

> quoted line

## Risks
None yet.
`;

test('split/join round-trips byte for byte', () => {
  for (const md of [DOC, DOC.trimEnd(), `\n\n${DOC}`, DOC.replace(/\n\n/g, '\n\n\n'), '', 'single line', '   ', '# Only heading\n']) {
    assert.equal(joinBlocks(splitBlocks(md)), md, JSON.stringify(md.slice(0, 40)));
  }
  const blocks = splitBlocks(DOC);
  assert.ok(blocks.some(b => b.text.startsWith('```ts\n# not a heading')), 'code fence stays one block');
  assert.ok(blocks.some(b => b.text.startsWith('| Entity |')), 'table is one block');
});

test('identical documents have no hunks', () => {
  assert.deepEqual(diffBlocks(DOC, DOC).hunks, []);
});

const HEAD = DOC
  .replace('Intro paragraph with **bold** text.', 'Intro paragraph, revised.')         // changed
  .replace('> quoted line\n\n', '')                                                     // removed
  .replace('| Entity |', '## Scoring\nScores are stored with the attempt.\n\n| Entity |'); // added (mid-document)

test('a removal immediately followed by an addition is one changed hunk', () => {
  const head = DOC.replace('> quoted line\n\n', '> a different quote\n\n');
  const { hunks } = diffBlocks(DOC, head);
  assert.deepEqual(hunks.map(h => [h.kind, h.before.length, h.after.length]), [['changed', 1, 1]]);
});

test('detects added, removed and changed hunks', () => {
  const { hunks } = diffBlocks(DOC, HEAD);
  assert.deepEqual(hunks.map(h => h.kind), ['changed', 'added', 'removed']);
  assert.equal(hunks[0].before[0].text, 'Intro paragraph with **bold** text.');
  assert.equal(hunks[0].after[0].text, 'Intro paragraph, revised.');
  assert.ok(hunks[1].after.map(b => b.text).includes('## Scoring'));
  assert.equal(hunks[2].before[0].text, '> quoted line');
  assert.equal(hunks[2].headRange[0], hunks[2].headRange[1], 'a removal occupies no head blocks');
});

test('undoing one hunk restores exactly that region and leaves the rest byte-identical', () => {
  const { hunks } = diffBlocks(DOC, HEAD);
  const changed = undoHunk(HEAD, DOC, hunks.find(h => h.kind === 'changed')!.id);
  assert.equal(changed, HEAD.replace('Intro paragraph, revised.', 'Intro paragraph with **bold** text.'));
  const removed = undoHunk(HEAD, DOC, hunks.find(h => h.kind === 'removed')!.id);
  assert.equal(removed, DOC
    .replace('Intro paragraph with **bold** text.', 'Intro paragraph, revised.')
    .replace('| Entity |', '## Scoring\nScores are stored with the attempt.\n\n| Entity |'));
  const added = undoHunk(HEAD, DOC, hunks.find(h => h.kind === 'added')!.id);
  assert.equal(added, DOC.replace('Intro paragraph with **bold** text.', 'Intro paragraph, revised.').replace('> quoted line\n\n', ''));
});

test('undoing every hunk, one at a time, reproduces the approved document exactly', () => {
  let cur = HEAD;
  for (let guard = 0; guard < 20; guard++) {
    const { hunks } = diffBlocks(DOC, cur);
    if (!hunks.length) break;
    cur = undoHunk(cur, DOC, hunks[0].id);
  }
  assert.equal(cur, DOC);
});

test('appending at the very end also changes the previous last block\'s trailing whitespace: reported as changed', () => {
  const appended = DOC + '\n## Scoring\nStored.\n';
  const { hunks } = diffBlocks(DOC, appended);
  assert.deepEqual(hunks.map(h => h.kind), ['changed']);
  assert.equal(undoHunk(appended, DOC, hunks[0].id), DOC);
});

test('whitespace-only changes between blocks are reported, not ignored', () => {
  const spaced = DOC.replace('## Risks', '\n## Risks');
  const { hunks } = diffBlocks(DOC, spaced);
  assert.equal(hunks.length, 1);
  assert.equal(undoHunk(spaced, DOC, hunks[0].id), DOC);
});

test('trailing-newline differences round-trip through undo', () => {
  const noNl = DOC.trimEnd();
  const { hunks } = diffBlocks(DOC, noNl);
  assert.equal(hunks.length, 1);
  assert.equal(undoHunk(noNl, DOC, hunks[0].id), DOC);
});

test('an unknown hunk id is an error', () => {
  assert.throws(() => undoHunk(HEAD, DOC, 'h99'), /No change h99/);
});
