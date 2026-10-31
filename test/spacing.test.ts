// Spacing (docs/DESIGN.md → Spacing): every margin, padding and gap comes from a token, a whole `ch`, or 0. Raw pixel
// values are allowed only as border compensation inside calc() (e.g. calc(2ch - 1px), so a 1px rule keeps text on the
// grid) and in the token definitions themselves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const sheets = [path.join(web, 'styles', 'app.css'), path.join(web, 'styles', 'base.css'), path.join(web, 'ui', 'ui.css')];

test('no raw pixel spacing outside tokens (border compensation in calc() excepted)', () => {
  const bad: string[] = [];
  for (const f of sheets) {
    const css = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
    css.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/(?:^|[\s;{])((?:margin|padding|gap|row-gap|column-gap)(?:-[a-z]+)?)\s*:\s*([^;}]+)/g)) {
        const value = m[2].replace(/calc\([^()]*-\s*[12]px\s*\)/g, '');
        if (/(?<![\w-])\d+(?:\.\d+)?px/.test(value)) bad.push(`${path.relative(web, f)}:${i + 1}: ${m[1]}: ${m[2].trim()}`);
      }
    });
  }
  assert.deepEqual(bad, []);
});
