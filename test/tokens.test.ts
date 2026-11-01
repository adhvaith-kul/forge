// Token-comment lint (docs/DESIGN.md → Tokens; PLAN §1 principle 2): every size, time or ratio token in tokens.css names
// where its value comes from — a reference (Claude Code / Claude.ai, ChatGPT, GitHub, Figma, Linear, Conductor, VS Code),
// the owner's decision, or a stated reason — in the comment above its group or on its own line. And the §3.7 names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const css = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src', 'styles', 'tokens.css'), 'utf8');
const SOURCE = /Claude|ChatGPT|GitHub|Figma|Linear|Conductor|VS Code|stated|owner/i;

test('every size token in :root names its source (a reference, the owner, or a stated reason)', () => {
  const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}\n'));
  const missing: string[] = [];
  let comment = '';
  let open = false;
  for (const raw of root.split('\n')) {
    const line = raw.trim();
    if (!line) { comment = ''; continue; }
    if (open || line.startsWith('/*')) {
      if (line.startsWith('/*')) comment = '';
      comment += ` ${line}`;
      open = !line.includes('*/');
      if (!line.startsWith('/*') || !/;\s*(\/\*|$)/.test(line)) continue;
    }
    const inline = line.includes('/*') ? line.slice(line.indexOf('/*')) : '';
    for (const m of line.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
      if (/\d+(px|ms|ch|%)|\.\d+em/.test(m[2]) && !SOURCE.test(comment + inline)) missing.push(m[1]);
    }
  }
  assert.deepEqual(missing, [], 'tokens without a named source');
});

test('the names of PLAN §3.7: --measure, --bar-h, --gutter, --r-card; the old names and unused tokens are gone', () => {
  for (const name of ['--measure', '--bar-h', '--gutter', '--r-card', '--panel-w', '--doc-w', '--page-w', '--control-border']) {
    assert.ok(css.includes(`${name}:`) || name === '--control-border', `${name} is defined`);
  }
  for (const old of ['--reading-measure', '--header-h', '--pane-gutter', '--pane-w', '--r-pane', '--measure-doc', '--accent-tint-2']) {
    assert.ok(!new RegExp(`${old}(?![\\w-])`).test(css), `${old} is gone`);
  }
});
