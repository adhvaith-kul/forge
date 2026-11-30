import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execBin } from '#git';
import type { EditorInfo } from '#shared';

interface EditorDef extends EditorInfo {
  /** Executable looked up on PATH. */
  bin: string;
  /** macOS application name, without `.app`. */
  macApp: string | null;
}

/** Every editor Assembly Line can open a worktree in. Nothing else is ever run. */
export const EDITORS: readonly EditorDef[] = [
  { id: 'vscode', label: 'VS Code', bin: 'code', macApp: 'Visual Studio Code' },
  { id: 'cursor', label: 'Cursor', bin: 'cursor', macApp: 'Cursor' },
  { id: 'windsurf', label: 'Windsurf', bin: 'windsurf', macApp: 'Windsurf' },
  { id: 'zed', label: 'Zed', bin: 'zed', macApp: 'Zed' },
  { id: 'webstorm', label: 'WebStorm', bin: 'webstorm', macApp: 'WebStorm' },
  { id: 'sublime', label: 'Sublime Text', bin: 'subl', macApp: 'Sublime Text' },
];

export interface EditorEnvironment {
  platform: NodeJS.Platform;
  path: string;
  applicationDirs: readonly string[];
}

export function currentEditorEnvironment(): EditorEnvironment {
  return {
    platform: process.platform,
    path: process.env.PATH ?? '',
    applicationDirs: ['/Applications', path.join(os.homedir(), 'Applications')],
  };
}

/** Absolute path of an executable file on PATH. Relative PATH entries are skipped. */
function findOnPath(bin: string, env: EditorEnvironment): string | null {
  for (const dir of env.path.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** The command that opens a directory (its path is appended as the only further argument). */
export interface EditorLaunch extends EditorInfo {
  bin: string;
  args: readonly string[];
}

export function availableEditors(env: EditorEnvironment = currentEditorEnvironment()): EditorLaunch[] {
  const out: EditorLaunch[] = [];
  for (const { id, label, bin, macApp } of EDITORS) {
    const onPath = findOnPath(bin, env);
    if (onPath) {
      out.push({ id, label, bin: onPath, args: [] });
      continue;
    }
    if (env.platform !== 'darwin' || macApp === null) continue;
    const app = env.applicationDirs.map((dir) => path.join(dir, `${macApp}.app`)).find((p) => fs.existsSync(p));
    const open = app ? findOnPath('open', env) : null;
    if (app && open) out.push({ id, label, bin: open, args: ['-a', app] });
  }
  const files = env.platform === 'darwin' ? findOnPath('open', env) : env.platform === 'linux' ? findOnPath('xdg-open', env) : null;
  if (files) out.push({ id: 'files', label: env.platform === 'darwin' ? 'Finder' : 'File manager', bin: files, args: [] });
  return out;
}

/** What a desktop program needs to find the user's session (Linux). Nothing secret. */
const DESKTOP_ENV_KEYS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY'] as const;
/** An editor that has not failed by then is open (some launchers stay in the foreground). */
const LAUNCH_WAIT_MS = 5_000;

/** Opens `dir` (a path the caller has proved). Resolves to an error message, or null when it opened. */
export async function openInEditor(editor: EditorLaunch, dir: string): Promise<string | null> {
  const env: Record<string, string> = {};
  for (const key of DESKTOP_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // No time limit: for a launcher that stays in the foreground it would close the editor itself.
  const launch = execBin(editor.bin, [...editor.args, dir], { timeoutMs: 0, env });
  let timer: NodeJS.Timeout | undefined;
  const opened = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LAUNCH_WAIT_MS);
  });
  const res = await Promise.race([launch, opened]);
  clearTimeout(timer);
  if (res === null || res.code === 0) return null;
  return `${editor.label} did not open: ${(res.stderr.trim() || `exit code ${res.code}`).slice(0, 500)}`;
}
