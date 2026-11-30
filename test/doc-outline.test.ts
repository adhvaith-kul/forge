import assert from 'node:assert/strict';
import test from 'node:test';
import { extractHeadings, headingIdsByLine, slugify } from '../apps/web/src/shell/outline.ts';

test('slugify lowercases and turns runs of non-alphanumerics into one dash', () => {
  assert.equal(slugify('Goals & Non-Goals'), 'goals-non-goals');
  assert.equal(slugify('  Hello,   World!  '), 'hello-world');
  assert.equal(slugify('v2.0 API'), 'v2-0-api');
  assert.equal(slugify('!!!'), '');
});

test('extractHeadings returns ## and ### headings in order with their level and line', () => {
  const md = ['# Title', '', '## Overview', 'text', '### Detail', '#### Too deep', '## Next'].join('\n');
  assert.deepEqual(extractHeadings(md), [
    { id: 'overview', level: 2, text: 'Overview', line: 3 },
    { id: 'detail', level: 3, text: 'Detail', line: 5 },
    { id: 'next', level: 2, text: 'Next', line: 7 },
  ]);
});

test('extractHeadings skips headings inside fenced code blocks', () => {
  const md = ['## Real', '```sh', '## not a heading', '```', '~~~', '### also not', '~~~', '## After'].join('\n');
  assert.deepEqual(
    extractHeadings(md).map((h) => h.text),
    ['Real', 'After'],
  );
});

test('a fence is closed only by the same character and at least the same length', () => {
  const md = ['````', '```', '## inside', '````', '## outside', '~~~', '```', '## still inside', '~~~', '## last'].join('\n');
  assert.deepEqual(
    extractHeadings(md).map((h) => h.text),
    ['outside', 'last'],
  );
});

test('an unclosed fence hides everything after it', () => {
  assert.deepEqual(extractHeadings('## One\n```\n## Two'), [{ id: 'one', level: 2, text: 'One', line: 1 }]);
});

test('duplicate slugs are numbered -2, -3 and never collide with a literal heading', () => {
  const ids = extractHeadings(['## Setup', '## Setup', '## Setup 2', '## Setup'].join('\n')).map((h) => h.id);
  assert.deepEqual(ids, ['setup', 'setup-2', 'setup-2-2', 'setup-3']);
});

test('heading text drops closing hashes and inline markup; non-headings are ignored, setext h2 counts', () => {
  const md = ['## **Bold** and `code` ##', '', '##NoSpace', '', '    ## indented code', '', 'Setext', '------', '## [Link](http://x.y) text', '##'].join('\n');
  assert.deepEqual(
    extractHeadings(md).map((h) => h.text),
    ['Bold and code', 'Setext', 'Link text'],
  );
});

test('a ## line inside an HTML comment is not a heading', () => {
  assert.deepEqual(
    extractHeadings(['<!--', '## hidden', '-->', '', '## Shown'].join('\n')).map((h) => h.text),
    ['Shown'],
  );
});

test('a fenced block inside a list does not hide the headings after the list', () => {
  const md = ['- item', '  ```', '  ## code', '  ```', '', '## After list'].join('\n');
  assert.deepEqual(extractHeadings(md), [{ id: 'after-list', level: 2, text: 'After list', line: 6 }]);
});

test('a heading with no alphanumerics gets the fallback slug', () => {
  assert.deepEqual(
    extractHeadings('## ???\n## !!!').map((h) => h.id),
    ['section', 'section-2'],
  );
});

test('CRLF documents are numbered by line like LF ones', () => {
  assert.deepEqual(extractHeadings('a\r\n## B\r\n'), [{ id: 'b', level: 2, text: 'B', line: 2 }]);
});

test('headingIdsByLine maps source line to id', () => {
  const map = headingIdsByLine(extractHeadings('## A\n\n### B'));
  assert.equal(map.get(1), 'a');
  assert.equal(map.get(3), 'b');
  assert.equal(map.get(2), undefined);
});
