import { openDb } from '../server/db/index.ts';
import { Store, type Participant } from '../server/core/store.ts';
import { EventBus } from '../server/core/events.ts';
import { Engine, type EngineOptions } from '../server/core/engine.ts';
import { FakeProvider, type FakeReply } from '../server/providers/fake.ts';
import type { ProviderId, TurnRequest } from '../server/providers/types.ts';

export type Script = (req: TurnRequest, n: number) => FakeReply | Promise<FakeReply>;

/** A group with GPT (stateless fake) and Claude (fake standing in for the stateful CLI). */
export function setup(opts: { mode?: 'manual' | 'auto' | 'settle'; autoLimit?: number; settleCeiling?: number;
  engine?: EngineOptions; gptProvider?: ProviderId; claudeProvider?: ProviderId } = {}) {
  const db = openDb(':memory:');
  const store = new Store(db);
  const bus = new EventBus();
  const scripts = new Map<string, Script>();
  const perParticipantCalls = new Map<string, TurnRequest[]>();
  const route = (req: TurnRequest, _n: number) => {
    const pid = req.sessionKey.split(':')[1];
    const list = perParticipantCalls.get(pid) ?? [];
    list.push(req);
    perParticipantCalls.set(pid, list);
    const s = scripts.get(pid);
    return s ? s(req, list.length - 1) : { text: 'ok' };
  };
  const gptP = new FakeProvider(route, opts.gptProvider ?? 'fake');
  const claudeP = opts.claudeProvider === 'fake' ? gptP : new FakeProvider(route, opts.claudeProvider ?? 'claude-cli');
  const providers = claudeP === gptP ? [gptP] : [gptP, claudeP];
  const engine = new Engine(store, bus, providers, opts.engine);
  const project = store.createProject({ name: 'Learning Platform', description: 'An adaptive learning product.' });
  const group = store.createGroup({ projectId: project.id, name: 'Architecture', defaultMode: opts.mode ?? 'manual',
    autoLimit: opts.autoLimit ?? 4, settleCeiling: opts.settleCeiling ?? 12 });
  const gpt = store.addParticipant({ groupId: group.id, name: 'GPT', provider: gptP.id, model: 'fake-large', effort: 'high',
    roleTitle: 'Product Manager' });
  const claude = store.addParticipant({ groupId: group.id, name: 'Claude', provider: claudeP.id, model: 'fake-large', effort: 'high',
    roleTitle: 'Technical Lead' });
  const discussion = store.createDiscussion({ groupId: group.id, topic: 'Assessment engine' });
  const calls = (p: Participant) => perParticipantCalls.get(p.id) ?? [];
  const say = async (text: string, extra: { clientId?: string; targets?: string[] } = {}) => {
    const res = engine.postOwnerMessage({ discussionId: discussion.id, text, ...extra });
    await engine.waitIdle(discussion.id);
    return res;
  };
  const transcript = () => store.messages(discussion.id);
  return { db, store, bus, engine, project, group, gpt, claude, discussion, scripts, calls, say, transcript, gptP, claudeP };
}

export const lastUserText = (req: TurnRequest) => req.input.filter(i => i.role === 'user').map(i => i.text).join('\n');
