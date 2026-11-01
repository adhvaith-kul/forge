// UI consistency is enforced in code (docs/DESIGN.md → Components and roles): screens reuse the component set in
// web/src/ui instead of hand-writing buttons, cards, meters or inline styles. A genuine exception carries a
// `ui-allow:` comment saying why, on the same line or one of the two lines above.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
/** Every screen file under components/ (subfolders included) and App.tsx. */
const files = [...(fs.readdirSync(path.join(web, 'components'), { recursive: true }) as string[]).filter(f => f.endsWith('.tsx')).map(f => path.join(web, 'components', f)),
  path.join(web, 'App.tsx')];

/** Lines matching `re` that have no `ui-allow:` comment on the same line or the two lines above. */
function violations(re: RegExp): string[] {
  const out: string[] = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!re.test(line)) return;
      if ([line, lines[i - 1] ?? '', lines[i - 2] ?? ''].some(l => l.includes('ui-allow:'))) return;
      out.push(`${path.relative(web, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  return out;
}

test('screens never hand-write a <button>: Button, IconButton, LinkButton, RowButton, Chip or OptionCard', () => {
  assert.deepEqual(violations(/<button\b/), []);
});

test('every card is the Card component (and rows of cards are CardRow)', () => {
  assert.deepEqual(violations(/className=["'`{][^"'`}]*(?<![\w-])card(?![\w-])/), []);
  assert.deepEqual(violations(/cx\([^)]*["'`]card(?:\s[^"'`]*)?["'`]/), []);
  assert.deepEqual(violations(/\bcard-row\b|\bucard/), []);
});

test('no inline styles in screens except commented dynamic geometry or data colours', () => {
  assert.deepEqual(violations(/\bstyle=\{/), []);
});

test('one implementation per role: no Button link variant, no hand-drawn series swatches or meter tracks', () => {
  assert.deepEqual(violations(/variant="link"|variant="ghost"/), []);
  assert.deepEqual(violations(/seriesVar\([^)]*\)\s*\}\}|meter-track|limit-track|limit-fill/), []);
});

test('legends are never always on: "How to read this" comes only from HelpToggle, and no screen keeps a legend line', () => {
  assert.deepEqual(violations(/How to read this/), []);
  assert.deepEqual(violations(/className="(rm-legend|team-help)"/), []);
});

test('the chart overflow hints are buttons with a spoken count (keyboard reachable), from the shared LaneGrid', () => {
  const chart = fs.readFileSync(path.join(web, 'ui', 'Chart.tsx'), 'utf8');
  assert.match(chart, /<Button size="sm" onClick=\{\(\) => show\('left'\)\}\s+aria-label=\{`Scroll to the \$\{left\} column/);
  assert.match(chart, /<Button size="sm" onClick=\{\(\) => show\('right'\)\}\s+aria-label=\{`Scroll to the \$\{right\} column/);
  assert.match(chart, /\{right\} more column\{right === 1 \? '' : 's'\} →/);
});

test('L1/L3: inline code in chat prose is a 1px tinted underline (no fill or padding box); the owner\'s messages are raised boxes on the right', () => {
  const base = fs.readFileSync(path.join(web, 'styles', 'base.css'), 'utf8');
  const rule = /\.prose \.md :not\(pre\) > code \{([^}]*)\}/.exec(base)?.[1] ?? '';
  assert.match(rule, /padding: 0/); assert.match(rule, /background: none/);
  assert.match(rule, /text-decoration-thickness: 1px/); assert.match(rule, /text-decoration-color: var\(--code-inline-rule\)/);
  const app = fs.readFileSync(path.join(web, 'styles', 'app.css'), 'utf8');
  // Conductor's chat (the owner's choice): your messages sit on the right in a raised box; replies stay plain text.
  assert.match(/\.msg-owner \{([^}]*)\}/.exec(app)?.[1] ?? '', /align-items: flex-end/);
  assert.match(/\.msg-owner > \.msg-body \{([^}]*)\}/.exec(app)?.[1] ?? '', /background: var\(--msg-owner\)/);
  assert.doesNotMatch(/\.msg \{([^}]*)\}/.exec(app)?.[1] ?? '', /background/, 'an agent\'s reply has no box');
});

test('Prose reads on the grid: one row per line, one blank row between blocks, no gap between items of a list', () => {
  const base = fs.readFileSync(path.join(web, 'styles', 'base.css'), 'utf8');
  assert.match(base, /:root\[data-density="compact"\] \{ --lh-prose: var\(--row-line\); --s-prose: var\(--row-line\); \}/);
  assert.match(base, /\.prose \.md > \* \+ \*, \.prose \.md li > \* \+ \* \{ margin-top: var\(--s-prose\); \}/);
  assert.match(base, /\.prose \.md li \{ margin: 0; \}/);
});

test('no empty placeholders: Plan shows an item\'s details only while one is selected (beside the roadmap)', () => {
  const plan = fs.readFileSync(path.join(web, 'components', 'Plan.tsx'), 'utf8');
  assert.doesNotMatch(plan, /Select an item to see/);
  assert.match(plan, /\{selected && \(\s*<aside className="pl-details"/);
});

test('Compact density has no zero spacing step (labels never glue to the box below), and the strict Grid density is gone', () => {
  const tokens = fs.readFileSync(path.join(web, 'styles', 'tokens.css'), 'utf8');
  const block = tokens.slice(tokens.indexOf(':root[data-density="compact"] {'), tokens.indexOf('}', tokens.indexOf(':root[data-density="compact"] {')));
  assert.ok(block.length > 0, 'compact block exists');
  assert.doesNotMatch(block, /--(?:py|s)-\d+:\s*0px/, 'no vertical spacing token is zero');
  assert.doesNotMatch(tokens, /data-density="grid"/);
});

test('pages are laid out by the layout, not guessed: no "100vh − Npx" heights; full-width pages use the shared centred .page', () => {
  const css = ['styles/app.css', 'styles/base.css', 'ui/ui.css'].map(f => fs.readFileSync(path.join(web, f), 'utf8'));
  const guessed = css.flatMap(c => c.split('\n').filter(l => /calc\(100d?vh\s*-/.test(l) && !l.includes('ui-allow:')));
  assert.deepEqual(guessed, []);
  const ui = css[2];
  assert.match(ui, /\.page \{[^}]*max-width: var\(--page-max\);[^}]*margin-inline: auto;/);
  // Plan and Build are stage bodies (StageWorkspace / list and detail panes that scroll on their own), not centred pages.
  assert.match(fs.readFileSync(path.join(web, 'components', 'Plan.tsx'), 'utf8'), /<StageWorkspace id=\{WS\.id\} swappable/);
  for (const f of ['components/Usage.tsx', 'components/Settings.tsx']) {
    const s = fs.readFileSync(path.join(web, f), 'utf8');
    assert.match(s, /page-scroll/, `${f} uses the shared page scroll`);
    assert.match(s, /className=\{?[`"']page[ `"']/, `${f} uses the shared centred page`);
  }
});
