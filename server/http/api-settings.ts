// Settings page API: the owner's app-wide settings (appearance; defaults for new groups and projects) with their
// change log, and the Data section: the data folder (shown in Finder on request), database backups, version and licences.
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, type Router } from './server.ts';
import type { AppSettings } from '../core/appSettings.ts';
import type { EventBus } from '../core/events.ts';
import type { Db } from '../db/index.ts';

export interface SystemInfo { version: string; dataDir: string; dbFile: string; node: string; platform: string }

export function registerSettingsRoutes(r: Router, deps: {
  settings: AppSettings; bus: EventBus; db: Db; dataDir: string; version: string; notice: () => string;
  openrouterReady: () => Promise<boolean>;
  geminiReady?: () => Promise<boolean>;
  /** Opens a folder in Finder. Only ever called with the data folder (or its backups folder). */
  revealPath: (dir: string) => Promise<void>;
}) {
  const { settings, bus } = deps;
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const changed = (what: string) => bus.emit({ type: 'settings.updated', what });

  r.get('/settings', () => settings.all());
  r.get('/settings/log', ({ query }) => ({ log: settings.log(Math.min(500, Number(query.get('limit')) || 200)) }));
  r.patch('/settings/appearance', ({ body }) => wrap(() => { const a = settings.updateAppearance(body); changed('appearance'); return a; }));
  r.patch('/settings/defaults/discussions', ({ body }) => wrap(() => { const d = settings.updateDiscussions(body); changed('defaults'); return d; }));
  r.patch('/settings/defaults/work', ({ body }) => wrap(async () => {
    const w = settings.updateWork(body, { openrouterReady: await deps.openrouterReady(), geminiReady: deps.geminiReady ? await deps.geminiReady() : false });
    changed('defaults');
    return w;
  }));

  // ---------------------------------------------------------------------------------------------- data
  const backupsDir = path.join(deps.dataDir, 'backups');
  const dbFile = path.join(deps.dataDir, 'assembly-line.db');
  const listBackups = () => {
    if (!fs.existsSync(backupsDir)) return [];
    return fs.readdirSync(backupsDir).filter(f => /^assembly-line-\d{8}-\d{6}(-\d+)?\.db$/.test(f)).sort().reverse()
      .map(f => { const st = fs.statSync(path.join(backupsDir, f)); return { file: f, path: path.join(backupsDir, f), bytes: st.size, createdAt: st.mtime.toISOString() }; });
  };

  r.get('/system', (): SystemInfo => ({ version: deps.version, dataDir: deps.dataDir, dbFile, node: process.versions.node, platform: process.platform }));
  r.get('/system/licences', () => ({ text: deps.notice() }));
  r.post('/system/reveal', ({ body }) => wrap(async () => {
    // Explicit targets only: the data folder or its backups folder. No path comes from the client.
    const target = body?.target === 'backups' ? backupsDir : body?.target === 'data' || body?.target === undefined ? deps.dataDir : null;
    if (!target) throw new HttpError(400, 'target must be "data" or "backups".');
    if (process.platform !== 'darwin') throw new HttpError(409, 'Showing a folder in Finder is available on macOS only.');
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    await deps.revealPath(target);
    return { ok: true, path: target };
  }));
  r.get('/system/backups', () => ({ dir: backupsDir, backups: listBackups() }));
  r.post('/system/backups', () => wrap(() => {
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    let file = path.join(backupsDir, `assembly-line-${stamp}.db`);
    for (let i = 2; fs.existsSync(file); i++) file = path.join(backupsDir, `assembly-line-${stamp}-${i}.db`);
    // A consistent copy of the live database (WAL included), written by SQLite itself.
    deps.db.prepare('VACUUM INTO ?').run(file);
    fs.chmodSync(file, 0o600);
    return { backup: listBackups().find(b => b.path === file), backups: listBackups() };
  }));
}
