// Boots the real composition root (createApp) with fake providers posing as ChatGPT and Claude.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { FakeProvider, type FakeResponder } from '../server/providers/fake.ts';
import type { TurnRequest } from '../server/providers/types.ts';

export async function boot(script: (who: 'gpt' | 'claude', req: TurnRequest) => ReturnType<FakeResponder>) {
  const gpt = new FakeProvider(req => script('gpt', req), 'chatgpt');
  const claude = new FakeProvider(req => script('claude', req), 'claude-cli');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-p1-'));
  const app = await createApp({ config: { dataDir, port: 0 }, providers: [gpt, claude], token: 'tok', staticDir: dataDir });
  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
      method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const project = (await api('/projects', { method: 'POST', body: { name: 'Learning Platform' } })).body;
  const g = (await api(`/projects/${project.id}/groups`, { method: 'POST', body: { name: 'Architecture', participants: [
    { name: 'GPT', provider: 'chatgpt', model: 'fake-large', roleTitle: 'Product Manager' },
    { name: 'Claude', provider: 'claude-cli', model: 'fake-large', roleTitle: 'Technical Lead' },
  ] } })).body;
  const discussion = g.discussions[0];
  const say = async (text: string, d = discussion.id) => {
    await api(`/discussions/${d}/messages`, { method: 'POST', body: { text } });
    await app.engine.waitIdle(d);
  };
  return { app, api, project, group: g.group, discussion, gpt, claude, say, close: () => app.close() };
}


/**
 * A project with its rooms (Product, Design, Engineering; docs/ARCHITECTURE.md §6.7). `before` runs first (e.g. to set
 * Settings → Defaults). ChatGPT is stateless; the Claude fake stands in for the stateful CLI (sessions per chapter).
 */
export async function bootRooms(script: (who: 'gpt' | 'claude', req: TurnRequest) => ReturnType<FakeResponder>,
  before?: (api: (p: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const gpt = new FakeProvider(req => script('gpt', req), 'chatgpt');
  const claude = new FakeProvider(req => script('claude', req), 'claude-cli');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-rooms-'));
  const app = await createApp({ config: { dataDir, port: 0 }, providers: [gpt, claude], token: 'tok', staticDir: dataDir });
  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
      method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  if (before) await before(api);
  const project = (await api('/projects', { method: 'POST', body: { name: 'Learning Platform' } })).body;
  const rooms = async () => (await api(`/projects/${project.id}/rooms`)).body.rooms as any[];
  const room = async (stage: 'define' | 'design' | 'plan') => (await rooms()).find(r => r.stage === stage);
  /** The owner types into the room's current chapter and waits until every reply (and chapter run) is done. */
  const say = async (stage: 'define' | 'design' | 'plan', text: string) => {
    const r = await room(stage);
    const res = await api(`/discussions/${r.current.id}/messages`, { method: 'POST', body: { text } });
    await app.engine.waitIdle(r.current.id);
    return res;
  };
  return { app, api, project, rooms, room, say, gpt, claude, close: () => app.close() };
}
