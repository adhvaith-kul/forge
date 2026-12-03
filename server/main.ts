import { createApp } from './app.ts';

const app = await createApp();
console.log(`Assembly Line is running at ${app.url}`);
console.log(`Data: ${app.config.dataDir}`);

if (process.env.AL_LOG !== '0') {
  const ts = () => new Date().toTimeString().slice(0, 8);
  const log = (tag: string, msg: string, detail?: string | null) => {
    console.log(`${ts()} ${`[${tag}]`.padEnd(10)} ${msg}`);
    if (detail) console.log(`                    └─ ${detail.replace(/\s+/g, ' ').trim()}`);
  };
  const lastAgentState = new Map<string, string>();
  app.bus.subscribe(({ event: e }) => {
    switch (e.type) {
      case 'run.updated': {
        const r = e.run;
        log('run', `${r.id} ${r.status}${r.modelReported ? ` (${r.modelReported})` : ''}`, r.errorMessage);
        break;
      }
      case 'agent.updated':
        for (const n of e.nodes) {
          if (lastAgentState.get(n.id) === n.state) continue;
          lastAgentState.set(n.id, n.state);
          log('agent', `${n.name} (${n.harness}/${n.modelRequested ?? '?'}) -> ${n.state}`, n.error);
        }
        break;
      case 'cto.updated': log('cto', `${e.projectId} ${e.what}`); break;
      case 'ticket.updated': log('ticket', e.ticketId); break;
      case 'work_mode.updated': log('work', `${e.projectId} ${e.on ? 'ON' : 'OFF'}`); break;
      case 'settings.updated': log('settings', e.what); break;
      case 'room.updated': log('room', `${e.projectId} ${e.groupId}`); break;
      case 'discussion.updated': log('chat', `${e.discussionId} ${e.discussion.status}/${e.discussion.chapterState}`); break;
      case 'artifact.updated': log('doc', e.artifactId); break;
      case 'roadmap.updated': log('roadmap', e.projectId); break;
      case 'kb.updated': log('kb', e.projectId); break;
      case 'provider.status': log('provider', e.provider); break;
    }
  });
}

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    console.log('\nShutting down…');
    await app.close().catch(e => console.error(e));
    process.exit(0);
  });
}
