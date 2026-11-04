// The app's own Codex profile (docs/ARCHITECTURE.md §10, docs/ORCHESTRATOR.md §3.7f). Every Codex process the app starts
// (workers, reviewers including security, the usage/limits reader) runs with CODEX_HOME=<dataDir>/codex, a folder the app
// owns. The app writes that folder's config.toml on every start: no MCP servers, plugins, apps, browser or computer use,
// hooks or tool suggestions. Nothing is read or copied from the owner's ~/.codex (not config.toml, not auth.json): the
// profile has its own sign-in, which the owner completes in the browser from Settings › Accounts.
//
// Sign-in state comes from `codex login status` run against that CODEX_HOME, by exit code and the CLI's exact output
// line, never guessed:
//   exit 0 + "Logged in using ChatGPT"   → signed_in
//   exit 0 + any other line               → other_login (e.g. an API key; agents run only on a ChatGPT plan)
//   exit 1 + "Not logged in"              → not_signed_in
//   the binary is missing (ENOENT)        → cli_missing
//   anything else                         → error (with the CLI's output)
// Only signed_in lets a Codex agent start; every other state refuses it (supervisor.ts) and never falls back to the
// owner's profile.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { scrubbedEnv } from '../providers/types.ts';

/** The app-owned CODEX_HOME. */
export const codexHome = (dataDir: string) => path.join(dataDir, 'codex');

/**
 * The profile's config.toml, written by the app on every start (any edit is replaced). Sandbox mode, approval policy,
 * model and effort are also passed explicitly with every thread and turn (codex.ts); these are the safe defaults.
 */
export const CODEX_PROFILE_CONFIG = `# Written by Assembly Line on every start; edits are replaced. This is the Codex profile Assembly Line's agents run
# with (CODEX_HOME). It has no MCP servers, plugins, apps, browser or computer use, and nothing from ~/.codex.
approval_policy = "never"
sandbox_mode = "read-only"
# The sign-in is stored in this folder (auth.json), not in the system keychain shared with other Codex profiles.
cli_auth_credentials_store = "file"
check_for_update_on_startup = false

[features]
apps = false
plugins = false
remote_plugin = false
plugin_sharing = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
browser_annotation_api = false
in_app_browser = false
computer_use = false
hooks = false
skill_mcp_dependency_install = false
tool_suggest = false
memories = false
`;

/** Creates the profile folder (0700) and (re)writes its config.toml (0600). Returns the CODEX_HOME path. */
export function writeCodexProfile(dataDir: string): string {
  const home = codexHome(dataDir);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const file = path.join(home, 'config.toml');
  fs.writeFileSync(file, CODEX_PROFILE_CONFIG, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return home;
}

/** The environment of every Codex process the app starts: billing variables scrubbed, CODEX_HOME = the app's profile. */
export const codexEnv = (home: string): NodeJS.ProcessEnv => scrubbedEnv({ CODEX_HOME: home });

export type CodexProfileState = 'signed_in' | 'not_signed_in' | 'other_login' | 'cli_missing' | 'error';

export interface CodexProfileStatus {
  state: CodexProfileState;
  /** The CLI's own output line (or the error), shown as is. */
  detail: string | null;
  /** The app's CODEX_HOME (shown so the owner can see where the profile lives). */
  home: string;
  /** A `codex login` the owner started from Settings and that has not ended yet. */
  login: { running: boolean; startedAt: string | null; output: string; exitCode: number | null };
}

/** Exact `codex login status` output lines (Codex CLI 0.165). */
export const LOGIN_STATUS_SIGNED_IN = 'Logged in using ChatGPT';
export const LOGIN_STATUS_NOT_SIGNED_IN = 'Not logged in';

/** The state from `codex login status`'s exit code and output (see the table at the top). */
export function loginStatusState(r: { code: number | null; output: string; missing?: boolean }): { state: CodexProfileState; detail: string | null } {
  if (r.missing) return { state: 'cli_missing', detail: null };
  const text = r.output.trim();
  if (r.code === 0) return text === LOGIN_STATUS_SIGNED_IN ? { state: 'signed_in', detail: text } : { state: 'other_login', detail: text || null };
  if (r.code === 1 && text === LOGIN_STATUS_NOT_SIGNED_IN) return { state: 'not_signed_in', detail: text };
  return { state: 'error', detail: text || `codex login status exited with ${r.code}` };
}

/** Why a Codex agent may not start in this state (the refusal shown on the agent, ticket or review), or undefined. */
export function codexRefusalReason(s: Pick<CodexProfileStatus, 'state' | 'detail'>, bin: string): string | undefined {
  const where = 'Sign in at Settings › Accounts › Codex for agents.';
  switch (s.state) {
    case 'signed_in': return undefined;
    case 'not_signed_in': return `Codex for agents isn't signed in. Assembly Line runs Codex agents on its own Codex profile, never your personal one. ${where}`;
    case 'other_login': return `Codex for agents is signed in without a ChatGPT plan${s.detail ? ` ("${s.detail}")` : ''}; Codex agents run only on a ChatGPT plan. Sign out and sign in again at Settings › Accounts › Codex for agents.`;
    case 'cli_missing': return `The Codex CLI was not found ("${bin}"). Install Codex to run Codex agents.`;
    case 'error': return `Could not check the Codex for agents sign-in: ${s.detail ?? 'unknown error'}`;
  }
}

/** Login runs longer than this are stopped (the owner can start again). */
export const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 8 * 1024;

export class CodexProfile {
  readonly home: string;
  private readonly bin: string;
  private readonly binArgs: string[];
  private loginChild?: ChildProcess;
  private loginTimer?: NodeJS.Timeout;
  private loginInfo: CodexProfileStatus['login'] = { running: false, startedAt: null, output: '', exitCode: null };
  /** Called when a login the owner started ends (to refresh clients). */
  onChange: () => void = () => {};

  constructor(o: { dataDir: string; bin: string; binArgs?: string[] }) {
    this.home = writeCodexProfile(o.dataDir);
    this.bin = o.bin; this.binArgs = o.binArgs ?? [];
  }

  get env() { return codexEnv(this.home); }

  private run(args: string[], timeoutMs = 20_000): Promise<{ code: number | null; output: string; missing?: boolean }> {
    return new Promise(resolve => {
      let output = ''; let done = false;
      const finish = (r: { code: number | null; output: string; missing?: boolean }) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
      const child = spawn(this.bin, [...this.binArgs, ...args], { env: this.env, cwd: this.home, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', d => { output += d; });
      child.stderr.on('data', d => { output += d; });
      child.on('error', (e: NodeJS.ErrnoException) => finish({ code: null, output: e.message, missing: e.code === 'ENOENT' }));
      child.on('close', code => finish({ code, output }));
      const t = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null, output: `codex ${args.join(' ')} timed out` }); }, timeoutMs);
    });
  }

  async status(): Promise<CodexProfileStatus> {
    const s = loginStatusState(await this.run(['login', 'status']));
    return { ...s, home: this.home, login: { ...this.loginInfo } };
  }

  /** Why a Codex agent may not start now, or undefined when the profile is signed in with ChatGPT. */
  async refusal(): Promise<string | undefined> { return codexRefusalReason(await this.status(), this.bin); }

  /**
   * Starts `codex login` (browser sign-in with ChatGPT) for the app's profile. The CLI opens the browser; its output
   * (with the sign-in link) is kept and shown in Settings. One at a time: a running login is returned as is.
   */
  startLogin(): CodexProfileStatus['login'] {
    if (this.loginChild) return { ...this.loginInfo };
    this.loginInfo = { running: true, startedAt: new Date().toISOString(), output: '', exitCode: null };
    const child = spawn(this.bin, [...this.binArgs, 'login'], { env: this.env, cwd: this.home, stdio: ['ignore', 'pipe', 'pipe'] });
    this.loginChild = child;
    const add = (d: Buffer | string) => { this.loginInfo.output = (this.loginInfo.output + String(d)).slice(-OUTPUT_CAP); };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const end = (code: number | null, err?: string) => {
      if (this.loginChild !== child) return;
      clearTimeout(this.loginTimer);
      this.loginChild = undefined;
      if (err) add(`\n${err}`);
      this.loginInfo = { ...this.loginInfo, running: false, exitCode: code };
      this.onChange();
    };
    child.on('error', (e: NodeJS.ErrnoException) => end(null, e.code === 'ENOENT' ? `The Codex CLI was not found ("${this.bin}").` : e.message));
    child.on('close', code => end(code));
    this.loginTimer = setTimeout(() => { add('\nStopped: the sign-in was not finished within 10 minutes.'); child.kill('SIGTERM'); }, LOGIN_TIMEOUT_MS);
    this.loginTimer.unref();
    return { ...this.loginInfo };
  }

  /** Stops a running `codex login` the owner started. */
  cancelLogin() {
    if (!this.loginChild) return;
    this.loginInfo.output += '\nCancelled.';
    this.loginChild.kill('SIGTERM');
  }

  /** `codex logout` for the app's profile only (removes its own auth.json). */
  async signOut(): Promise<CodexProfileStatus> {
    const r = await this.run(['logout']);
    if (r.missing) throw new Error(`The Codex CLI was not found ("${this.bin}").`);
    return this.status();
  }

  stop() { this.cancelLogin(); }
}
