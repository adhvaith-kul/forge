// The Spec view splits a document into sections exactly as the server does, so recorded section paths match by equality.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSections } from '../server/core/artifacts.ts';
import { plainTitle, sectionName, specBlocks, specSections } from '../web/src/specSections.ts';
import { mergeDocEdits } from '../web/src/messageFooter.ts';

const DOCS = [
  '# Spec\n\n## Goals\nAdaptive.\n\n## Data **model**\n### Questions\nq\n\n### Attempts\na\n\n## Scoring #\nx\n',
  'Intro before any heading.\n\n# A\n```md\n# not a heading\n```\n## B\n~~~\n## also not\n~~~\ntext\n# C\n',
  'no headings at all\n',
  '',
];

test('specSections gives the server\'s paths and heading offsets', () => {
  for (const md of DOCS) {
    assert.deepEqual(specSections(md).map(s => [s.path, s.level, s.start]), parseSections(md).map(s => [s.path, s.level, s.start]));
  }
});

test('specBlocks cuts the document at its headings without losing a byte', () => {
  for (const md of DOCS) assert.equal(specBlocks(md).map(b => b.text).join(''), md.trim() ? md : '');
  assert.deepEqual(specBlocks(DOCS[1]).map(b => b.path), ['', 'A', 'A > B', 'C']);
  assert.equal(specBlocks(DOCS[0]).find(b => b.path === 'Spec > Data **model**')!.text, '## Data **model**\n', 'own text stops at the first subsection');
});

test('outline names', () => {
  assert.equal(plainTitle('Data **model** and `ids`'), 'Data model and ids');
  assert.equal(sectionName('Spec > Data model > Attempts'), 'Attempts');
  assert.equal(sectionName(''), 'Top of the document');
});

test('a reply\'s document chip merges the sections its versions changed', () => {
  const [r] = mergeDocEdits([
    { artifactId: 'a', versionId: 'v2', number: 2, title: 'Spec', sections: ['Spec > Scoring'] },
    { artifactId: 'a', versionId: 'v3', number: 3, title: 'Spec', sections: ['Spec > Goals', 'Spec > Scoring'] },
  ]);
  assert.deepEqual(r.sections, ['Spec > Scoring', 'Spec > Goals']);
  assert.equal(mergeDocEdits([{ artifactId: 'a', versionId: 'v2', number: 2, title: 'Spec' }])[0].sections, undefined, 'older messages have none');
});
