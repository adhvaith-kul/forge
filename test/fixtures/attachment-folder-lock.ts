// A server's attachments store in its own process, so the folder lock is held by an operating-system process (see
// attachments-server.test.ts). usage: node attachment-folder-lock.ts <db path> <attachments dir> [lock retry ms]
// Its own lines start with `@` (anything else on stdout is the store's logging). Prints `@ready` once loaded; on the
// line `go` it opens the store (one that keeps trying to take the lock every <lock retry ms>, when given) and prints
// `@{ busy, folder }` as JSON; `@owner` when it takes the lock later. It holds the store until its stdin ends, then
// releases it and exits.
import readline from 'node:readline';
import { openDatabase, Store } from '#store';

const [dbPath, attachmentsDir, retryMs] = process.argv.slice(2) as [string, string, string | undefined];
const db = openDatabase(dbPath);
let store: Store | null = null;
const say = (line: string) => process.stdout.write(`@${line}\n`);

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line !== 'go' || store !== null) return;
  store = new Store(db, { attachmentsDir, ...(retryMs === undefined ? {} : { attachmentsLockRetry: { everyMs: Number(retryMs) } }) });
  store.attachments.onOwner(() => say('owner'));
  say(JSON.stringify({ busy: store.attachments.busy, folder: store.attachments.folder }));
});
lines.on('close', () => {
  store?.attachments.release();
  db.close();
  process.exit(0);
});
say('ready');
