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

test('L1/L3: inline code in chat prose is Claude Code\'s grey chip (13px mono on 7.5% ink, radius 4, padding 1px 4px); the owner\'s messages are raised boxes on the right', () => {
  const base = fs.readFileSync(path.join(web, 'styles', 'base.css'), 'utf8');
  const tokens = fs.readFileSync(path.join(web, 'styles', 'tokens.css'), 'utf8');
  const rule = /\.prose \.md :not\(pre\) > code \{([^}]*)\}/.exec(base)?.[1] ?? '';
  assert.match(rule, /padding: var\(--py-1\) var\(--px-4\)/); assert.match(rule, /border-radius: var\(--r-code\)/);
  assert.match(rule, /background: var\(--code-chip\)/); assert.match(rule, /font-size: var\(--text-code\)/);
  assert.doesNotMatch(rule, /text-decoration/, 'no underline: it read as a link (G14)');
  assert.match(tokens, /--code-chip: color-mix\(in srgb, var\(--ink\) 7\.5%, transparent\); --r-code: 4px;/);
  assert.match(tokens, /--text-code: calc\(13px \* var\(--fs\)\)/);
  const app = fs.readFileSync(path.join(web, 'styles', 'app.css'), 'utf8');
  // Conductor's chat (the owner's choice): your messages sit on the right in a raised box; replies stay plain text.
  assert.match(/\.msg-owner \{([^}]*)\}/.exec(app)?.[1] ?? '', /align-items: flex-end/);
  assert.match(/\.msg-owner > \.msg-body \{([^}]*)\}/.exec(app)?.[1] ?? '', /background: var\(--msg-owner\)/);
  assert.doesNotMatch(/\.msg \{([^}]*)\}/.exec(app)?.[1] ?? '', /background/, 'an agent\'s reply has no box');
});

test('chat boxes take their references\' numbers and the column\'s edges: your message (Claude Code: 85%, 12/16, r12), the message box (Claude.ai: r20, padding 12, 32px controls inside), bars that wrap', () => {
  const app = fs.readFileSync(path.join(web, 'styles', 'app.css'), 'utf8');
  const tokens = fs.readFileSync(path.join(web, 'styles', 'tokens.css'), 'utf8');
  const rule = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&')} \\{([^}]*)\\}`).exec(app)?.[1] ?? '';
  // Your message: right-aligned in the column (its right edge = the column's), at most 85% wide, padding 12/16, radius 12.
  assert.match(tokens, /--r-msg: 12px; --msg-pad: 12px 16px; --msg-max: 85%;/);
  assert.match(tokens, /--msg-owner: var\(--surface-hover\);/);
  const owner = rule('.msg-owner > .msg-body');
  assert.match(owner, /max-width: var\(--msg-max\)/); assert.match(owner, /padding: var\(--msg-pad\)/); assert.match(owner, /border-radius: var\(--r-msg\)/);
  assert.doesNotMatch(owner, /margin/, 'no margin of its own: the column sets both edges (A1)');
  // The message box (Claude.ai's composer): radius 20, padding 12, filled with the hover surface (PLAN 3.4 adj. 3), the
  // column's width (no margin or width of its own); its controls are a 32px row inside it, under the text, Send last.
  const box = rule('.composer-box');
  assert.match(box, /border-radius: var\(--r-box\)/); assert.match(box, /background: var\(--surface-hover\)/);
  assert.match(box, /flex-direction: column/); assert.match(box, /padding: var\(--box-pad\)/);
  assert.doesNotMatch(box, /margin|width/);
  assert.match(tokens, /--r-box: 20px;/);
  assert.match(tokens, /--box-pad: 12px; --box-ctl: 32px;/);
  assert.match(tokens, /--composer-min: calc\(2 \* var\(--lh-chat\) \+ 2 \* var\(--box-text-y\)\); --composer-max: calc\(12 \* var\(--lh-chat\)/);
  assert.match(rule('.send-btn'), /width: var\(--box-ctl\); height: var\(--box-ctl\)/);
  const composer = fs.readFileSync(path.join(web, 'components', 'Composer.tsx'), 'utf8');
  const inBox = composer.slice(composer.indexOf("<div className={cx('composer-box'"));
  assert.ok(inBox.indexOf('<div className="composer-tools recipients">') > inBox.indexOf('<textarea'), 'the controls row is inside the box, under the text');
  assert.ok(inBox.indexOf('className="send-btn"') > inBox.indexOf('<div className="composer-tools recipients">'), 'Send ends the controls row');
  assert.match(composer, /<textarea ref=\{ta\} value=\{text\} rows=\{2\}/);
  // Bars above the box (reply, edit, refused, the chapter confirm bar) wrap rather than cut their text (G19).
  const bar = rule('.composer-bar');
  assert.match(bar, /flex-wrap: wrap/); assert.doesNotMatch(bar, /margin-inline|width/);
  assert.match(rule('.composer-bar > span'), /overflow-wrap: anywhere/);
  assert.doesNotMatch(app, /\.composer-bar \.clip/, 'no single-line clipping inside the bars');
  // The chapter confirm bar's Confirm is secondary: the page's one strong button is the stage's own action (G8).
  const room = fs.readFileSync(path.join(web, 'components', 'RoomConversation.tsx'), 'utf8');
  assert.match(room, /<Button size="sm" onClick=\{\(\) => void confirmChapterWithUndo\(c\.id\)\}>Confirm<\/Button>/);
  assert.match(app, /\.composer-bar-actions \{[^}]*margin-left: auto;/);
  // Chat type: 15/21, blocks 0.75em apart, bold 600.
  const base = fs.readFileSync(path.join(web, 'styles', 'base.css'), 'utf8');
  assert.match(tokens, /--text-chat: calc\(15px \* var\(--fs\)\); +--lh-chat: calc\(21px \* var\(--fs\) \* var\(--ls\)\);/);
  assert.match(base, /:root \{ --lh-prose: var\(--lh-chat\); --s-prose: \.75em; \}/);
  assert.match(base, /\.md strong \{ font-weight: var\(--w-strong\); \}/);
  assert.match(tokens, /--w-strong: 600;/);
});

test('the CTO\'s conversation is the rooms\' chat component: role mark, map, the same box, its questions as the shared decision card', () => {
  const cto = fs.readFileSync(path.join(web, 'components', 'build', 'Cto.tsx'), 'utf8');
  assert.match(cto, /<RoleMark p=\{CTO_PERSON\} \/>/);
  assert.match(cto, /<MapRail scroller=\{scroller\}/);
  assert.match(cto, /className="composer-box"/);
  assert.match(cto, /<DecisionCard /);
  // The "n open questions · Answer" bar shows only for questions whose card is off screen.
  assert.match(cto, /const waiting = open\.filter\(q => offscreen\.has\(`cq-\$\{q\.id\}`\)\);/);
  assert.match(cto, /\{waiting\.length > 0 && \(/);
  const card = fs.readFileSync(path.join(web, 'components', 'DecisionCard.tsx'), 'utf8');
  assert.match(card, /<RadioGroup /);
  assert.doesNotMatch(card, /variant="primary"/, 'one strong button per page: the card\'s Answer is secondary');
  // Radios draw their ring in the 3:1 control border.
  assert.match(fs.readFileSync(path.join(web, 'ui', 'ui.css'), 'utf8'), /\.radio input \{[^}]*border: 1px solid var\(--control-border\)/);
});

test('the conversation map: Conductor\'s plain lines (one 8px pitch), a chapter marked by a gap and a longer first line, hidden in split view', () => {
  const shell = fs.readFileSync(path.join(web, 'styles', 'shell.css'), 'utf8');
  assert.match(shell, /\.cm-tick\.row-btn \{[^}]*height: 8px;/);
  assert.match(shell, /\.cm-line \{[^}]*width: 20px; height: 2px;[^}]*background: var\(--map-line\)/);
  assert.match(shell, /\.cm-dot \{[^}]*width: 28px; height: 2px;/, 'the chapter mark is a longer line');
  assert.doesNotMatch(shell, /\.cm-chapter::before/, 'no spine');
  assert.match(shell, /\.cl\.is-split \.conv-map \{ display: none; \}/, 'hidden while the output is open beside the chat');
  assert.match(shell, /\.cm-list \{[^}]*gap: 16px;/);
  assert.doesNotMatch(shell, /cm-tick-chapter/, 'the chapter mark is not a line');
  const map = fs.readFileSync(path.join(web, 'components', 'ConversationMap.tsx'), 'utf8');
  assert.match(map, /className="cm-tick" tabIndex=\{-1\}[\s\S]{0,200}<span className="cm-dot" aria-hidden="true" \/>/);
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
  // Plan and Build are stage bodies (ChatLayout / SplitView: panes that scroll on their own), not centred pages.
  assert.match(fs.readFileSync(path.join(web, 'components', 'Plan.tsx'), 'utf8'), /<ChatLayout id=\{layoutId\}/);
  for (const f of ['components/Usage.tsx', 'components/Settings.tsx']) {
    const s = fs.readFileSync(path.join(web, f), 'utf8');
    assert.match(s, /page-scroll/, `${f} uses the shared page scroll`);
    assert.match(s, /className=\{?[`"']page[ `"']/, `${f} uses the shared centred page`);
  }
});
