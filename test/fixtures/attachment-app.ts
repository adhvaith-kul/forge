// A whole server (`createApp`) in its own process (see attachments-server.test.ts).
// usage: node attachment-app.ts <db path> [lock retry ms, or '' for the default] [attachments dir]
// Its own lines start with `@` (anything else on stdout is the server's logging). Prints `@ready` once loaded; on the
// line `go` it starts the app and prints `@{ busy, folder }` as JSON, and `@owner` when it takes the attachments
// folder's lock later. On `upload` it uploads a small text file and prints `@upload <status>`. When its stdin ends it
// disposes of the app and exits.
import readline from 'node:readline';
import { createApp } from '../../apps/server/src/app.ts';

const [dbPath, retryMs, attachmentsDir] = process.argv.slice(2) as [string, string | undefined, string | undefined];
const say = (line: string) => process.stdout.write(`@${line}\n`);
let instance: ReturnType<typeof createApp> | null = null;

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line === 'go' && instance === null) {
    instance = createApp({
      dbPath,
      ...(retryMs === undefined || retryMs === '' ? {} : { attachmentLockRetryMs: Number(retryMs) }),
      ...(attachmentsDir === undefined ? {} : { attachmentsDir }),
    });
    instance.store.attachments.onOwner(() => say('owner'));
    say(JSON.stringify({ busy: instance.store.attachments.busy, folder: instance.store.attachments.folder }));
  } else if (line === 'upload' && instance !== null) {
    const form = new FormData();
    form.append('file', new File(['hello'], 'a.txt'));
    void Promise.resolve(instance.app.request('/api/attachments', { method: 'POST', body: form })).then((res) => say(`upload ${res.status}`));
  }
});
lines.on('close', () => {
  void (instance?.dispose() ?? Promise.resolve()).then(() => process.exit(0));
});
say('ready');
