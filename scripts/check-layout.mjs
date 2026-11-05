// Geometry check for the conversation column (docs/DESIGN.md → Alignment, A1–A7). Run: npm run check:layout
//
// Rebuilds the web app (so what is measured is the code as it stands), starts the offline playground (web/dev-server.ts,
// fake providers, a seeded thread) on a spare port, drives headless Chrome over CDP and measures with
// getBoundingClientRect at 1280/1440/1920 × chat/split/full view × dark/light, with overlay (0px) and classic (15px)
// scrollbars, in Define, Design and Plan, plus the CTO's conversation in chat. Every rule is exact (≤ 0.5px for
// subpixel rounding):
//   - the column (.conv-col) sets the edges: the messages, replies' left edge and your messages' right edge, the
//     activity line and the message box all share them;
//   - Send is inside the message box, and the row under the box stays within the box's edges (nothing overflows);
//   - the conversation's content starts at most 90px from the top of the window;
//   - the map's rail never overlaps the column (and sits a 16px gutter from it when the column is centred);
//   - full view: the floating box takes the document's column (min(768, pane − 32), centred; in Define the spec's text
//     column, which beside an outline is narrower: the box must equal it);
//   - outputs (split and full view): the chrome budget — the output's content starts at most 90px from the top (the
//     45px page bar plus the 45px output bar, nothing stacked under them); the output's bar is one 45px row whose parts
//     all fit inside it (nothing clipped or wrapped);
//   - one strong action per page state: at most one visible primary or positive button;
//   - chat view: the output is closed and the header shows its status chip (it replaces the bare open icon);
//   - toasts never cover the message box: the toast stack's bottom (--toast-bottom) is 16px above the box's top.
//   - the page header (every page measured): no two of its parts overlap, and the breadcrumb's project and page segments
//     are never clipped (only the object segment truncates; the other parts fold by container rules);
//   - an empty chapter in full view: the message box sits at the bottom of the pane (nothing hidden under it), as in a
//     chapter with messages.
//   - the message box's controls row is one line (no control sits below another) in every case measured, Plan included;
//   - a document's name in its output bar is never cut below 20ch (its own width when shorter: nothing cut);
//   - the spec's text column is at least 480px in every view and width (or fills the output's gutters when the output
//     is narrower than that): the outline shows only where it leaves the text 480px;
//   - a tabbed document (Design's Document, the Technical design) with a 40-character title keeps 20ch of it in its bar,
//     at every width, split and full view;
//   - E1, with a document's Notes panel open (the spec and the Technical design, split and full view, 1100 and every
//     width): the text column is at least 480px, or fills the output's gutters when the output is narrower than that;
//     in full view the floating box takes that column.
//   - A1, full view (also at 1100px, where split shows as full view, and Plan with every row and an item's details
//     open): nothing scrollable ends under the floating message box. Tables, boards and panels dock — every scroll area
//     of the output ends at or above the box's top; prose (.cl.is-prose: the spec, Design's Document, the Technical
//     design) floats — scrolled to its end, each scroll area's last content ends above the box's top.
// Build (Phase 4), at each width × mode with overlay scrollbars, against the seeded ticket that waits for a merge:
//   - the ticket list is 320px; its filter bar 45px; the ticket's tabs 40px (GitHub's); the decision bar's merge line is
//     one 44px line with Send back and the merge button inside the ticket's right edge (Conductor's bar);
//   - Changes: diff rows 24px of 12px mono, file headers 44px and sticky; the file tree (320px, 32px rows) only where
//     the ticket is ≥ 960px wide;
//   - Agents: table rows and the sticky header row 32px, the table ≤ 1280px; the transcript a 50% reading panel
//     (360–760px); the CTO's Decisions · Notes a 320px panel with 32px rows; panel headers 45px with 28px controls.
//   - the Build header with a ticket open (the most crowded header) folds without overlap, without and with a run of
//     the product in progress (a real run started in the playground), also at 1100px, where the Run control still
//     shows its words (one Run control everywhere).
// Options (env): CHROME=<path to Chrome>, SKIP_BUILD=1 measures the existing web/dist, SHOTS=<dir> saves a screenshot
// per case. Exits 1 and lists every failure when a rule breaks.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.env.SHOTS;
const WIDTHS = [1280, 1440, 1920];
const HEIGHT = 900;
const VIEWS = ['chat', 'split', 'output'];
const MODES = ['dark', 'light'];
const BARS = { overlay: 0, classic: 15 };
const ROOMS = ['define', 'design', 'plan'];
/** Each output's other view, by its saved choice: [room, preference key, value]. */
const OTHER_VIEWS = [['design', 'view.design', 'document'], ['plan', 'view.plan', 'tech']];
const TOL = 0.5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); s.on('error', rej); });

const children = [];
const stopAll = () => { for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } } };
process.on('exit', stopAll);
process.on('SIGINT', () => { stopAll(); process.exit(130); });

// 1. Build, so the check measures the current code (the playground serves web/dist).
if (process.env.SKIP_BUILD !== '1') {
  console.log('Building web/dist…');
  const b = spawnSync('npx', ['vite', 'build', 'web'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  if (b.status !== 0) { console.error('Build failed.'); process.exit(1); }
}

// 2. The playground on a spare port, with a throwaway data directory.
const appPort = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-layout-'));
const server = spawn(process.execPath, ['web/dev-server.ts'], { cwd: ROOT, env: { ...process.env, AL_PORT: String(appPort), AL_DATA_DIR: dataDir, AL_DEV_SEED_THREAD: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
children.push(server);
const base = `http://127.0.0.1:${appPort}`;
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('The playground did not start within 60s')), 60_000);
  server.stdout.on('data', d => { if (String(d).includes('Assembly Line (fake providers)')) { clearTimeout(t); res(); } });
  server.on('exit', code => rej(new Error(`The playground exited (${code})`)));
});
const html = await (await fetch(base + '/')).text();
const token = /name="al-token" content="([^"]+)"/.exec(html)?.[1];
const projects = await (await fetch(base + '/api/projects', { headers: { 'x-al-token': token } })).json();
const projectId = (Array.isArray(projects) ? projects : projects.projects)[0].id;

// 3. Headless Chrome over CDP.
const cdpPort = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'al-layout-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1920,1000', 'about:blank'], { stdio: 'ignore' });
children.push(chrome);
let target;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(150);
  try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find(t => t.type === 'page'); } catch { /* not up yet */ }
}
if (!target) throw new Error('Chrome did not start');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let seq = 0; const pending = new Map();
const errors = [];
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? 'exception');
});
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++seq; pending.set(i, m => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
await send('Runtime.enable');
await send('Page.enable');

// Scrollbars: the app asks for thin ones (base.css); this sheet forces a known width instead. 15px is a classic
// scrollbar (a mouse attached, "always show scroll bars"); 0px is an overlay scrollbar (a trackpad).
const barsCss = w => `* { scrollbar-width: auto !important; scrollbar-color: auto !important; } ::-webkit-scrollbar { width: ${w}px; height: ${w}px; }`;
let barScript;
async function setBars(w) {
  if (barScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: barScript });
  barScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(barsCss(w))}; document.head.appendChild(s); });` })).identifier;
}

async function load(url, ready) {
  await send('Page.navigate', { url });
  for (let i = 0; i < 80; i++) { await sleep(100); if (await evaluate(`!!document.querySelector(${JSON.stringify(ready)})`)) break; }
  await evaluate('document.fonts.ready.then(() => true)');
  await sleep(350);
}

// Runs in the page: the page header's parts (visible children of .page-head, in order) and the breadcrumb's fixed
// segments (project and page; the object segment may truncate).
const HEAD = `(() => {
  const h = document.querySelector('.page-head');
  if (!h) return null;
  const r = e => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, w: b.width }; };
  const kids = [...h.children].filter(e => e.getClientRects().length > 0 && e.getBoundingClientRect().width > 0)
    .map(e => ({ ...r(e), name: (e.className || e.tagName).toString().split(' ')[0] }));
  const crumbs = h.querySelector('.crumbs');
  const segs = crumbs ? [...crumbs.querySelectorAll('.crumb:not(.crumb-object)')].filter(e => e.getClientRects().length > 0).map(e => ({ ...r(e), name: e.textContent.trim().slice(0, 24) })) : [];
  return { kids, crumbs: crumbs ? r(crumbs) : null, segs };
})()`;
/** The header's rule: no two parts overlap; the project and page segments are whole (not clipped by the breadcrumb). */
function checkHead(name, hd) {
  if (!hd) return;
  const f = x => x.toFixed(1);
  for (let i = 1; i < hd.kids.length; i++) {
    const a = hd.kids[i - 1], b = hd.kids[i];
    if (b.l < a.r - TOL) { failures.push(`${name}: header parts overlap: ${a.name} ${f(a.l)}–${f(a.r)} and ${b.name} ${f(b.l)}–${f(b.r)}`); break; }
  }
  if (hd.crumbs) for (const s of hd.segs) if (s.r > hd.crumbs.r + TOL) { failures.push(`${name}: the breadcrumb clips “${s.name}” (${f(s.r)} > ${f(hd.crumbs.r)})`); break; }
}

// Runs in the page: the measurements, as plain rectangles.
const MEASURE = `(() => {
  const r = e => { if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width }; };
  const q = s => document.querySelector(s);
  const visible = e => e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const sc = q('.chat-scroll');
  if (sc) sc.scrollTop = sc.scrollHeight;
  const tools = [...document.querySelectorAll('.composer-box .composer-tools > *')].filter(visible).map(r);
  return {
    col: r(q('.conv-col')), inner: r(q('.chat-inner')), box: r(q('.composer-box')), send: r(q('.composer-box .send-btn')),
    tools: r(q('.composer-box .composer-tools')), toolKids: tools,
    // The box's distance from the bottom of the conversation's scroll area must be the composer's bottom padding (pinned).
    boxGap: q('.composer-box') && sc ? sc.getBoundingClientRect().bottom - q('.composer-box').getBoundingClientRect().bottom : null,
    footPad: q('.composer') ? parseFloat(getComputedStyle(q('.composer')).paddingBottom) : null,
    starters: visible(q('.conv-foot > .starters')) ? r(q('.conv-foot > .starters')) : null,
    files: [...document.querySelectorAll('.composer-files .file-chip')].filter(visible).map(r),
    activity: visible(q('.conv-foot > .activity')) ? r(q('.conv-foot > .activity')) : null,
    scroll: r(sc), scrollbar: sc ? sc.offsetWidth - sc.clientWidth : null,
    replies: [...document.querySelectorAll('.chat-inner .msg:not(.msg-owner) > .msg-body')].filter(visible).map(r),
    owners: [...document.querySelectorAll('.chat-inner .msg-owner > .msg-body')].filter(visible).map(r),
    map: visible(q('.conv-map .cm-list')) ? r(q('.conv-map')) : null,
    pane: r(q('.cl-chat') ?? q('.room-conv')),
    output: r(q('.cl-output')),
    spec: (() => { const e = q('.spec-body > .spec-text') ?? q('.doc-notes-layout.has-notes .spec-text'); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right }; })(),
    // The spec's text column and the room its scroll area has for it (its content box less the two gutters).
    specText: (() => {
      const t = q('.spec-body > .spec-text');
      if (!t || !visible(t)) return null;
      return { w: t.getBoundingClientRect().width, fill: t.closest('.spec-scroll').clientWidth - 2 * parseFloat(getComputedStyle(document.body).getPropertyValue('--gutter')) };
    })(),
    // The document's name in the output bar: its shown and its whole width, and 20ch in its own font.
    docName: (() => {
      const v = q('.cl-output:not([hidden]) .cl-bar .doc-select .select-value');
      if (!v || !visible(v)) return null;
      const probe = document.createElement('span');
      probe.textContent = '0'.repeat(20);
      probe.style.cssText = 'position: absolute; visibility: hidden; white-space: nowrap; font: ' + getComputedStyle(v).font;
      document.body.append(probe);
      const ch20 = probe.getBoundingClientRect().width;
      probe.remove();
      return { w: v.clientWidth, whole: v.scrollWidth, ch20, text: v.textContent.trim().slice(0, 30) };
    })(),
    view: q('.cl')?.className ?? '',
    outBody: visible(q('.cl-output')) ? r(q('.cl-output-body')) : null,
    bar: visible(q('.cl-output')) ? r(q('.cl-bar')) : null,
    barMain: (() => { const e = q('.cl-output:not([hidden]) .cl-bar-main'); return e ? { sw: e.scrollWidth, cw: e.clientWidth, ...r(e) } : null; })(),
    barKids: [...document.querySelectorAll('.cl-output:not([hidden]) .cl-bar-main > *:not(.cl-bar-slot), .cl-output:not([hidden]) .cl-bar-slot > *, .cl-output:not([hidden]) .cl-bar-controls > *')]
      .filter(visible).map(e => ({ ...r(e), name: (e.getAttribute('aria-label') || e.textContent || e.className).trim().slice(0, 30) })),
    strong: [...document.querySelectorAll('.btn-primary, .btn-positive')].filter(visible).map(e => e.textContent.trim()),
    chip: visible(q('.page-head .cl-chip')) ? q('.page-head .cl-chip').textContent : null,
    composerTop: q('.cl-chat .composer') ? q('.cl-chat .composer').getBoundingClientRect().top : null,
    toastBottom: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--toast-bottom')) || null,
    winH: window.innerHeight,
    tab: q('.cl-output:not([hidden]) .cl-tabs [aria-checked="true"]')?.textContent ?? null,
    head: ${HEAD},
  };
})()`;

// Runs in the page (A1): each scroll area of the open output, scrolled to its end — its bottom edge and its content's
// last edge (the lowest box among its own descendants, not those of a nested scroll area) — and the message box's top.
const CLEAR = `(async () => {
  const q = s => document.querySelector(s);
  const box = q('.cl.is-output .cl-chat .composer-box');
  if (!box) return null;
  const top = box.getBoundingClientRect().top, bl = box.getBoundingClientRect().left, br = box.getBoundingClientRect().right;
  const scrolls = [...document.querySelectorAll('.cl-output-body *')].filter(e => {
    const st = getComputedStyle(e);
    return /auto|scroll/.test(st.overflowY) && e.getClientRects().length > 0 && e.clientHeight > 0;
  });
  for (const e of scrolls) e.scrollTop = e.scrollHeight;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const owner = el => { let p = el.parentElement; while (p && !scrolls.includes(p)) p = p.parentElement; return p; };
  const out = scrolls.map(e => {
    const r = e.getBoundingClientRect();
    let end = r.top;
    for (const d of e.querySelectorAll('*')) {
      // A nested scroll area is measured on its own (its box is a viewport, not content).
      if (owner(d) !== e || scrolls.includes(d) || d.getClientRects().length === 0) continue;
      // Where its content ends: its box less its bottom padding (the space a prose page reserves for the box is no content).
      const b = d.getBoundingClientRect();
      if (b.height > 0 && b.width > 0) end = Math.max(end, b.bottom - parseFloat(getComputedStyle(d).paddingBottom) - parseFloat(getComputedStyle(d).borderBottomWidth));
    }
    return { name: (e.className || e.tagName).toString().split(' ')[0], bottom: r.bottom, end, overlaps: r.right > bl && r.left < br };
  });
  return { top, prose: !!q('.cl.is-prose'), scrolls: out };
})()`;
/** A1: nothing scrollable ends under the floating box (docked outputs end above it; prose content scrolls clear of it). */
function checkClear(name, c) {
  if (!c) return failures.push(`${name}: no floating message box in full view`);
  const f = x => x.toFixed(1);
  for (const s of c.scrolls) {
    if (!c.prose && s.bottom > c.top + TOL) { failures.push(`${name}: the scroll area ${s.name} ends at ${f(s.bottom)}px, under the message box (top ${f(c.top)}px)`); break; }
    if (s.overlaps && s.end > c.top + TOL) { failures.push(`${name}: ${s.name}'s last content ends at ${f(s.end)}px, under the message box (top ${f(c.top)}px), scrolled to its end`); break; }
  }
}

const failures = [];
let cases = 0;
const near = (a, b) => Math.abs(a - b) <= TOL;
/** The outputs' rules (docs/DESIGN.md → Outputs): chrome budget, one-row bar, one strong action, status chip, toasts. */
function checkOutput(name, m, view) {
  const fail = msg => failures.push(`${name}: ${msg}`);
  const f = x => x?.toFixed(1);
  if (m.strong.length > 1) fail(`${m.strong.length} strong buttons (${m.strong.join(', ')}); at most one per page`);
  if (m.composerTop !== null && (m.toastBottom === null || Math.abs(m.toastBottom - (m.winH - m.composerTop + 16)) > 1))
    fail(`toasts sit ${m.toastBottom}px from the bottom; the message box's top needs ${f(m.winH - m.composerTop + 16)}px`);
  if (view === 'chat') {
    if (m.outBody) fail('the output is open in chat view');
    if (!m.chip) fail('no status chip in the header (chat view)');
    return;
  }
  if (!m.outBody || !m.bar) return fail('no output');
  if (m.outBody.t > 90 + TOL) fail(`the output's content starts at ${f(m.outBody.t)}px (> 90: page bar + output bar)`);
  if (Math.abs(m.bar.b - m.bar.t - 45) > TOL) fail(`the output bar is ${f(m.bar.b - m.bar.t)}px tall (one 45px row)`);
  if (m.barMain && m.barMain.sw > m.barMain.cw + TOL) fail(`the output bar's parts overflow it by ${m.barMain.sw - m.barMain.cw}px`);
  for (const k of m.barKids) if (k.t < m.bar.t - TOL || k.b > m.bar.b + TOL || k.l < m.bar.l - TOL || k.r > m.bar.r + TOL) { fail(`“${k.name}” (${f(k.l)}–${f(k.r)}, ${f(k.t)}–${f(k.b)}) is outside the output bar`); break; }
  // The document's name: whole, or cut no shorter than 20ch.
  if (m.docName && m.docName.w < Math.min(m.docName.whole, m.docName.ch20) - TOL)
    fail(`the document's name “${m.docName.text}” is cut to ${f(m.docName.w)}px (20ch = ${f(m.docName.ch20)}px)`);
}

/** The spec's text column: at least 480px, or all the room its scroll area has when that is less. */
function checkText(name, x) {
  if (x && x.w < 480 - TOL && Math.abs(x.w - x.fill) > TOL) failures.push(`${name}: the spec's text column is ${x.w.toFixed(1)}px (under 480, and the output has ${x.fill.toFixed(1)}px for it)`);
}

function check(name, m, view, full) {
  const fail = msg => failures.push(`${name}: ${msg}`);
  const f = x => x?.toFixed(1);
  if (!m.box) return fail('no message box');
  if (!m.send || m.send.l < m.box.l - TOL || m.send.r > m.box.r + TOL || m.send.t < m.box.t - TOL || m.send.b > m.box.b + TOL)
    fail(`Send ${f(m.send?.l)}–${f(m.send?.r)} is outside the box ${f(m.box.l)}–${f(m.box.r)}`);
  // The controls row is inside the box (Claude.ai's composer): within its edges and above its bottom, under the text.
  if (!m.tools) fail('no controls row inside the box');
  else if (m.tools.l < m.box.l - TOL || m.tools.r > m.box.r + TOL || m.tools.t < m.box.t - TOL || m.tools.b > m.box.b + TOL)
    fail(`the controls row ${f(m.tools.l)}–${f(m.tools.r)}, ${f(m.tools.t)}–${f(m.tools.b)} is not inside the box ${f(m.box.l)}–${f(m.box.r)}, ${f(m.box.t)}–${f(m.box.b)}`);
  for (const k of m.toolKids) if (k.l < m.box.l - TOL || k.r > m.box.r + TOL || k.b > m.box.b + TOL) fail(`a control ${f(k.l)}–${f(k.r)} overflows the box ${f(m.box.l)}–${f(m.box.r)}`);
  // One line: every control overlaps every other vertically (none sits below another; the empty spacer is no control).
  const ctl = m.toolKids.filter(k => k.b - k.t > 0);
  if (ctl.length > 1 && Math.max(...ctl.map(k => k.t)) >= Math.min(...ctl.map(k => k.b)) - TOL)
    fail(`the controls row wraps (its controls span ${f(Math.min(...ctl.map(k => k.t)))}–${f(Math.max(...ctl.map(k => k.b)))}px)`);
  for (const k of m.files) if (k.l < m.box.l - TOL || k.r > m.box.r + TOL || k.t < m.box.t - TOL || k.b > (m.tools?.t ?? m.box.b) + TOL) { fail(`an attachment chip ${f(k.l)}–${f(k.r)}, ${f(k.t)}–${f(k.b)} is not inside the box above its controls`); break; }
  // Pinned: the box sits at the bottom of the conversation pane (only the composer's bottom padding below it), in every view.
  if (m.boxGap === null || m.footPad === null || !near(m.boxGap, m.footPad)) fail(`the box ends ${f(m.boxGap)}px above the pane's bottom (expected the composer's ${f(m.footPad)}px padding): it is not pinned`);
  // Starters (an empty chapter) sit just above the box, never under it.
  if (m.starters && m.starters.b > m.box.t + TOL) fail(`the starters ${f(m.starters.t)}–${f(m.starters.b)} are not above the box (top ${f(m.box.t)})`);
  if (!m.col) return fail('no column (.conv-col)');
  if (!near(m.box.l, m.col.l) || !near(m.box.r, m.col.r)) fail(`box ${f(m.box.l)}–${f(m.box.r)} ≠ column ${f(m.col.l)}–${f(m.col.r)}`);
  if (full) {
    // A4: the document's column, centred in the output's scroll area.
    const expectW = Math.min(768, m.scroll.w - m.scrollbar - 32);
    if (!m.spec && !near(m.box.w, expectW)) fail(`full-view box is ${f(m.box.w)}px, expected ${f(expectW)}px`);
    if (m.spec && (!near(m.spec.l, m.box.l) || !near(m.spec.r, m.box.r))) fail(`full-view box ${f(m.box.l)}–${f(m.box.r)} ≠ document column ${f(m.spec.l)}–${f(m.spec.r)}`);
    return;
  }
  if (!near(m.inner.l, m.col.l) || !near(m.inner.r, m.col.r)) fail(`messages ${f(m.inner.l)}–${f(m.inner.r)} ≠ column ${f(m.col.l)}–${f(m.col.r)}`);
  if (m.activity && (!near(m.activity.l, m.col.l) || !near(m.activity.r, m.col.r))) fail(`activity line ${f(m.activity.l)}–${f(m.activity.r)} ≠ column`);
  for (const x of m.replies) if (!near(x.l, m.box.l)) { fail(`a reply starts at ${f(x.l)}, the box at ${f(m.box.l)}`); break; }
  for (const x of m.owners) if (!near(x.r, m.box.r)) { fail(`your message ends at ${f(x.r)}, the box at ${f(m.box.r)}`); break; }
  if (m.scroll.t > 90 + TOL) fail(`the conversation's content starts at ${f(m.scroll.t)}px (> 90)`);
  const expectW = Math.min(676, m.scroll.w - m.scrollbar - 32);
  if (m.col.w > 676 + TOL) fail(`column ${f(m.col.w)}px is wider than 676`);
  if (m.map) {
    if (m.map.l < m.col.r - TOL) fail(`the map's rail ${f(m.map.l)} overlaps the column (ends ${f(m.col.r)})`);
    const centred = near(m.col.l - m.scroll.l, m.scroll.r - m.scrollbar - m.col.r);
    if (centred && !near(m.map.l - m.col.r, 16)) fail(`the rail is ${f(m.map.l - m.col.r)}px from the centred column (expected 16)`);
    if (m.map.r > m.scroll.r - m.scrollbar + TOL) fail(`the rail ${f(m.map.r)} runs under the scrollbar (${f(m.scroll.r - m.scrollbar)})`);
  } else if (!near(m.col.w, expectW)) fail(`column ${f(m.col.w)}px, expected ${f(expectW)}px`);
  if (m.scrollbar !== null && m.scrollbar !== (name.includes('classic') ? 15 : 0)) fail(`scrollbar is ${m.scrollbar}px`);
}

try {
  await load(base + '/', 'body');
  // A room's page. /plan opens the roadmap (it reveals the output, so chat view would never show); the Engineering
  // room's own chapter URL, where /plan lands, keeps the stored view.
  const roomUrl = { define: `${base}/p/${encodeURIComponent(projectId)}/define`, design: `${base}/p/${encodeURIComponent(projectId)}/design` };
  await load(`${base}/p/${encodeURIComponent(projectId)}/plan`, '.composer-box');
  for (let i = 0; i < 50 && !/\/g\//.test(await evaluate('location.pathname')); i++) await sleep(100);
  roomUrl.plan = base + await evaluate('location.pathname');
  for (const [barName, barW] of Object.entries(BARS)) {
    await setBars(barW);
    for (const w of WIDTHS) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      for (const mode of MODES) {
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
        for (const room of ROOMS) for (const view of VIEWS) {
          await evaluate(`localStorage.setItem('al.chat.${projectId}.${room}', JSON.stringify({ view: '${view}', share: 0.618 })); true`);
          const name = `${room} ${view} ${w} ${mode} ${barName}`;
          await load(roomUrl[room], '.composer-box');
          if (!(await evaluate(`document.querySelector('.cl')?.classList.contains('is-${view}')`))) failures.push(`${name}: the page did not open in ${view} view`);
          const m = await evaluate(MEASURE);
          cases++;
          check(name, m, view, view === 'output');
          checkOutput(name, m, view);
          checkText(name, m.specText);
          checkHead(name, m.head);
          if (view === 'output') checkClear(name, await evaluate(CLEAR));
          if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); }
        }
        // The outputs' other views (a saved view choice the store reads at start): Design's Document and Plan's
        // Technical design, whose document line joins the output's bar.
        for (const [room, key, value] of OTHER_VIEWS) for (const view of ['split', 'output']) {
          await evaluate(`localStorage.setItem('al.chat.${projectId}.${room}', JSON.stringify({ view: '${view}', share: 0.618 })); localStorage.setItem('al.${key}', '"${value}"'); true`);
          const name = `${room} ${value} ${view} ${w} ${mode} ${barName}`;
          await load(roomUrl[room], '.composer-box');
          await sleep(300);
          const m = await evaluate(MEASURE);
          cases++;
          checkOutput(name, m, view);
          if (view === 'output') checkClear(name, await evaluate(CLEAR));
          if (m.tab !== { document: 'Document', tech: 'Technical design' }[value]) failures.push(`${name}: the saved view did not open (tab: ${m.tab})`);
          await evaluate(`localStorage.removeItem('al.${key}'); true`);
          if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
        }
        const name = `cto chat ${w} ${mode} ${barName}`;
        await load(`${base}/p/${encodeURIComponent(projectId)}/build/cto`, '.room-conv');
        const m = await evaluate(MEASURE);
        if (m.box) { cases++; check(name, m, 'chat', false); }
        else if (!m.col) failures.push(`${name}: no column (.conv-col)`);
        if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      }
    }
  }
  // A1 at 1100px (split shows as full view) and Plan with every row and an item's details open, in full view.
  await setBars(0);
  for (const mode of MODES) {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
    await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    for (const room of ROOMS) {
      await evaluate(`localStorage.setItem('al.chat.${projectId}.${room}', JSON.stringify({ view: 'split', share: 0.618 })); true`);
      const name = `${room} split-as-full 1100 ${mode}`;
      await load(roomUrl[room], '.composer-box');
      cases++;
      if (!(await evaluate(`document.querySelector('.cl')?.classList.contains('is-output')`))) failures.push(`${name}: split did not show as full view`);
      checkText(name, (await evaluate(MEASURE)).specText);
      checkClear(name, await evaluate(CLEAR));
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
    for (const w of [1100, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await evaluate(`localStorage.setItem('al.chat.${projectId}.plan', JSON.stringify({ view: 'output', share: 0.618 })); true`);
      const name = `plan all rows with details ${w} ${mode}`;
      await load(roomUrl.plan, '.composer-box');
      await evaluate(`[...document.querySelectorAll('.cl-bar [role="radio"]')].find(b => b.textContent.trim() === 'All')?.click(); true`);
      await sleep(300);
      await evaluate(`document.querySelector('.cl-output .pl-row[aria-level]:not(.is-parent)')?.click(); true`);
      for (let i = 0; i < 20 && !(await evaluate(`!!document.querySelector('.pl-details')`)); i++) await sleep(100);
      cases++;
      if (!(await evaluate(`!!document.querySelector('.pl-details')`))) failures.push(`${name}: no item details open`);
      checkClear(name, await evaluate(CLEAR));
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
  }
  const api = (p, init) => fetch(base + '/api' + p, { ...init, headers: { 'x-al-token': token, 'content-type': 'application/json', ...init?.headers } }).then(r => r.json());
  // E1: a document with its Notes panel open — the spec (Define) and the Technical design (Plan), split and full view,
  // at 1100 (split shows as full view) and every width. The text column keeps 480px (or fills the gutters of a narrower
  // output); in full view the box takes that column (check()), and the bar and the box keep their rules.
  await setBars(0);
  for (const w of [1100, ...WIDTHS]) for (const mode of MODES) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
    for (const [room, other] of [['define', null], ['plan', 'tech']]) for (const view of ['split', 'output']) {
      await evaluate(`localStorage.setItem('al.chat.${projectId}.${room}', JSON.stringify({ view: '${view}', share: 0.618 })); localStorage.setItem('al.doc.notes', 'true');${other ? ` localStorage.setItem('al.view.plan', '"${other}"');` : ''} true`);
      const name = `${room} notes open ${view} ${w} ${mode}`;
      await load(roomUrl[room], '.composer-box');
      for (let i = 0; i < 30 && !(await evaluate(`!!document.querySelector('.doc-notes-layout.has-notes .spec-text')`)); i++) await sleep(100);
      const n = await evaluate(`(() => {
        const t = document.querySelector('.doc-notes-layout.has-notes .spec-text');
        const sc = t?.closest('.spec-scroll, .doc-scroll');
        return t ? { w: t.getBoundingClientRect().width, fill: sc.clientWidth - 2 * parseFloat(getComputedStyle(document.body).getPropertyValue('--gutter')) } : null;
      })()`);
      const m = await evaluate(MEASURE);
      cases++;
      if (!n) failures.push(`${name}: no document with its Notes panel open`);
      else if (n.w < 480 - TOL && Math.abs(n.w - n.fill) > TOL) failures.push(`${name}: the text column is ${n.w.toFixed(1)}px (under 480, and the output has ${n.fill.toFixed(1)}px for it)`);
      const full = await evaluate(`document.querySelector('.cl')?.classList.contains('is-output')`);
      check(name, m, full ? 'output' : view, full);
      checkOutput(name, m, view);
      checkText(name, m.specText);
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
  }
  await evaluate(`localStorage.removeItem('al.doc.notes'); localStorage.removeItem('al.view.plan'); true`);
  // Tabbed documents with a 40-character title (renamed through the API, then restored): the name keeps 20ch of the bar
  // at every width — at 1280 split "Approve design…" reads "Approve…" for it.
  {
    const docs = (await api(`/projects/${encodeURIComponent(projectId)}/documents`)).documents;
    const long = 'Practice session and results flow design';
    if (long.length !== 40) throw new Error('the long title must be 40 characters');
    const renamed = docs.filter(d => d.kind === 'design' || d.kind === 'tech');
    if (renamed.length !== 2) failures.push(`long titles: expected a design and a technical design document, found ${renamed.length}`);
    for (const d of renamed) await api(`/documents/${encodeURIComponent(d.id)}`, { method: 'PATCH', body: JSON.stringify({ title: long }) });
    for (const w of WIDTHS) for (const mode of MODES) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
      for (const [room, key, value] of OTHER_VIEWS) for (const view of ['split', 'output']) {
        await evaluate(`localStorage.setItem('al.chat.${projectId}.${room}', JSON.stringify({ view: '${view}', share: 0.618 })); localStorage.setItem('al.${key}', '"${value}"'); true`);
        const name = `${room} ${value} long title ${view} ${w} ${mode}`;
        await load(roomUrl[room], '.composer-box');
        for (let i = 0; i < 30 && !(await evaluate(`document.querySelector('.cl-output:not([hidden]) .cl-bar .doc-select')?.textContent.includes(${JSON.stringify(long)})`)); i++) await sleep(100);
        const m = await evaluate(MEASURE);
        cases++;
        if (!m.docName || m.docName.whole <= m.docName.ch20) failures.push(`${name}: the long title is not in the bar`);
        checkOutput(name, m, view);
        await evaluate(`localStorage.removeItem('al.${key}'); true`);
        if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      }
    }
    for (const d of renamed) await api(`/documents/${encodeURIComponent(d.id)}`, { method: 'PATCH', body: JSON.stringify({ title: d.title }) });
  }
  // An empty chapter in full view: close Define's chapter (a new, empty one opens), then the message box must sit at the
  // bottom of the pane exactly as with messages — the composer's bottom is the chat pane's bottom, nothing hidden below.
  await setBars(0);
  {
    const rooms = await api(`/projects/${encodeURIComponent(projectId)}/rooms`);
    const define = (rooms.rooms ?? rooms).find(r => r.stage === 'define');
    await api(`/discussions/${encodeURIComponent(define.current.id)}/close-chapter`, { method: 'POST' });
    for (const w of WIDTHS) for (const mode of MODES) for (const view of VIEWS) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
      await evaluate(`localStorage.setItem('al.chat.${projectId}.define', JSON.stringify({ view: '${view}', share: 0.618 })); true`);
      const name = `define empty chapter ${view} ${w} ${mode}`;
      await load(`${base}/p/${encodeURIComponent(projectId)}/define`, '.composer-box');
      const e = await evaluate(`(() => {
        const r = s => { const x = document.querySelector(s); if (!x) return null; const b = x.getBoundingClientRect(); return { t: b.top, b: b.bottom }; };
        return { empty: !document.querySelector('.cl-chat .chat-inner .msg'), shown: document.querySelector('.cl')?.classList.contains('is-${view}'),
          composer: r('.cl-chat .composer'), pane: r('.cl-chat'), head: ${HEAD} };
      })()`);
      cases++;
      if (!e.empty) failures.push(`${name}: the new chapter is not empty`);
      if (!e.shown) failures.push(`${name}: the page did not open in ${view} view`);
      // The box sits at the bottom of the pane exactly as with messages (ChatGPT's new chat keeps its box at the bottom).
      else if (!e.composer || !e.pane || !near(e.composer.b, e.pane.b)) failures.push(`${name}: the message box ends at ${e.composer?.b.toFixed(1)}px, the pane at ${e.pane?.b.toFixed(1)}px (it floats)`);
      const m = await evaluate(MEASURE);
      check(name, m, view, view === 'output');
      if (view !== 'output' && !m.starters) failures.push(`${name}: no starters above the box`);
      checkHead(name, e.head);
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
    // Two attached files in the box (dropped on it, uploaded to the playground's Sources): the chips stay inside the box,
    // above its controls, and the box stays pinned and on the column's edges.
    for (const w of WIDTHS) for (const view of ['chat', 'split', 'output']) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await evaluate(`localStorage.setItem('al.chat.${projectId}.define', JSON.stringify({ view: '${view}', share: 0.618 })); true`);
      const name = `define attachments ${view} ${w}`;
      await load(`${base}/p/${encodeURIComponent(projectId)}/define`, '.composer-box');
      await evaluate(`(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['# Interviews\\n\\nTeachers want partial credit.'], 'teacher-interviews-${w}-${view}.md', { type: 'text/markdown' }));
        dt.items.add(new File(['Competitor pricing ${w} ${view}'], 'a-much-longer-file-name-for-competitor-pricing-${w}-${view}.txt', { type: 'text/plain' }));
        const box = document.querySelector('.composer-box');
        for (const t of ['dragenter', 'dragover', 'drop']) box.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      for (let i = 0; i < 40 && (await evaluate(`document.querySelectorAll('.composer-files .file-chip:not(.is-busy)').length`)) < 2; i++) await sleep(100);
      const m = await evaluate(MEASURE);
      cases++;
      if (m.files.length !== 2) failures.push(`${name}: ${m.files.length} attachment chips (expected 2)`);
      check(name, m, view, view === 'output');
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
  }
  // Build (Phase 4).
  const tickets = (await api(`/projects/${encodeURIComponent(projectId)}/tickets`)).tickets ?? [];
  const awaiting = tickets.find(t => t.latest?.mergeStatus === 'awaiting_owner');
  if (!awaiting) failures.push('build: the seed has no ticket waiting for a merge');
  const buildUrl = v => `${base}/p/${encodeURIComponent(projectId)}/build/${v}`;
  for (const w of WIDTHS) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    for (const mode of MODES) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
      const name = `build ${w} ${mode}`;
      const fail = msg => failures.push(`${name}: ${msg}`);
      const h = (v, want, what) => { if (v == null) fail(`no ${what}`); else if (!near(v, want)) fail(`${what} is ${v.toFixed(1)}px (expected ${want})`); };
      if (awaiting) {
        await evaluate(`localStorage.removeItem('al.split.build-agents'); true`);
        await load(buildUrl(`tickets/t/${encodeURIComponent(awaiting.id)}`), '.cd-line');
        const m = await evaluate(`(() => {
          const r = e => { if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, h: b.height, w: b.width }; };
          const q = s => document.querySelector(s);
          const shown = e => e && e.getClientRects().length > 0;
          const line = q('.tv-need.is-merge .tv-need-line');
          const acts = line ? [...line.querySelectorAll('.tv-need-actions .btn')].map(r) : [];
          // The tallest open file: scroll its header 60px past the top; it must stay at the top of the files.
          const files = [...document.querySelectorAll('.cd-file')].filter(f => f.querySelector('.cd-table'));
          const file = files.sort((x, y) => y.getBoundingClientRect().height - x.getBoundingClientRect().height)[0];
          const sc = q('.cd-scroll'); const head = file?.querySelector('.cd-file-head') ?? null;
          const before = head ? head.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
          if (sc && head) sc.scrollTop += before + 60;
          const stuck = head ? head.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
          return { list: r(q('.bt-list')), filter: r(q('.bt-filter')), tv: r(q('.tv')), tabs: r(q('.tv-tabs')), line: r(line), acts,
            rows: [...document.querySelectorAll('.cd-line')].slice(0, 8).filter(e => e.querySelector('code').getClientRects().length === 1).map(e => e.getBoundingClientRect().height),
            code: q('.cd-table') ? parseFloat(getComputedStyle(q('.cd-table')).fontSize) : null, head: r(head), before, stuck,
            tree: shown(q('.cd-tree')) ? r(q('.cd-tree')) : null, treeRow: shown(q('.cd-tree-file')) ? r(q('.cd-tree-file')) : null };
        })()`);
        cases++;
        checkHead(`${name} ticket, no run`, await evaluate(HEAD));
        h(m.list?.w, 320, 'the ticket list');
        h(m.filter?.h, 45, 'the list\'s filter bar');
        h(m.tabs?.h, 40, 'the ticket tabs');
        h(m.line?.h, 44, 'the merge decision line');
        if (m.acts.length !== 2) fail(`the merge line has ${m.acts.length} actions (expected Send back and the merge button)`);
        for (const a of m.acts) if (a.r > m.tv.r + TOL || a.t < m.line.t - TOL || a.t + a.h > m.line.t + m.line.h + TOL) fail(`a merge action ${a.l.toFixed(1)}–${a.r.toFixed(1)} leaves the line`);
        if (!m.rows.length) fail('no diff rows'); else for (const x of m.rows) if (!near(x, 24)) { fail(`a diff row is ${x.toFixed(1)}px (expected 24)`); break; }
        h(m.code, 12, 'diff code');
        h(m.head?.h, 44, 'the file header');
        if (m.stuck == null || !near(m.stuck, 0)) fail(`the file header does not stick (at ${m.stuck?.toFixed(1)}px after scrolling)`);
        const wantTree = m.tv.w >= 960;
        if (wantTree && !m.tree) fail(`no file tree in a ${m.tv.w.toFixed(0)}px ticket`);
        if (!wantTree && m.tree) fail(`a file tree in a ${m.tv.w.toFixed(0)}px ticket (< 960)`);
        if (m.tree) { h(m.tree.w, 320, 'the file tree'); h(m.treeRow?.h, 32, 'a file tree row'); }
      }
      await load(buildUrl('agents'), '.tt-row');
      await evaluate(`[...document.querySelectorAll('.ba-main .tt-row')].find(r => r.getAttribute('aria-level') === '2')?.click(); true`);
      await sleep(600);
      const a = await evaluate(`(() => {
        const r = e => { if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, h: b.height, w: b.width }; };
        const q = s => document.querySelector(s);
        const one = [...document.querySelectorAll('.ba-main .tt-row')].filter(e => !e.querySelector('.tt-peek')).slice(0, 6).map(e => e.getBoundingClientRect().height);
        const sc = q('.ba-main'); const th = q('.ba-main .tt-head');
        if (sc) sc.scrollTop = 200;
        return { rows: one, head: r(th), headTop: th && getComputedStyle(th).display !== 'none' ? th.getBoundingClientRect().top - sc.getBoundingClientRect().top : null, tt: r(q('.ba-main .tt')),
          main: r(q('.sv-main')), panel: r(q('.sv-panel')), root: r(q('.sv')), ph: r(q('.sv-panel-head')), btn: r(q('.sv-panel-head .icon-btn')) };
      })()`);
      cases++;
      for (const x of a.rows) if (!near(x, 32)) { fail(`an Agents row is ${x.toFixed(1)}px (expected 32)`); break; }
      if (a.tt && a.tt.w > 1280 + TOL) fail(`the Agents table is ${a.tt.w.toFixed(0)}px (> 1280)`);
      if (a.headTop !== null && !near(a.headTop, 0)) fail(`the Agents header row does not stick (at ${a.headTop.toFixed(1)}px)`);
      if (w >= 1180) {
        if (!a.panel) fail('no transcript panel');
        else {
          const want = Math.min(Math.max(360, 0.5 * a.root.w), Math.max(360, Math.min(760, a.root.w - 480)));
          if (Math.abs(a.panel.w - want) > 1) fail(`the transcript panel is ${a.panel.w.toFixed(1)}px (expected ${want.toFixed(1)}, 50% within 360–760)`);
          h(a.ph?.h, 45, 'the panel header'); h(a.btn?.h, 28, 'a panel header control');
          if (a.btn && a.ph && !near(a.ph.r - a.btn.r, 8)) fail(`the panel header's right inset is ${(a.ph.r - a.btn.r).toFixed(1)}px (expected 8)`);
        }
        await load(buildUrl('cto'), '.bc-side');
        const c = await evaluate(`(() => { const p = document.querySelector('.sv-panel'); const row = document.querySelector('.bc-row'); return { w: p?.getBoundingClientRect().width ?? null, row: row?.getBoundingClientRect().height ?? null }; })()`);
        cases++;
        h(c.w, 320, 'the CTO side panel');
        h(c.row, 32, 'a Decisions row');
      }
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
  }
  // The Build header at 1100 (below the other widths' folds), without a run: no overlap, the Run control keeps its word.
  if (awaiting) for (const mode of MODES) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
    const name = `build 1100 ${mode} ticket, no run`;
    await load(buildUrl(`tickets/t/${encodeURIComponent(awaiting.id)}`), '.cd-line');
    const hd = await evaluate(HEAD);
    cases++;
    checkHead(name, hd);
    if (!(await evaluate(`(() => { const l = document.querySelector('.page-head .run-ctl .run-ctl-label'); return !!l && l.getClientRects().length > 0; })()`))) failures.push(`${name}: the Run control lost its word (one Run control everywhere)`);
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-').replaceAll(',', '')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }
  // The Build header with a run of the product in progress (a real process: the playground runs it like the app does).
  if (awaiting) {
    const pid = encodeURIComponent(projectId);
    await api(`/projects/${pid}/run/config`, { method: 'PUT', body: JSON.stringify({ command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], env: {}, url: 'http://127.0.0.1:9/' }) });
    await api(`/projects/${pid}/run/start`, { method: 'POST', body: JSON.stringify({ target: 'main' }) });
    let state = null;
    for (let i = 0; i < 100 && state !== 'running'; i++) { await sleep(150); state = (await api(`/projects/${pid}/run`)).targets?.find(t => t.target === 'main')?.state ?? null; }
    if (state !== 'running') failures.push(`build header with a run: the run did not start (${state})`);
    for (const w of [1100, ...WIDTHS]) for (const mode of MODES) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
      const name = `build ${w} ${mode} ticket, run in progress`;
      await load(buildUrl(`tickets/t/${encodeURIComponent(awaiting.id)}`), '.run-ctl[role="status"]');
      const hd = await evaluate(HEAD);
      cases++;
      if (!hd?.kids.some(k => k.name === 'run-ctl')) failures.push(`${name}: no Run control in the header`);
      checkHead(name, hd);
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name.replaceAll(' ', '-').replaceAll(',', '')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    }
    await api(`/projects/${pid}/run/stop`, { method: 'POST', body: JSON.stringify({ target: 'main' }) });
  }
} finally {
  ws.close();
  stopAll();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

if (errors.length) console.log(`Page errors (${errors.length}), first: ${errors[0]}`);
if (failures.length) {
  console.log(`✖ ${failures.length} failure(s) in ${cases} cases:`);
  for (const f of failures) console.log('  ' + f);
  process.exit(1);
}
console.log(`✓ layout: ${cases} cases (3 widths × 3 views × 2 modes × 2 scrollbar kinds, Define/Design/Plan, their other output views, and the CTO; an empty chapter in every view; two attached files; the spec and the Technical design with their Notes panel and the spec without it (text ≥ 480px); tabbed documents with a 40-character title; Build's tickets, diff, agents and panels, and its header with and without a run; A1: nothing scrollable ends under the floating box, also at 1100px and with Plan's details) — all edges agree; outputs within the 90px chrome budget, one-row bars, one strong action; header parts never overlap; the message box's controls on one line; document names ≥ 20ch`);
