#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.ts';

const port = Number(process.env.AL_PORT ?? 4317);
const host = process.env.AL_HOST ?? '127.0.0.1';
const demo = process.env.AL_DEMO === '1';

const defaultDataDir =
  process.env.AL_DATA_DIR ||
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'AssemblyLine-v2')
    : path.join(os.homedir(), '.assembly-line'));

const dbPath = demo
  ? path.join(defaultDataDir, 'demo.sqlite')
  : path.join(defaultDataDir, 'assembly-line.sqlite');

const list = (raw: string | undefined) => (raw ?? '').split(',').map((h) => h.trim()).filter(Boolean);
// Comma-separated extra hostnames accepted in Host (needed only when binding beyond loopback).
const allowedHosts = list(process.env.AL_ALLOWED_HOSTS);
// Comma-separated extra origins (http://name:port) whose pages may call this server.
const allowedOrigins = list(process.env.AL_ALLOWED_ORIGINS);

// `dataDir`: pinned ACP adapters installed from Settings go to `<dataDir>/tools/<agentId>/<version>/`.
const instance = createApp({ dbPath, demo, allowedHosts, allowedOrigins, dataDir: defaultDataDir });
const running = instance.listen(port, host);

console.log(`Assembly Line v2 running at http://${host}:${port}/`);
console.log(`Data: ${dbPath}${demo ? ' (demo mode)' : ''}`);
if (instance.demoRepoPath) console.log(`Demo repo: ${instance.demoRepoPath}`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // App previews first: ending one takes up to its grace period, and what closing the connections takes must not add to
  // that. A server that ends without getting here (SIGKILL, a crash, SIGHUP when its terminal closes: it is not detached
  // from it) does not end them itself; each preview's supervisor does when it loses the server.
  // The attachments folder in the same call, while previews end: new uploads, claims, keeps and removals are refused at
  // once (503, though the listener still answers); those already under way finish (up to 10 s); only then is the
  // folder's lock given up, so no write of this server lands after another server has taken the folder.
  await instance.dispose();
  await running.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
