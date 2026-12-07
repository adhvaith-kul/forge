import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * The ACP adapters Assembly Line runs, each pinned to one exact npm version (never a floating `latest`). Changing a
 * version here is a reviewed change; an installed adapter lives at `<toolsDir>/<agentId>/<version>/`.
 */
export const MANAGED_ADAPTERS = {
  'claude-acp': { agentId: 'claude-acp', packageName: '@agentclientprotocol/claude-agent-acp', version: '0.115.0', bin: 'claude-agent-acp' },
  'codex-acp': { agentId: 'codex-acp', packageName: '@agentclientprotocol/codex-acp', version: '2.13.0', bin: 'codex-acp' },
} as const;

export type ManagedAdapterId = keyof typeof MANAGED_ADAPTERS;

export interface ManagedAdapter {
  readonly agentId: string;
  readonly packageName: string;
  readonly version: string;
  /** The package's `bin` name, also looked up on PATH. */
  readonly bin: string;
}

export function managedAdapter(id: string): ManagedAdapter | null {
  return Object.hasOwn(MANAGED_ADAPTERS, id) ? MANAGED_ADAPTERS[id as ManagedAdapterId] : null;
}

/** `<package>@<version>`: the only form an adapter is ever installed or run by. */
export function pinnedSpec(adapter: ManagedAdapter): string {
  return `${adapter.packageName}@${adapter.version}`;
}

export function adapterInstallDir(toolsDir: string, adapter: ManagedAdapter): string {
  return path.join(toolsDir, adapter.agentId, adapter.version);
}

/** The arguments of the one install command: `npm install --prefix <dir> --no-audit --no-fund <pkg>@<version>`. */
export function adapterInstallArgs(prefix: string, adapter: ManagedAdapter): string[] {
  return ['install', '--prefix', prefix, '--no-audit', '--no-fund', pinnedSpec(adapter)];
}

/** The command as shown to the user before they confirm it. */
export function adapterInstallCommand(toolsDir: string, adapter: ManagedAdapter): string {
  return ['npm', ...adapterInstallArgs(adapterInstallDir(toolsDir, adapter), adapter)].join(' ');
}

const ReceiptSchema = z
  .object({
    schema: z.literal(1),
    agentId: z.string().min(1),
    packageName: z.string().min(1),
    version: z.string().min(1),
    bin: z.string().min(1),
    /** The adapter's JS entry, relative to the install dir. */
    entry: z.string().min(1),
    installedAt: z.string().min(1),
  })
  .strict();
export type AdapterReceipt = z.infer<typeof ReceiptSchema>;

const RECEIPT = 'receipt.json';

/**
 * The receipt of a finished install of exactly this adapter, or null: missing, unreadable, for another package or
 * version, or naming an entry that is not inside the install dir or not there.
 */
export function readAdapterReceipt(toolsDir: string, adapter: ManagedAdapter): AdapterReceipt | null {
  const dir = adapterInstallDir(toolsDir, adapter);
  let receipt: AdapterReceipt;
  try {
    receipt = ReceiptSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, RECEIPT), 'utf8')));
  } catch {
    return null;
  }
  if (receipt.agentId !== adapter.agentId || receipt.packageName !== adapter.packageName || receipt.version !== adapter.version) return null;
  const entry = path.resolve(dir, receipt.entry);
  if (!entry.startsWith(dir + path.sep) || !fs.existsSync(entry)) return null;
  return receipt;
}

/** The absolute entry an installed receipt names (see {@link readAdapterReceipt}). */
export function adapterEntryPath(toolsDir: string, adapter: ManagedAdapter, receipt: AdapterReceipt): string {
  return path.resolve(adapterInstallDir(toolsDir, adapter), receipt.entry);
}

/** Writes the receipt atomically: a temp file in the same folder, then a rename. */
export function writeAdapterReceipt(dir: string, receipt: AdapterReceipt): void {
  const tmp = path.join(dir, `.${RECEIPT}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(ReceiptSchema.parse(receipt), null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, path.join(dir, RECEIPT));
}

/** The package's bin entry, relative to `prefix`, from its installed `package.json`; null when it does not name one. */
export function installedBinEntry(prefix: string, adapter: ManagedAdapter): string | null {
  const pkgDir = path.join(prefix, 'node_modules', ...adapter.packageName.split('/'));
  let pkg: { name?: unknown; version?: unknown; bin?: unknown };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (pkg.name !== adapter.packageName || pkg.version !== adapter.version) return null;
  const bin = typeof pkg.bin === 'string' ? pkg.bin : typeof pkg.bin === 'object' && pkg.bin !== null ? (pkg.bin as Record<string, unknown>)[adapter.bin] : null;
  if (typeof bin !== 'string' || bin.length === 0) return null;
  const abs = path.resolve(pkgDir, bin);
  if (!abs.startsWith(pkgDir + path.sep) || !fs.existsSync(abs)) return null;
  return path.relative(prefix, abs);
}

/** Runs npm; replaceable in tests. Resolves with the exit code (null: could not start or killed). */
export type NpmRunner = (args: readonly string[], opts: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<number | null>;

export const runNpm: NpmRunner = (args, opts) =>
  new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = spawn(win ? 'npm.cmd' : 'npm', [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: win,
      windowsHide: true,
      detached: !win,
    });
    const onAbort = () => {
      try {
        if (!win && child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        // already gone
      }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (c) => opts.onOutput?.(String(c)));
    child.stderr?.on('data', (c) => opts.onOutput?.(String(c)));
    child.once('error', () => resolve(null));
    child.once('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(code);
    });
  });

/**
 * Installs the pinned adapter into `<toolsDir>/<agentId>/<version>/`. npm installs into a fresh staging folder beside
 * it; only a complete install (the pinned package with its bin entry) is moved into place, and its receipt is written
 * last, so a folder without a receipt is never used. Only ever called on an explicit user action.
 */
export async function installAdapter(
  toolsDir: string,
  adapter: ManagedAdapter,
  opts: { npm?: NpmRunner; signal?: AbortSignal; onOutput?: (text: string) => void; now?: () => Date } = {},
): Promise<AdapterReceipt> {
  const finalDir = adapterInstallDir(toolsDir, adapter);
  const parent = path.dirname(finalDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, `.${adapter.version}.staging-`));
  try {
    const code = await (opts.npm ?? runNpm)(adapterInstallArgs(staging, adapter), { signal: opts.signal, onOutput: opts.onOutput });
    if (opts.signal?.aborted) throw new Error('Install was cancelled.');
    if (code !== 0) throw new Error(`npm install ${pinnedSpec(adapter)} failed (exit ${code ?? 'signal'}).`);
    const entry = installedBinEntry(staging, adapter);
    if (!entry) throw new Error(`npm did not install ${pinnedSpec(adapter)} with its ${adapter.bin} entry.`);
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(staging, finalDir);
    const receipt: AdapterReceipt = {
      schema: 1,
      agentId: adapter.agentId,
      packageName: adapter.packageName,
      version: adapter.version,
      bin: adapter.bin,
      entry,
      installedAt: (opts.now?.() ?? new Date()).toISOString(),
    };
    writeAdapterReceipt(finalDir, receipt);
    return receipt;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
