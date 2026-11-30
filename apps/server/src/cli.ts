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

// Comma-separated extra hostnames accepted in Host/Origin (needed only when binding beyond loopback).
const allowedHosts = (process.env.AL_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);

const instance = createApp({ dbPath, demo, allowedHosts });
const running = instance.listen(port, host);

console.log(`Assembly Line v2 running at http://${host}:${port}/`);
console.log(`Data: ${dbPath}${demo ? ' (demo mode)' : ''}`);
if (instance.demoRepoPath) console.log(`Demo repo: ${instance.demoRepoPath}`);

const shutdown = async () => {
  await running.close();
  instance.dispose();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
