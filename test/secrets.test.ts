import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { openDatabase, SecretStore, SecretStoreError, Store, defaultSecretsDir, isSecretName } from '#store';
import { createApp } from '../apps/server/src/app.ts';

const POSIX = process.platform !== 'win32';

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-secrets-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const mode = (p: string) => fs.statSync(p).mode & 0o777;

test('SecretStore: folder is 0700, files are 0600, values round-trip, overwrite and delete work', (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'secrets');
  const store = new SecretStore(dir);
  if (POSIX) assert.equal(mode(dir), 0o700);

  store.set('pi-anthropic', 'sk-one');
  if (POSIX) assert.equal(mode(path.join(dir, 'pi-anthropic')), 0o600);
  assert.equal(store.get('pi-anthropic'), 'sk-one');

  store.set('pi-anthropic', 'sk-two');
  assert.equal(store.get('pi-anthropic'), 'sk-two');
  if (POSIX) assert.equal(mode(path.join(dir, 'pi-anthropic')), 0o600);
  store.set('b.key_2', 'v');
  assert.deepEqual(store.listNames(), ['b.key_2', 'pi-anthropic']);
  assert.deepEqual(store.getAll(), { 'b.key_2': 'v', 'pi-anthropic': 'sk-two' });
  // No temporary file is left beside the secrets.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['b.key_2', 'pi-anthropic']);

  store.delete('pi-anthropic');
  assert.equal(store.get('pi-anthropic'), null);
  store.delete('pi-anthropic'); // already gone: no error
  assert.deepEqual(store.listNames(), ['b.key_2']);
});

test('SecretStore: an existing loose folder is tightened, and a leftover temporary file is removed', { skip: !POSIX && 'POSIX modes' }, (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const stale = path.join(dir, '~tmp-left-over');
  fs.writeFileSync(stale, 'sk-half');
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(stale, old, old);
  new SecretStore(dir);
  assert.equal(mode(dir), 0o700);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('SecretStore: a fresh temporary file (a write in progress elsewhere) and a temporary folder are left alone', (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  new SecretStore(dir);
  const fresh = path.join(dir, '~tmp-active-writer');
  fs.writeFileSync(fresh, 'sk-in-flight');
  fs.mkdirSync(path.join(dir, '~tmp-a-folder'));
  // A second server starting at the same time must neither delete it nor fail on the folder (EISDIR).
  new SecretStore(dir);
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'sk-in-flight');
  assert.ok(fs.statSync(path.join(dir, '~tmp-a-folder')).isDirectory());
  // Once older than the grace, the file goes and the folder still stays.
  const earlier = new Date(Date.now() - 5_000);
  fs.utimesSync(fresh, earlier, earlier);
  new SecretStore(dir, { tempGraceMs: 1_000 });
  assert.ok(!fs.existsSync(fresh));
  assert.ok(fs.existsSync(path.join(dir, '~tmp-a-folder')));
});

test('SecretStore: a name over 128 characters is refused before anything is written', (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  const store = new SecretStore(dir);
  assert.ok(isSecretName('a'.repeat(128)));
  assert.ok(!isSecretName('a'.repeat(129)));
  const long = 'k'.repeat(300);
  assert.throws(() => store.set(long, 'v'), /secret name/i);
  assert.throws(() => store.get(long), /secret name/i);
  assert.throws(() => store.delete(long), /secret name/i);
  store.set('a'.repeat(128), 'v');
  assert.equal(store.get('a'.repeat(128)), 'v');
});

test('SecretStore: a regular file at the folder path is refused', (t) => {
  const file = path.join(tempDir(t), 'secrets');
  fs.writeFileSync(file, 'not a folder');
  assert.throws(() => new SecretStore(file), SecretStoreError);
  assert.throws(() => new SecretStore(file), /not a folder/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a folder');
});

test('SecretStore: a folder where a secret should be is refused by get, set and delete', (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  const store = new SecretStore(dir);
  fs.mkdirSync(path.join(dir, 'adir'));
  assert.throws(() => store.get('adir'), SecretStoreError);
  assert.throws(() => store.set('adir', 'x'), SecretStoreError);
  assert.throws(() => store.delete('adir'), SecretStoreError);
  assert.deepEqual(store.listNames(), []);
});

test('SecretStore: a FIFO is refused without blocking', { skip: !POSIX && 'FIFOs' }, (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  const store = new SecretStore(dir);
  const fifo = path.join(dir, 'pipe');
  try {
    execFileSync('mkfifo', [fifo]);
  } catch {
    t.skip('mkfifo is not available');
    return;
  }
  assert.throws(() => store.get('pipe'), /not a plain file/);
  assert.deepEqual(store.listNames(), []);
});

test('SecretStore: a write is a rename of a private temporary file, never an in-place write', (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  const store = new SecretStore(dir);
  store.set('k', 'old');
  const inodeBefore = fs.statSync(path.join(dir, 'k')).ino;
  // A reader holding the old file still sees the old value after an overwrite: the new value is a new file.
  const fd = fs.openSync(path.join(dir, 'k'), 'r');
  try {
    store.set('k', 'new');
    assert.equal(fs.readFileSync(fd, 'utf8'), 'old');
  } finally {
    fs.closeSync(fd);
  }
  assert.notEqual(fs.statSync(path.join(dir, 'k')).ino, inodeBefore);
  assert.equal(store.get('k'), 'new');
});

test('SecretStore: names that are empty, dots, paths, NUL or outside the allowlist are refused', (t) => {
  const dir = path.join(tempDir(t), 'secrets');
  const store = new SecretStore(dir);
  for (const bad of ['', '.', '..', 'a/b', '../x', 'a\\b', 'a\0b', 'sp ace', 'é', '~tmp-x', 'a:b']) {
    assert.throws(() => store.set(bad, 'v'), /secret name/i, JSON.stringify(bad));
    assert.throws(() => store.get(bad), /secret name/i, JSON.stringify(bad));
    assert.throws(() => store.delete(bad), /secret name/i, JSON.stringify(bad));
  }
  assert.throws(() => store.set('ok', ''), /non-empty/);
  assert.throws(() => store.set('ok', 'a\0b'), /NUL/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(!fs.existsSync(path.join(dir, '..', 'x')));
});

test('SecretStore: a symbolic link is never followed, read, overwritten or listed', { skip: !POSIX && 'symlinks' }, (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'secrets');
  const store = new SecretStore(dir);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'outside-value');
  fs.symlinkSync(outside, path.join(dir, 'linked'));
  assert.throws(() => store.get('linked'), /symbolic link/);
  assert.throws(() => store.set('linked', 'x'), /not a plain file/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside-value');
  assert.deepEqual(store.listNames(), []);
  assert.deepEqual(store.getAll(), {});

  // A secrets folder that is itself a link is refused.
  const link = path.join(root, 'link-dir');
  fs.symlinkSync(dir, link);
  assert.throws(() => new SecretStore(link), /not a folder/);
});

test('defaultSecretsDir: beside the database file, none for an in-memory one', () => {
  assert.equal(defaultSecretsDir(undefined), null);
  assert.equal(defaultSecretsDir(':memory:'), null);
  assert.equal(defaultSecretsDir('/data/state.sqlite'), path.join('/data', 'state.sqlite.secrets'));
});

test('Store.deleteSetting removes a setting and nothing else', (t) => {
  const store = new Store(openDatabase(':memory:'), { attachmentsDir: path.join(tempDir(t), 'a') });
  store.setSetting('a', 1);
  store.setSetting('b', 2);
  store.deleteSetting('a');
  store.deleteSetting('missing');
  assert.equal(store.getSetting('a', 'gone'), 'gone');
  assert.equal(store.getSetting('b', 0), 2);
  store.attachments.release();
});

test('Store.deleteSetting keeps secure_delete = FAST, and still empties the log', (t) => {
  const dbPath = path.join(tempDir(t), 'state.sqlite');
  const db = openDatabase(dbPath);
  const store = new Store(db, { attachmentsDir: path.join(tempDir(t), 'a') });
  const level = () => (db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete;
  db.exec('PRAGMA secure_delete = FAST');
  assert.equal(level(), 2);
  store.setSetting('a', 1);
  store.deleteSetting('a');
  assert.equal(level(), 2);
  db.exec('PRAGMA secure_delete = OFF');
  store.deleteSetting('a');
  assert.equal(level(), 0);
  db.exec('PRAGMA secure_delete = ON');
  store.deleteSetting('a');
  assert.equal(level(), 1);
  // Inside a transaction it deletes, restores, and leaves the checkpoint for later without failing.
  store.setSetting('b', 2);
  store.transaction(() => store.deleteSetting('b'));
  assert.equal(store.hasSetting('b'), false);
  assert.equal(level(), 1);
  store.attachments.release();
  db.close();
});

const json = (body: unknown): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function configured(app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> }): Promise<Record<string, boolean>> {
  const res = await app.request('/api/settings/api-keys');
  assert.equal(res.status, 200);
  return ((await res.json()) as { configured: Record<string, boolean> }).configured;
}

test('Migration: legacy settings.api_keys moves into the secrets folder and leaves no key in the database', async (t) => {
  const root = tempDir(t);
  const dbPath = path.join(root, 'state.sqlite');
  const secretsDir = path.join(root, 'state.sqlite.secrets');
  const legacy = { 'pi-anthropic': 'sk-ant-legacy-AAAA', 'pi-openai': 'sk-oai-legacy-BBBB', empty: '', 'bad/name': 'sk-bad-CCCC' };

  // A database as an earlier version left it.
  const first = openDatabase(dbPath);
  const seed = new Store(first, { attachmentsDir: path.join(root, 'att') });
  seed.setSetting('api_keys', legacy);
  seed.setSetting('other', { keep: true });
  seed.attachments.release();
  first.close();
  // One key is already in the folder: it is not replaced.
  const preset = new SecretStore(secretsDir);
  preset.set('pi-openai', 'sk-oai-current');

  const errors: unknown[][] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  const instance = (() => {
    try {
      return createApp({ dbPath });
    } finally {
      console.error = realError;
    }
  })();
  t.after(() => instance.dispose());
  assert.ok(errors.some((e) => String(e[0]).includes('bad/name')), 'the refused name is reported');
  assert.ok(!errors.some((e) => String(e[0]).includes('CCCC')), 'its value is not');

  assert.deepEqual(await configured(instance.app), { 'pi-anthropic': true, 'pi-openai': true });
  const keys = new SecretStore(secretsDir);
  assert.equal(keys.get('pi-anthropic'), 'sk-ant-legacy-AAAA');
  assert.equal(keys.get('pi-openai'), 'sk-oai-current');
  if (POSIX) assert.equal(mode(path.join(secretsDir, 'pi-anthropic')), 0o600);

  await instance.dispose();
  const raw = new DatabaseSync(dbPath);
  const rows = raw.prepare('SELECT key FROM settings').all() as Array<{ key: string }>;
  assert.ok(!rows.some((r) => r.key === 'api_keys'));
  assert.ok(rows.some((r) => r.key === 'other'), 'other settings stay');
  raw.close();
  // No key material is left anywhere in the database files.
  for (const f of fs.readdirSync(root).filter((n) => n.startsWith('state.sqlite') && fs.statSync(path.join(root, n)).isFile())) {
    const bytes = fs.readFileSync(path.join(root, f)).toString('latin1');
    for (const secret of ['sk-ant-legacy-AAAA', 'sk-oai-legacy-BBBB', 'sk-bad-CCCC']) assert.ok(!bytes.includes(secret), `${f} holds ${secret}`);
  }

  // A second start finds nothing to migrate and keeps working.
  const again = createApp({ dbPath });
  t.after(() => again.dispose());
  assert.deepEqual(await configured(again.app), { 'pi-anthropic': true, 'pi-openai': true });
});

test('PUT /api/settings/api-keys: saves to the secrets folder, "" or null deletes, the database stays clean', async (t) => {
  const root = tempDir(t);
  const dbPath = path.join(root, 'state.sqlite');
  const instance = createApp({ dbPath });
  t.after(() => instance.dispose());
  const { app } = instance;
  const secretsDir = path.join(root, 'state.sqlite.secrets');

  const put = await app.request('/api/settings/api-keys', json({ 'pi-anthropic': '  sk-ant-secret-12345  ', 'pi-openai': 'sk-oai-9' }));
  assert.equal(put.status, 200);
  const text = await put.text();
  assert.ok(!text.includes('sk-ant-secret-12345') && !text.includes('sk-oai-9'));
  assert.deepEqual(JSON.parse(text), { configured: { 'pi-anthropic': true, 'pi-openai': true } });
  assert.equal(fs.readFileSync(path.join(secretsDir, 'pi-anthropic'), 'utf8'), 'sk-ant-secret-12345');
  if (POSIX) {
    assert.equal(mode(secretsDir), 0o700);
    assert.equal(mode(path.join(secretsDir, 'pi-anthropic')), 0o600);
  }
  const get = await (await app.request('/api/settings/api-keys')).text();
  assert.ok(!get.includes('sk-ant-secret-12345'));

  await app.request('/api/settings/api-keys', json({ 'pi-anthropic': '' }));
  assert.ok(!fs.existsSync(path.join(secretsDir, 'pi-anthropic')));
  assert.deepEqual(await configured(app), { 'pi-openai': true });
  await app.request('/api/settings/api-keys', json({ 'pi-openai': null }));
  assert.deepEqual(await configured(app), {});
  assert.deepEqual(fs.readdirSync(secretsDir), []);

  // Refused input writes nothing.
  for (const body of [{ 'a/b': 'x' }, { ok: 'x', '..': 'y' }, { ok: 5 }, ['x'], null]) {
    const res = await app.request('/api/settings/api-keys', json(body));
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(fs.readdirSync(secretsDir), []);

  await app.request('/api/settings/api-keys', json({ 'pi-anthropic': 'sk-ant-final-ZZZ' }));
  await instance.dispose();
  const raw = new DatabaseSync(dbPath);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM settings WHERE key = 'api_keys'").get() as { n: number }).n, 0);
  raw.close();
  for (const f of fs.readdirSync(root).filter((n) => n.startsWith('state.sqlite') && fs.statSync(path.join(root, n)).isFile())) {
    assert.ok(!fs.readFileSync(path.join(root, f)).toString('latin1').includes('sk-ant-final-ZZZ'), f);
  }
});

test('In-memory database: keys live in a temporary folder that dispose removes; secretsDir overrides', async (t) => {
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('al-secrets-')));
  const instance = createApp({ dbPath: ':memory:' });
  await instance.app.request('/api/settings/api-keys', json({ k: 'v1' }));
  const made = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('al-secrets-') && !before.has(n));
  assert.equal(made.length, 1);
  const tmp = path.join(os.tmpdir(), made[0]!);
  assert.equal(fs.readFileSync(path.join(tmp, 'k'), 'utf8'), 'v1');
  await instance.dispose();
  assert.ok(!fs.existsSync(tmp));

  const dir = path.join(tempDir(t), 'my-secrets');
  const custom = createApp({ dbPath: ':memory:', secretsDir: dir });
  t.after(() => custom.dispose());
  await custom.app.request('/api/settings/api-keys', json({ k: 'v2' }));
  assert.equal(fs.readFileSync(path.join(dir, 'k'), 'utf8'), 'v2');
});

test('Migration: a legacy value with a NUL byte is skipped (name reported, never the value) and a corrupt row is dropped', async (t) => {
  const run = async (seedRow: (raw: DatabaseSync) => void, expected: Record<string, boolean>) => {
    const root = tempDir(t);
    const dbPath = path.join(root, 'state.sqlite');
    const first = openDatabase(dbPath);
    seedRow(first);
    first.close();
    const errors: unknown[][] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => void errors.push(a);
    let instance: ReturnType<typeof createApp>;
    try {
      instance = createApp({ dbPath });
    } finally {
      console.error = realError;
    }
    t.after(() => instance.dispose());
    assert.deepEqual(await configured(instance.app), expected);
    await instance.dispose();
    const raw = new DatabaseSync(dbPath);
    assert.equal((raw.prepare("SELECT count(*) AS n FROM settings WHERE key = 'api_keys'").get() as { n: number }).n, 0);
    raw.close();
    for (const f of fs.readdirSync(root).filter((n) => n.startsWith('state.sqlite') && fs.statSync(path.join(root, n)).isFile())) {
      const bytes = fs.readFileSync(path.join(root, f)).toString('latin1');
      assert.ok(!bytes.includes('sk-nul-SECRET'), `${f} holds the NUL value`);
      assert.ok(!bytes.includes('sk-corrupt-SECRET'), `${f} holds the corrupt row`);
    }
    return errors.map((e) => e.map(String).join(' ')).join('\n');
  };
  const insert = (value: string) => (db: DatabaseSync) =>
    void db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('api_keys', ?, '2026-01-01T00:00:00.000Z')").run(value);

  const nul = await run(insert(JSON.stringify({ good: 'sk-good', nul: 'sk-nul-SECRET\0tail', ['x'.repeat(200)]: 'sk-long' })), { good: true });
  assert.ok(nul.includes('"nul"'), 'the name is reported');
  assert.ok(!nul.includes('sk-nul-SECRET'), 'the value is not');
  const corrupt = await run(insert('{"pi": "sk-corrupt-SECRET"'), {});
  assert.ok(!corrupt.includes('sk-corrupt-SECRET'));
  assert.ok(/could not be read/.test(corrupt), 'the dropped row is reported');
});

test('PUT /api/settings/api-keys: a name over 128 characters is refused and nothing in the batch is written', async (t) => {
  const root = tempDir(t);
  const instance = createApp({ dbPath: path.join(root, 'state.sqlite') });
  t.after(() => instance.dispose());
  const secretsDir = path.join(root, 'state.sqlite.secrets');
  const res = await instance.app.request('/api/settings/api-keys', json({ first: 'sk-first', ['n'.repeat(300)]: 'sk-second' }));
  assert.equal(res.status, 400);
  assert.deepEqual(fs.readdirSync(secretsDir), []);
});

test('PUT /api/settings/api-keys: malformed JSON gives a fixed 400 that echoes nothing of the body', async (t) => {
  const instance = createApp({ dbPath: ':memory:' });
  t.after(() => instance.dispose());
  const res = await instance.app.request('/api/settings/api-keys', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: '{"pi-anthropic": "sk-ant-LEAKME-123"',
  });
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: 'Invalid JSON body.', code: 'INVALID_INPUT' });
  assert.ok(!text.includes('LEAKME'));
});

test('GET and PUT agree on a secret file that is empty or only whitespace', async (t) => {
  const root = tempDir(t);
  const instance = createApp({ dbPath: path.join(root, 'state.sqlite') });
  t.after(() => instance.dispose());
  const secretsDir = path.join(root, 'state.sqlite.secrets');
  fs.writeFileSync(path.join(secretsDir, 'blank'), '  \n');
  fs.writeFileSync(path.join(secretsDir, 'empty'), '');
  const put = await instance.app.request('/api/settings/api-keys', json({ real: 'sk-real' }));
  const fromPut = ((await put.json()) as { configured: Record<string, boolean> }).configured;
  assert.deepEqual(fromPut, { blank: false, empty: false, real: true });
  assert.deepEqual(await configured(instance.app), fromPut);
});
