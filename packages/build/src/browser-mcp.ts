import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLoopbackUrl } from './verifier.ts';

/** An ACP stdio MCP server the agent CLI starts for its turn (ACP `McpServerStdio`). */
export interface StdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export type BrowserMcpResolution = { server: StdioMcpServer; reason: null } | { server: null; reason: string };

export const BROWSER_MCP_NAME = 'playwright-preview';
const PACKAGE = '@playwright/mcp';
/** The command `@playwright/mcp` installs. */
const BIN_NAME = 'mcp-server-playwright';
const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The CLI script of a locally installed `@playwright/mcp`: looked for in `node_modules` from `searchFrom` up to the
 * root, never downloaded (no `npx -y` in a turn). Null when it is not installed.
 */
export function findPlaywrightMcpCli(searchFrom: string = HERE): string | null {
  let dir = path.resolve(searchFrom);
  for (;;) {
    const pkgDir = path.join(dir, 'node_modules', PACKAGE);
    const manifest = path.join(pkgDir, 'package.json');
    if (fs.existsSync(manifest)) {
      let bin: unknown;
      try {
        bin = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { bin?: unknown }).bin;
      } catch {
        return null;
      }
      const rel = typeof bin === 'string' ? bin : typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>)[BIN_NAME] : undefined;
      if (typeof rel !== 'string') return null;
      const cli = path.resolve(pkgDir, rel);
      // The script stays inside the package it was named by.
      return cli.startsWith(pkgDir + path.sep) && fs.existsSync(cli) ? cli : null;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * The browser tools a Build worker is given for its task's app: `@playwright/mcp` headless, with an in-memory profile,
 * allowed to request only `origin`, which must be loopback (http(s), localhost / 127.0.0.1 / [::1], no credentials).
 * `--allowed-origins` makes the browser abort every request to any other origin. No `--blocked-origins '*'`:
 * Playwright MCP applies the block list before the allow list, so it would block the app too. Playwright documents the
 * allow list as no security boundary (it does not follow redirects), so it narrows what the agent does, nothing more.
 *
 * `playwrightMcpBin`: the CLI script to run with Node (default: a locally installed `@playwright/mcp`). Without one
 * the server is null, with the reason: nothing is downloaded during a turn.
 */
export function buildBrowserMcpServer(input: { origin: string; playwrightMcpBin?: string | null; searchFrom?: string }): BrowserMcpResolution {
  let origin: string;
  try {
    origin = parseLoopbackUrl(input.origin).origin;
  } catch (err) {
    return { server: null, reason: `Browser tools need a loopback app URL: ${(err as Error).message}` };
  }
  const cli = input.playwrightMcpBin ?? findPlaywrightMcpCli(input.searchFrom);
  if (cli === null || !path.isAbsolute(cli) || !fs.existsSync(cli)) {
    return { server: null, reason: `${PACKAGE} is not installed (npm install ${PACKAGE}); the worker has no browser tools` };
  }
  return {
    server: { name: BROWSER_MCP_NAME, command: process.execPath, args: [cli, '--headless', '--isolated', '--allowed-origins', origin], env: [] },
    reason: null,
  };
}

/** The browser tools for a task's app at `url` (its preview, else the project's verify URL); null and why without one. */
export function resolveBrowserMcpServer(input: { url: string | null | undefined; playwrightMcpBin?: string | null; searchFrom?: string }): BrowserMcpResolution {
  if (!input.url) return { server: null, reason: 'No app preview or verify URL is set; the worker has no browser tools' };
  return buildBrowserMcpServer({ origin: input.url, playwrightMcpBin: input.playwrightMcpBin, searchFrom: input.searchFrom });
}
