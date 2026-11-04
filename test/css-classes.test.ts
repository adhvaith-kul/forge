// Every class a component puts on an element must be defined by some stylesheet, or be an explicit hook listed below with
// its reason. Catches styles lost when a rule is renamed or deleted (e.g. the Tickets list kept `org-meta` after chart v1's
// rules were removed, so its facts ran together).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

/** Classes used only as JavaScript hooks, never styled, each with why it exists. */
export const CLASS_HOOKS: Record<string, string> = {
  'lane-head': 'querySelector hook: LaneGrid counts the column heads out of view',
  'run-ctl-label': 'querySelector hook: check-layout asserts the Run control keeps its words in the Build header (one Run control everywhere)',
};

/** State modifiers on a styled base class (styled as `.base.is-x` or not at all). */
const STATE = /^(is|has)-/;

/** Drops string operands of === / !== comparisons (values being tested, not classes). */
const stripComparisons = (s: string) => s.replace(/[!=]==?\s*'[^']*'/g, '').replace(/'[^']*'\s*[!=]==?/g, '');

interface Use { cls: string; prefix: boolean; file: string }

/** Class tokens a component sets: className literals, static parts of className templates, and cx(...) class arguments. */
export function classesUsed(src: string, file = ''): Use[] {
  const out: Use[] = [];
  const add = (s: string, prefixAtEnd = false) => {
    const toks = s.split(/\s+/).filter(Boolean);
    toks.forEach((t, i) => { if (/^[a-zA-Z_][\w-]*$/.test(t)) out.push({ cls: t, prefix: prefixAtEnd && i === toks.length - 1, file }); });
  };
  for (const m of src.matchAll(/className="([^"]*)"/g)) add(m[1]);
  for (const m of src.matchAll(/className=\{'([^']*)'\}/g)) add(m[1]);
  for (const m of src.matchAll(/className=\{`([^`]*)`\}/g)) {
    // `base ${x}`, `msg ${a ? 'x' : 'y'}`, `pane-${mode}`: static parts are classes; a part glued to ${…} is a prefix.
    const tpl = m[1];
    for (const e of tpl.matchAll(/\$\{([^}]*)\}/g)) for (const q of stripComparisons(e[1]).matchAll(/'([^']*)'/g)) add(q[1]);
    const parts = tpl.split(/\$\{[^}]*\}/);
    parts.forEach((p, i) => {
      const glued = i < parts.length - 1 && /[\w-]$/.test(p) && !/\s$/.test(p);
      const startsGlued = i > 0 && /^[\w-]/.test(p);
      const toks = p.trim().split(/\s+/).filter(Boolean);
      toks.forEach((t, j) => {
        if (startsGlued && j === 0) return;           // the tail of a dynamic class
        out.push({ cls: t, prefix: glued && j === toks.length - 1, file });
      });
    });
  }
  // cx(...) arguments: string literals that are classes, not operands of a comparison.
  let i = 0;
  while ((i = src.indexOf('cx(', i)) >= 0) {
    let depth = 0, j = i + 2;
    for (; j < src.length; j++) { if (src[j] === '(') depth++; else if (src[j] === ')' && --depth === 0) break; }
    const args = stripComparisons(src.slice(i + 3, j)).replace(/`[^`]*`/g, '');
    for (const q of args.matchAll(/'([^']*)'/g)) add(q[1]);
    i = j;
  }
  return out;
}

function definedClasses(css: string): Set<string> {
  return new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(m => m[1]));
}

export function orphanClasses(): { cls: string; files: string[] }[] {
  const files = walk(ROOT);
  const defined = definedClasses(files.filter(f => f.endsWith('.css')).map(f => fs.readFileSync(f, 'utf8')).join('\n'));
  const all = [...defined];
  const found = new Map<string, Set<string>>();
  for (const f of files.filter(f => /\.tsx$/.test(f))) {
    for (const u of classesUsed(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f))) {
      if (STATE.test(u.cls) || u.cls in CLASS_HOOKS) continue;
      const ok = u.prefix ? all.some(c => c.startsWith(u.cls)) : defined.has(u.cls);
      if (ok) continue;
      if (!found.has(u.cls)) found.set(u.cls, new Set());
      found.get(u.cls)!.add(u.file);
    }
  }
  return [...found].map(([cls, fs_]) => ({ cls, files: [...fs_] })).sort((a, b) => a.cls.localeCompare(b.cls));
}

test('extractor: literals, template static parts and prefixes, cx class arguments but not comparison operands', () => {
  const u = (s: string) => classesUsed(s).map(x => (x.prefix ? `${x.cls}*` : x.cls));
  assert.deepEqual(u('<b className="a b" />'), ['a', 'b']);
  assert.deepEqual(u('<b className={`msg ${o ? \'x\' : \'y\'} pane-${m}`} />'), ['x', 'y', 'msg', 'pane-*']);
  assert.deepEqual(u("cx('btn', size === 'sm' && 'btn-sm', on ? 'is-on' : null, `t-${k}`)"), ['btn', 'btn-sm', 'is-on']);
  assert.deepEqual(u("<b className={'one'} />"), ['one']);
  assert.deepEqual(u('<b className={`app${v === \'main\' ? \' wide\' : \'\'}`} />'), ['wide', 'app*']);
});

test('every class a component uses is styled by some stylesheet or listed as a hook with its reason', () => {
  const orphans = orphanClasses();
  assert.deepEqual(orphans, [], `classes used but defined nowhere (style them with a shared component/token, list them in CLASS_HOOKS with a reason, or remove them):\n${orphans.map(o => `  ${o.cls}  (${o.files.join(', ')})`).join('\n')}`);
});

test('every listed hook is still used somewhere (no stale allowlist entries)', () => {
  const src = walk(ROOT).filter(f => /\.tsx?$/.test(f)).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  for (const cls of Object.keys(CLASS_HOOKS)) assert.ok(new RegExp(`(^|[^\\w-])${cls}([^\\w-]|$)`).test(src), `${cls} is listed as a hook but no longer used`);
});

/** Classes styled for markup that is not ours (each with why it is kept). */
const FOREIGN = /^hljs-/; // highlight.js puts these on highlighted code (Markdown code blocks)

/**
 * Dead rules, the other way round: every class a stylesheet styles is set by some component — named literally (in a
 * className, cx(...) or any string) or built from a prefix a template fills (`tone-${x}` keeps every `.tone-…`).
 */
export function deadClasses(): { cls: string; files: string[] }[] {
  const files = walk(ROOT);
  const src = files.filter(f => /\.tsx?$/.test(f)).map(f => fs.readFileSync(f, 'utf8')).join('\n') + fs.readFileSync(path.join(ROOT, '..', 'index.html'), 'utf8');
  const prefixes = new Set([...src.matchAll(/([a-zA-Z_][\w-]*-)\$\{/g)].map(m => m[1]));
  const out = new Map<string, Set<string>>();
  for (const f of files.filter(f => f.endsWith('.css'))) {
    for (const cls of definedClasses(fs.readFileSync(f, 'utf8').replace(/url\([^)]*\)/g, ''))) {
      if (FOREIGN.test(cls) || /^\d/.test(cls)) continue;
      if (new RegExp(`(^|[^\\w-])${cls.replace(/[-]/g, '\\-')}([^\\w-]|$)`).test(src)) continue;
      if ([...prefixes].some(p => cls.startsWith(p))) continue;
      if (!out.has(cls)) out.set(cls, new Set());
      out.get(cls)!.add(path.relative(ROOT, f));
    }
  }
  return [...out].map(([cls, fs_]) => ({ cls, files: [...fs_] })).sort((a, b) => a.cls.localeCompare(b.cls));
}

test('every class a stylesheet styles is used by some component (no dead rules)', () => {
  const dead = deadClasses();
  assert.deepEqual(dead, [], `classes styled but used nowhere (delete their rules):\n${dead.map(d => `  ${d.cls}  (${d.files.join(', ')})`).join('\n')}`);
});
