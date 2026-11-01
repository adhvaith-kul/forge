// Generates web/src/styles/palettes.css from the official palettes, enforcing WCAG AA (4.5:1) for every text role.
// A colour that falls short is shaded in 4% steps (dark modes: toward the variant's own foreground; light modes: toward
// black, keeping the hue) until it passes; every adjustment is printed (docs/DESIGN.md → Colour).
// Light modes keep each scheme's accents and inks but sit on near-white surfaces (LIGHT_SURFACES below): the upstream
// light backgrounds are lavender, cream or grey washes within a few percent of each other, so hierarchy collapsed.
// Usage: node web/tools/palettes.mjs [out=web/src/styles/palettes.css]
import fs from 'node:fs';
const hex = h => h.replace('#', '').match(/../g).map(x => parseInt(x, 16));
const toHex = rgb => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const lum = h => { const [r, g, b] = hex(h).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
const cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
const mix = (a, b, t) => toHex(hex(a).map((v, i) => v + (hex(b)[i] - v) * t));
const adjustments = [];
function ensure(name, role, color, bgs, toward, min = 4.5) {
  let c = color, t = 0;
  while (bgs.some(bg => cr(c, bg) < min) && t < 1) { t += .04; c = mix(color, toward, t); }
  if (c !== color) adjustments.push(`${name} ${role}: ${color} → ${c} (${Math.round(t * 100)}% toward ${toward}; min ${bgs.map(bg => cr(c, bg).toFixed(2)).join('/')})`);
  return c;
}
// Official palettes (MIT): folke/tokyonight.nvim, rebelot/kanagawa.nvim, catppuccin/catppuccin.
const V = {
  'tokyonight-dark': { label: 'Tokyo Night (Night)', desk: '#16161E', canvas: '#1A1B26', surface: '#1F2335', hover: '#292E42', line: '#292E42', lineStrong: '#3B4261',
    frame: '#3B4261', ink: '#C0CAF5', ink2: '#A9B1D6', ink3: '#737AA2', accent: '#7AA2F7', accent2: '#BB9AF7', info: '#7DCFFF',
    approved: '#9ECE6A', draft: '#E0AF68', danger: '#F7768E', sel: '#283457', selInk: '#C0CAF5', accentInk: '#1A1B26',
    syn: { kw: '#BB9AF7', str: '#9ECE6A', num: '#FF9E64', fn: '#7AA2F7', type: '#2AC3DE', comment: '#565F89', attr: '#73DACA' },
    avatars: ['#7AA2F7', '#1ABC9C', '#BB9AF7', '#E0AF68', '#9ECE6A', '#FF9E64'], series: ['#FF9E64', '#9ECE6A', '#7AA2F7', '#BB9AF7'], avatarInk: '#1A1B26' },
  'tokyonight-light': { label: 'Tokyo Night (Day)', desk: '#D0D5E3', canvas: '#E1E2E7', surface: '#D0D5E3', hover: '#C4C8DA', line: '#C4C8DA', lineStrong: '#A8AECB',
    frame: '#A8AECB', ink: '#3760BF', ink2: '#6172B0', ink3: '#68709A', accent: '#2E7DE9', accent2: '#9854F1', info: '#007197',
    approved: '#587539', draft: '#8C6C3E', danger: '#C64343', sel: '#B7C1E3', selInk: '#3760BF', accentInk: '#E1E2E7',
    syn: { kw: '#9854F1', str: '#587539', num: '#B15C00', fn: '#2E7DE9', type: '#188092', comment: '#848CB5', attr: '#387068' },
    avatars: ['#2E7DE9', '#118C74', '#9854F1', '#8C6C3E', '#587539', '#B15C00'], series: ['#B15C00', '#587539', '#2E7DE9', '#9854F1'], avatarInk: '#FFFFFF' },
  'kanagawa-dark': { label: 'Kanagawa (Wave)', desk: '#16161D', canvas: '#1F1F28', surface: '#2A2A37', hover: '#363646', line: '#2A2A37', lineStrong: '#54546D',
    frame: '#54546D', ink: '#DCD7BA', ink2: '#C8C093', ink3: '#938AA9', accent: '#7E9CD8', accent2: '#957FB8', info: '#7FB4CA',
    approved: '#98BB6C', draft: '#E6C384', danger: '#E46876', sel: '#223249', selInk: '#DCD7BA', accentInk: '#1F1F28',
    syn: { kw: '#957FB8', str: '#98BB6C', num: '#D27E99', fn: '#7E9CD8', type: '#7AA89F', comment: '#727169', attr: '#E6C384' },
    avatars: ['#7E9CD8', '#7AA89F', '#957FB8', '#C0A36E', '#98BB6C', '#FFA066'], series: ['#FFA066', '#98BB6C', '#7E9CD8', '#957FB8'], avatarInk: '#1F1F28' },
  'kanagawa-light': { label: 'Kanagawa (Lotus)', desk: '#E7DBA0', canvas: '#F2ECBC', surface: '#E5DDB0', hover: '#DCD5AC', line: '#DCD5AC', lineStrong: '#A09CAC',
    frame: '#A09CAC', ink: '#545464', ink2: '#716E61', ink3: '#8A8980', accent: '#4D699B', accent2: '#624C83', info: '#5A7785',
    approved: '#6F894E', draft: '#836F4A', danger: '#C84053', sel: '#C9CBD1', selInk: '#43436C', accentInk: '#F2ECBC',
    syn: { kw: '#624C83', str: '#6F894E', num: '#B35B79', fn: '#4D699B', type: '#597B75', comment: '#8A8980', attr: '#836F4A' },
    avatars: ['#4D699B', '#597B75', '#624C83', '#836F4A', '#6F894E', '#C84053'], series: ['#CC6D00', '#6F894E', '#4D699B', '#624C83'], avatarInk: '#F2ECBC' },
  'catppuccin-dark': { label: 'Catppuccin (Mocha)', desk: '#11111B', canvas: '#1E1E2E', surface: '#181825', hover: '#313244', line: '#313244', lineStrong: '#45475A',
    frame: '#45475A', ink: '#CDD6F4', ink2: '#BAC2DE', ink3: '#9399B2', accent: '#CBA6F7', accent2: '#89B4FA', info: '#74C7EC',
    approved: '#A6E3A1', draft: '#F9E2AF', danger: '#F38BA8', sel: '#45475A', selInk: '#CDD6F4', accentInk: '#1E1E2E',
    syn: { kw: '#CBA6F7', str: '#A6E3A1', num: '#FAB387', fn: '#89B4FA', type: '#F9E2AF', comment: '#9399B2', attr: '#94E2D5' },
    avatars: ['#89B4FA', '#94E2D5', '#CBA6F7', '#F9E2AF', '#A6E3A1', '#FAB387'], series: ['#FAB387', '#A6E3A1', '#89B4FA', '#CBA6F7'], avatarInk: '#1E1E2E' },
  'catppuccin-light': { label: 'Catppuccin (Latte)', desk: '#DCE0E8', canvas: '#EFF1F5', surface: '#E6E9EF', hover: '#CCD0DA', line: '#CCD0DA', lineStrong: '#BCC0CC',
    frame: '#ACB0BE', ink: '#4C4F69', ink2: '#5C5F77', ink3: '#6C6F85', accent: '#8839EF', accent2: '#1E66F5', info: '#209FB5',
    approved: '#40A02B', draft: '#DF8E1D', danger: '#D20F39', sel: '#CCD0DA', selInk: '#4C4F69', accentInk: '#EFF1F5',
    syn: { kw: '#8839EF', str: '#40A02B', num: '#FE640B', fn: '#1E66F5', type: '#DF8E1D', comment: '#7C7F93', attr: '#179299' },
    avatars: ['#1E66F5', '#179299', '#8839EF', '#DF8E1D', '#40A02B', '#E64553'], series: ['#FE640B', '#40A02B', '#1E66F5', '#8839EF'], avatarInk: '#FFFFFF' },
};
// Light modes: near-white canvas (the page), the sidebar and surfaces a step darker, the desk darker again; the selection
// a soft tint of the scheme's accent. Each keeps a trace of its scheme's hue (Tokyo Night cool, Kanagawa warm, Catppuccin
// neutral). Needs-you amber is one orange-amber (not the upstream olive/brown), and `fills` are the saturated hues the
// tints are mixed from (tokens.css), so draft, diff and status tints read as their colour on white.
const LIGHT_SURFACES = {
  'tokyonight-light': { desk: '#E6E9F1', canvas: '#FBFBFD', surface: '#F3F4F8', sidebar: '#F3F4F8', hover: '#E8EBF3', line: '#E1E4ED', lineStrong: '#C9CEDF', frame: '#D3D7E4' },
  'kanagawa-light': { desk: '#ECE7D8', canvas: '#FCFBF7', surface: '#F5F2E9', sidebar: '#F5F2E9', hover: '#ECE8DA', line: '#E6E1D2', lineStrong: '#CEC7B2', frame: '#D8D2BF' },
  'catppuccin-light': { desk: '#E7E9EE', canvas: '#FBFBFC', surface: '#F3F4F7', sidebar: '#F3F4F7', hover: '#E9EBF0', line: '#E3E5EB', lineStrong: '#CCD0DA', frame: '#D4D7DF' },
};
const LIGHT_AMBER = '#C2620A';
const LIGHT_FILLS = { draft: '#F5A524', approved: '#2DA44E', danger: '#E5484D', info: '#0EA5E9' };
const TINT = { dark: 13, light: 16 };   // % of the fill mixed into the canvas for a tint (tokens.css --tint-pct)

let css = `/* Colour palettes: generated by web/tools/palettes.mjs (do not edit by hand) from the official palettes (all MIT):
   Tokyo Night — github.com/folke/tokyonight.nvim · Kanagawa — github.com/rebelot/kanagawa.nvim · Catppuccin — github.com/catppuccin/catppuccin.
   Text roles are verified for WCAG AA (≥4.5:1 on canvas and surface); colours that fell short were shaded by the
   smallest step that passes (dark: toward the variant's own foreground; light: toward black, keeping the hue). Light modes use
   near-white surfaces, one orange-amber for "needs you" and saturated fills for tints (palettes.mjs LIGHT_SURFACES). Components
   use only the semantic tokens. */\n`;
const report = [];
for (const [key, upstream] of Object.entries(V)) {
  const [palette, mode] = key.split('-');
  const v = mode === 'light' ? { ...upstream, ...LIGHT_SURFACES[key], draft: LIGHT_AMBER } : { ...upstream, sidebar: upstream.canvas };
  const fills = mode === 'light' ? LIGHT_FILLS : { draft: v.draft, approved: v.approved, danger: v.danger, info: v.info };
  // A tint as tokens.css mixes it, so text that sits on a tint (the amber "n to you" badge) is checked on it too.
  const tintOf = c => mix(v.canvas, c, TINT[mode] / 100);
  if (mode === 'light') {
    // Selection: a soft tint of the accent (upstream used a grey-violet that read as a pale wash).
    v.sel = mix(v.canvas, v.accent, .14);
  }
  const bgs = [v.canvas, v.surface];
  const t = { ...v, syn: { ...v.syn } };
  const shade = mode === 'dark' ? v.ink : '#000000';
  for (const role of ['ink', 'ink2', 'ink3', 'accent', 'accent2', 'info', 'approved', 'draft', 'danger']) t[role] = ensure(key, role, v[role], bgs, role === 'ink' ? (mode === 'dark' ? '#FFFFFF' : '#000000') : shade);
  // The amber also sits on its own tint (the "n to you" badges) and on the sidebar.
  t.draft = ensure(key, 'draft on its tint', t.draft, [...bgs, v.sidebar, tintOf(fills.draft)], shade);
  // Light modes: a real emphasis ladder. The upstream light palettes put ink, ink-2 and ink-3 within ~1.05–1.3:1 of each
  // other (and Tokyo Night Day's ink is nearly its link blue), so "dimmed" text did not read as dimmer. Ink is shaded
  // toward black (keeping its hue) to ≈9:1; ink-2 and ink-3 are ink mixed toward the canvas down to ≈6.5:1 and ≈5:1 —
  // every step still ≥4.5:1 on canvas and surface. Dark modes already step 1.3–1.7 and are left as upstream.
  if (mode === 'light') {
    const towardBlack = (c, target) => { let x = c, k = 0; while (cr(x, v.canvas) < target && k < 1) { k += .01; x = mix(c, '#000000', k); } return x; };
    const towardCanvas = (c, target) => { let best = c; for (let k = .01; k < 1; k += .01) { const x = mix(c, v.canvas, k); if (cr(x, v.canvas) >= target && cr(x, v.surface) >= 4.5) best = x; else break; } return best; };
    const ink = towardBlack(v.ink, 9);
    const ladder = { ink, ink2: towardCanvas(ink, 6.5), ink3: towardCanvas(ink, 5) };
    for (const [role, c] of Object.entries(ladder)) if (c !== t[role]) adjustments.push(`${key} ${role} (ladder): ${v[role]} → ${c} (${cr(c, v.canvas).toFixed(2)} on canvas / ${cr(c, v.surface).toFixed(2)} on surface)`);
    Object.assign(t, ladder);
  }
  // Selected rows keep the body ink where upstream used the ink colour for them.
  t.selInk = ensure(key, 'selection text', v.selInk === v.ink ? t.ink : v.selInk, [v.sel], mode === 'dark' ? '#FFFFFF' : '#000000');
  t.accentInk = ensure(key, 'text on accent', v.accentInk, [t.accent], mode === 'dark' ? '#000000' : '#FFFFFF');
  for (const k of Object.keys(v.syn)) t.syn[k] = ensure(key, `code ${k}`, v.syn[k], [v.surface], shade);
  t.avatarNames = v.avatars.map((c, i) => ensure(key, `participant ${i + 1} (name)`, c, [v.canvas], shade));
  t.avatarInk = ensure(key, 'avatar initials', v.avatarInk, v.avatars, mode === 'dark' ? '#000000' : '#FFFFFF', 3);
  report.push(`${key}: ink ${cr(t.ink, v.canvas).toFixed(1)} · ink-2 ${cr(t.ink2, v.canvas).toFixed(1)} · ink-3 ${cr(t.ink3, v.canvas).toFixed(1)} (steps ${cr(t.ink, t.ink2).toFixed(2)} / ${cr(t.ink2, t.ink3).toFixed(2)}) · accent ${cr(t.accent, v.canvas).toFixed(1)} · approved ${cr(t.approved, v.canvas).toFixed(1)} · draft ${cr(t.draft, v.canvas).toFixed(1)} · danger ${cr(t.danger, v.canvas).toFixed(1)}`);
  const sel = `:root[data-palette="${palette}"][data-mode="${mode}"]`;
  const body = `
  --desk: ${v.desk}; --canvas: ${v.canvas}; --surface: ${v.surface}; --surface-hover: ${v.hover}; --sidebar: ${v.sidebar};
  --line: ${v.line}; --line-strong: ${v.lineStrong}; --frame: ${v.frame};
  --ink: ${t.ink}; --ink-2: ${t.ink2}; --ink-3: ${t.ink3};
  --accent: ${t.accent}; --accent-2: ${t.accent2}; --accent-ink: ${t.accentInk}; --info: ${t.info};
  --approved: ${t.approved}; --draft: ${t.draft}; --danger: ${t.danger};
  --draft-fill: ${fills.draft}; --approved-fill: ${fills.approved}; --danger-fill: ${fills.danger}; --info-fill: ${fills.info}; --tint-pct: ${TINT[mode]}%;
  --sel-bg: ${v.sel}; --sel-ink: ${t.selInk};
  --syn-keyword: ${t.syn.kw}; --syn-string: ${t.syn.str}; --syn-number: ${t.syn.num}; --syn-function: ${t.syn.fn};
  --syn-type: ${t.syn.type}; --syn-comment: ${t.syn.comment}; --syn-attr: ${t.syn.attr};
${v.avatars.map((c, i) => `  --avatar-${i + 1}: ${c}; --avatar-${i + 1}-name: ${t.avatarNames[i]};`).join('\n')}
  --avatar-ink: ${t.avatarInk};
${v.series.map((c, i) => `  --series-${i + 1}: ${c};`).join(' ')}
  color-scheme: ${mode};`;
  css += `\n/* ${v.label} */\n${sel} {${body}\n}\n`;
  if (key === 'tokyonight-dark') css += `/* Before the app script runs: Tokyo Night following the system scheme. */\n:root:not([data-mode]) {${body}\n}\n`;
  if (key === 'tokyonight-light') css += `@media (prefers-color-scheme: light) {\n  :root:not([data-mode]) {${body.replace(/\n/g, '\n  ')}\n  }\n}\n`;
}
fs.writeFileSync(process.argv[2] ?? 'web/src/styles/palettes.css', css);
console.log(report.join('\n'));
console.log('--- adjustments ---\n' + (adjustments.join('\n') || 'none'));
