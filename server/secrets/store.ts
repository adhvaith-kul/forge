// Secret storage: macOS Keychain via the `security` CLI, with a 0600 JSON file fallback
// (used on non-macOS and in tests). Secrets never leave the server process.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);
const SERVICE = 'AssemblyLine';
/** Keychain service used before the rename to Assembly Line; entries are moved on first read. */
const LEGACY_SERVICE = 'FoundersOffice';

export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

async function read(service: string, key: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('security', ['find-generic-password', '-s', service, '-a', key, '-w']);
    return stdout.replace(/\n$/, '');
  } catch { return undefined; }
}

export class KeychainStore implements SecretStore {
  async get(key: string) {
    const current = await read(SERVICE, key);
    if (current !== undefined) return current;
    // One-time migration from the pre-rename service name.
    const legacy = await read(LEGACY_SERVICE, key);
    if (legacy === undefined) return undefined;
    await this.set(key, legacy);
    try { await run('security', ['delete-generic-password', '-s', LEGACY_SERVICE, '-a', key]); } catch { /* already gone */ }
    return legacy;
  }
  async set(key: string, value: string) {
    // -U updates if it exists. The value is passed as an argv item, which is visible to
    // same-user `ps` for a moment; acceptable for a single-user local app.
    await run('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', key, '-w', value]);
  }
  async delete(key: string) {
    // Remove the pre-rename entry too, otherwise get() would migrate it straight back.
    for (const service of [SERVICE, LEGACY_SERVICE]) {
      try { await run('security', ['delete-generic-password', '-s', service, '-a', key]); } catch { /* absent */ }
    }
  }
}

export class FileStore implements SecretStore {
  private file: string;
  constructor(dir: string) { this.file = path.join(dir, 'secrets.json'); }
  private read(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; }
  }
  private write(data: Record<string, string>) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  async get(key: string) { return this.read()[key]; }
  async set(key: string, value: string) { const d = this.read(); d[key] = value; this.write(d); }
  async delete(key: string) { const d = this.read(); delete d[key]; this.write(d); }
}

export function defaultSecretStore(dataDir: string): SecretStore {
  if (process.platform === 'darwin' && process.env.AL_SECRET_STORE !== 'file') return new KeychainStore();
  return new FileStore(dataDir);
}
