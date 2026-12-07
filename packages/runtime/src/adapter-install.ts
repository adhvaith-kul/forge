import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { cliEnv, killTree } from './auth/flow.ts';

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

/** `<toolsDir>/<agentId>/<version>/`, absolute (a relative `toolsDir` is resolved against the working directory). */
export function adapterInstallDir(toolsDir: string, adapter: ManagedAdapter): string {
  return path.resolve(toolsDir, adapter.agentId, adapter.version);
}

/** The arguments of the one install command: `npm install --prefix <dir> --no-audit --no-fund <pkg>@<version>`. */
export function adapterInstallArgs(prefix: string, adapter: ManagedAdapter): string[] {
  return ['install', '--prefix', prefix, '--no-audit', '--no-fund', pinnedSpec(adapter)];
}

/** `arg` as one word of a shell command line: as is when it needs no quoting, else quoted for `platform`'s shell. */
export function quoteArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return platform === 'win32' ? `"${arg.replaceAll('"', '""')}"` : `'${arg.replaceAll("'", `'"'"'`)}'`;
}

/** The command as shown to the user before they confirm it (the prefix quoted when it has spaces). */
export function adapterInstallCommand(toolsDir: string, adapter: ManagedAdapter, platform: NodeJS.Platform = process.platform): string {
  return ['npm', ...adapterInstallArgs(adapterInstallDir(toolsDir, adapter), adapter)].map((a) => quoteArg(a, platform)).join(' ');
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
 * `rel`, resolved in `dir`, when it is a regular file whose real path (symlinks followed) stays inside `dir`'s real
 * path; else null.
 */
function fileInside(dir: string, rel: string): string | null {
  const abs = path.resolve(dir, rel);
  try {
    const realDir = fs.realpathSync(dir);
    const real = fs.realpathSync(abs);
    if (!real.startsWith(realDir + path.sep) || !fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

/**
 * The receipt of a finished install of exactly this adapter, or null: missing, unreadable, for another package,
 * version or bin, or naming an entry that is not a file inside the install dir (symlinks followed).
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
  if (receipt.bin !== adapter.bin) return null;
  return fileInside(dir, receipt.entry) ? receipt : null;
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
  const root = path.resolve(prefix);
  const pkgDir = path.resolve(root, 'node_modules', ...adapter.packageName.split('/'));
  let pkg: { name?: unknown; version?: unknown; bin?: unknown };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (pkg.name !== adapter.packageName || pkg.version !== adapter.version) return null;
  const bin = typeof pkg.bin === 'string' ? pkg.bin : typeof pkg.bin === 'object' && pkg.bin !== null ? (pkg.bin as Record<string, unknown>)[adapter.bin] : null;
  if (typeof bin !== 'string' || bin.length === 0) return null;
  const abs = fileInside(pkgDir, bin);
  if (!abs) return null;
  return path.relative(root, abs);
}

/** Runs npm; replaceable in tests. Resolves with the exit code (null: could not start or killed). */
export type NpmRunner = (args: readonly string[], opts: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<number | null>;

/**
 * How npm is started, never through an unquoted shell line. POSIX: `npm` itself. Windows: the `npm-cli.js` that ships
 * beside this Node, run with Node; without one, `npm.cmd` through `cmd.exe` with every argument double-quoted (an
 * argument `cmd.exe` could still expand, with `"`, `%`, `!` or a line break, is refused: null).
 */
export function npmSpawnCommand(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  nodePath: string = process.execPath,
  exists: (file: string) => boolean = fs.existsSync,
  comSpec: string = process.env.ComSpec || 'cmd.exe',
): { bin: string; args: string[]; verbatim: boolean } | null {
  if (platform !== 'win32') return { bin: 'npm', args: [...args], verbatim: false };
  const npmCli = path.win32.join(path.win32.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (exists(npmCli)) return { bin: nodePath, args: [npmCli, ...args], verbatim: false };
  if (args.some((a) => /["%!\r\n]/.test(a))) return null;
  const line = ['npm.cmd', ...args].map((a) => `"${a}"`).join(' ');
  return { bin: comSpec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/**
 * Runs npm in its own process group, without provider API keys (npm lifecycle scripts never see them). An abort
 * (before or during the run) stops the whole group: SIGTERM, then SIGKILL after a short grace.
 */
export const runNpm: NpmRunner = (args, opts) =>
  new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve(null);
    const win = process.platform === 'win32';
    const cmd = npmSpawnCommand(args);
    if (!cmd) {
      opts.onOutput?.('The install folder path has characters Windows cannot pass to npm safely.\n');
      return resolve(null);
    }
    let child: ChildProcess;
    try {
      child = spawn(cmd.bin, cmd.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cliEnv(),
        windowsHide: true,
        windowsVerbatimArguments: cmd.verbatim,
        detached: !win,
      });
    } catch {
      return resolve(null);
    }
    const onAbort = () => killTree(child, NPM_KILL_GRACE_MS);
    const done = (code: number | null) => {
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(code);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => opts.onOutput?.(c));
    child.stderr?.on('data', (c: string) => opts.onOutput?.(c));
    child.once('error', () => done(null));
    child.once('close', (code) => done(code));
  });

/** How long a stopped npm install gets after SIGTERM before its process group is killed. */
const NPM_KILL_GRACE_MS = 2_000;

/**
 * Installs the pinned adapter into `<toolsDir>/<agentId>/<version>/`. npm installs into a fresh staging folder beside
 * it; only a complete install (the pinned package with its bin entry) gets its receipt, written into the staging
 * folder before that folder is renamed into place, so the install folder never exists without a valid receipt. Only
 * ever called on an explicit user action.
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
    const receipt: AdapterReceipt = {
      schema: 1,
      agentId: adapter.agentId,
      packageName: adapter.packageName,
      version: adapter.version,
      bin: adapter.bin,
      entry,
      installedAt: (opts.now?.() ?? new Date()).toISOString(),
    };
    writeAdapterReceipt(staging, receipt);
    if (opts.signal?.aborted) throw new Error('Install was cancelled.');
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(staging, finalDir);
    return receipt;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
