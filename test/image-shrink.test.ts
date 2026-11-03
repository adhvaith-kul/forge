// Shrinking large images before upload (docs/DESIGN.md → Attachments → Images; owner, Nov 2026): one fixed rule, pure
// (uploads.ts shrinkPlan) — dimensions, size and type in; keep / scale / re-encode / refuse out. imageShrink.ts only draws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JPEG_FALLBACKS, MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, firstWithin, renameFor, shrinkPlan, typeProblem, uploadProblem } from '../web/src/uploads.ts';

const MB = 1024 * 1024;
const plan = (mime: string, width: number, height: number, size: number) => shrinkPlan({ name: 'shot.x', mime, width, height, size });

test('within 2000px and 3.75 MB: kept unchanged (every type, at the limits exactly)', () => {
  assert.equal(MAX_IMAGE_SIDE, 2000);
  for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    assert.deepEqual(plan(mime, 800, 600, MB), { action: 'keep' }, mime);
    assert.deepEqual(plan(mime, 2000, 2000, MAX_IMAGE_BYTES), { action: 'keep' }, `${mime} at the limits`);
  }
});

test('a long side over 2000px is scaled to 2000px, keeping the ratio; its own format first, then JPEG 0.85 and 0.7', () => {
  assert.deepEqual(plan('image/png', 3024, 1964, MB), { action: 'scale', width: 2000, height: 1299,
    attempts: [{ mime: 'image/png' }, { mime: 'image/jpeg', quality: 0.85 }, { mime: 'image/jpeg', quality: 0.7 }] });
  assert.deepEqual(plan('image/jpeg', 3000, 4000, 2 * MB), { action: 'scale', width: 1500, height: 2000,
    attempts: [{ mime: 'image/jpeg', quality: 0.9 }, ...JPEG_FALLBACKS] });
  const w = plan('image/webp', 2001, 10, 100);
  assert.equal(w.action, 'scale');
  assert.deepEqual(w.action === 'scale' && [w.width, w.height, w.attempts[0]], [2000, 10, { mime: 'image/webp', quality: 0.9 }]);
  // Never a zero side.
  const thin = plan('image/png', 50_000, 1, 100);
  assert.deepEqual(thin.action === 'scale' && [thin.width, thin.height], [2000, 1]);
});

test('within 2000px but over 3.75 MB: re-encoded at its own size, same attempts', () => {
  assert.deepEqual(plan('image/png', 1800, 1200, MAX_IMAGE_BYTES + 1), { action: 're-encode', width: 1800, height: 1200,
    attempts: [{ mime: 'image/png' }, ...JPEG_FALLBACKS] });
});

test('GIFs are never resized: within the limit kept at any size, over it refused saying why', () => {
  assert.deepEqual(plan('image/gif', 4000, 3000, MB), { action: 'keep' });
  const r = shrinkPlan({ name: 'party.gif', mime: 'image/gif', width: 400, height: 300, size: MAX_IMAGE_BYTES + 1 });
  assert.equal(r.action, 'refuse');
  assert.match(r.action === 'refuse' ? r.reason : '', /^party\.gif is larger than 3\.75 MB\. GIFs aren't shrunk \(that would lose their animation\)/);
  assert.match(uploadProblem({ name: 'party.gif', size: MAX_IMAGE_BYTES + 1, type: 'image/gif' })!, /GIFs aren't shrunk/);
});

test('the first encoding within the limit wins; none within → refused', () => {
  assert.equal(firstWithin([5 * MB, 3 * MB, 1 * MB]), 1);
  assert.equal(firstWithin([MAX_IMAGE_BYTES]), 0);
  assert.equal(firstWithin([5 * MB, 4.5 * MB, 4 * MB]), -1);
});

test('the file keeps its name; the extension changes only with the format', () => {
  assert.equal(renameFor('Pasted image 1.png', 'image/png'), 'Pasted image 1.png');
  assert.equal(renameFor('Pasted image 1.png', 'image/jpeg'), 'Pasted image 1.jpg');
  assert.equal(renameFor('photo.JPEG', 'image/jpeg'), 'photo.JPEG');
  assert.equal(renameFor('board.webp', 'image/jpeg'), 'board.jpg');
});

test('type is checked before shrinking (size is not), and the Composer and Library uploads go through prepareUpload', () => {
  assert.equal(typeProblem({ name: 'huge.png', size: 40 * MB, type: 'image/png' }), null, 'a large image is not refused before shrinking');
  assert.match(typeProblem({ name: 'x.png', size: 10, type: 'image/jpeg' })!, /unsupported file type/);
  const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
  for (const f of ['components/Composer.tsx', 'components/Sources.tsx']) assert.match(fs.readFileSync(path.join(web, f), 'utf8'), /await prepareUpload\(/, f);
  const shrink = fs.readFileSync(path.join(web, 'imageShrink.ts'), 'utf8');
  assert.match(shrink, /shrinkPlan\(/);
  assert.match(shrink, /firstWithin\(/);
});
