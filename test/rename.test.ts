// The rename from Founders Office to Assembly Line must keep existing data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';

test('an existing pre-rename database file is picked up under the new name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-rename-'));
  const db = openDb(dir);
  new Store(db).createProject({ name: 'Learning Platform' });
  db.close();
  fs.renameSync(path.join(dir, 'assembly-line.db'), path.join(dir, 'founders-office.db'));
  for (const s of ['-wal', '-shm']) if (fs.existsSync(path.join(dir, `assembly-line.db${s}`))) fs.renameSync(path.join(dir, `assembly-line.db${s}`), path.join(dir, `founders-office.db${s}`));
  const reopened = openDb(dir);
  assert.deepEqual(new Store(reopened).projects().map(p => p.name), ['Learning Platform']);
  assert.ok(fs.existsSync(path.join(dir, 'assembly-line.db')));
  assert.ok(!fs.existsSync(path.join(dir, 'founders-office.db')));
  reopened.close();
});
