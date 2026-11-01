// Role icons (docs/DESIGN.md → Participants): an explicit, fixed list; the migration backfills built-in role titles by
// exact match only; the API validates the field; new rooms set it for their built-in members.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../server/db/migrations.ts';
import { ROLE_ICONS } from '../server/core/role-icons.ts';
import { ROLE_ICONS as WEB_ROLE_ICONS } from '../web/src/roleIcons.ts';
import { ROLE_PRESETS } from '../web/src/lib.ts';
import { setup } from './helpers.ts';
import { buildApi } from '../server/http/api.ts';
import { startServer } from '../server/http/server.ts';
import { bootRooms } from './app-helpers.ts';

test('the server and web role-icon lists are the same list', () => {
  assert.deepEqual([...WEB_ROLE_ICONS], [...ROLE_ICONS]);
  assert.equal(new Set(ROLE_ICONS).size, ROLE_ICONS.length);
  for (const p of Object.values(ROLE_PRESETS)) assert.ok((ROLE_ICONS as readonly string[]).includes(p.icon), `preset ${p.title} has a listed icon`);
});

test('migration: built-in role titles get their icon by exact match; every other row stays null', () => {
  const db = new DatabaseSync(':memory:');
  const at = MIGRATIONS.findIndex(m => m.includes('ALTER TABLE participants ADD COLUMN icon'));
  assert.ok(at > 0);
  for (let v = 0; v < at; v++) db.exec(MIGRATIONS[v]);
  db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('p', 'P', 'now')`);
  db.exec(`INSERT INTO groups (id, project_id, name, created_at, last_activity_at) VALUES ('g', 'p', 'G', 'now', 'now')`);
  const titles: [string, string][] = [
    ['a1', 'Product Manager'], ['a2', 'Technical Lead'], ['a3', 'UI/UX Designer'], ['a4', 'Critical Reviewer'],
    ['a5', 'product manager'], ['a6', 'Senior Product Manager'], ['a7', 'Technical Lead '], ['a8', 'Security Reviewer'], ['a9', ''],
  ];
  const ins = db.prepare(`INSERT INTO participants (id, group_id, name, handle, provider, model, role_title, position, created_at)
    VALUES (?, 'g', ?, ?, 'fake', 'm', ?, 0, 'now')`);
  for (const [id, title] of titles) ins.run(id, id, id, title);
  db.exec(MIGRATIONS[at]);
  for (let v = at + 1; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]);
  const rows = db.prepare('SELECT id, icon FROM participants ORDER BY id').all() as { id: string; icon: string | null }[];
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.id, r.icon])),
    { a1: 'pm', a2: 'tech-lead', a3: 'designer', a4: 'reviewer', a5: null, a6: null, a7: null, a8: null, a9: null });
});

test('API: participants are created and updated with an icon from the list or null; anything else is 400', async () => {
  const t = setup({ mode: 'manual' });
  const router = buildApi({ store: t.store, engine: t.engine, providers: [t.gptP, t.claudeP] });
  const srv = await startServer({ port: 0, bus: t.bus, router, token: 'tok' });
  const api = async (path: string, method: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-al-token': 'tok' } });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    const base = { provider: t.gptP.id, model: 'fake-large' };
    const made = await api(`/groups/${t.group.id}/participants`, 'POST', { ...base, name: 'Sec', icon: 'security' });
    assert.equal(made.status, 200);
    assert.equal(made.body.icon, 'security');
    assert.equal(t.store.participant(made.body.id)!.icon, 'security');
    const plain = await api(`/groups/${t.group.id}/participants`, 'POST', { ...base, name: 'Plain' });
    assert.equal(plain.body.icon, null, 'no icon given: initials');
    let n = 0;
    for (const bad of ['Security', 'shield', '', 3, { id: 'qa' }]) {
      const r = await api(`/groups/${t.group.id}/participants`, 'POST', { ...base, name: `Bad${n++}`, icon: bad });
      assert.equal(r.status, 400, `icon ${JSON.stringify(bad)} is refused`);
    }
    assert.equal(t.store.participants(t.group.id).filter(p => p.name.startsWith('Bad')).length, 0);
    // Update: set, keep (absent), clear (null), refuse.
    assert.equal((await api(`/participants/${plain.body.id}`, 'PATCH', { icon: 'qa' })).body.icon, 'qa');
    assert.equal((await api(`/participants/${plain.body.id}`, 'PATCH', { name: 'Plainer' })).body.icon, 'qa', 'absent: unchanged');
    assert.equal((await api(`/participants/${plain.body.id}`, 'PATCH', { icon: null })).body.icon, null, 'null: initials');
    assert.equal((await api(`/participants/${plain.body.id}`, 'PATCH', { icon: 'QA' })).status, 400);
    assert.equal(t.store.participant(plain.body.id)!.icon, null);
  } finally { await srv.close(); }
});

test('new rooms set the built-in members\' icons explicitly', async () => {
  const t = await bootRooms(async () => ({ text: 'ok' }));
  try {
    const rooms = await t.rooms();
    const icons = (r: any) => r.participants.map((p: any) => [p.name, p.icon]);
    assert.deepEqual(rooms.map(r => [r.stage, icons(r)]), [
      ['define', [['PM', 'pm'], ['Tech Lead', 'tech-lead']]],
      ['design', [['Designer', 'designer'], ['PM', 'pm']]],
      ['plan', [['Tech Lead', 'tech-lead'], ['PM', 'pm']]],
    ]);
  } finally { await t.close(); }
});
