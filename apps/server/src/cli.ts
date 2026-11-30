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

const instance = createApp({ dbPath, demo, allowedHosts, allowedOrigins });
const running = instance.listen(port, host);

console.log(`Assembly Line v2 running at http://${host}:${port}/`);
console.log(`Data: ${dbPath}${demo ? ' (demo mode)' : ''}`);
if (instance.demoRepoPath) console.log(`Demo repo: ${instance.demoRepoPath}`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // App previews first: they are separate processes, and closing connections may take a while.
  await instance.dispose();
  await running.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Attached to a terminal, closing it ends the server (as it does by default), but not its previews without this.
if (process.stdout.isTTY) process.on('SIGHUP', shutdown);
