// A server's attachments store in its own process, so the folder lock is held by an operating-system process (see
// attachments-server.test.ts). usage: node attachment-folder-lock.ts <db path> <attachments dir>
// Prints `ready` once loaded; on the line `go` it opens the store and prints `{ busy, folder }` as JSON. It holds the
// store until its stdin ends, then releases it and exits.
import readline from 'node:readline';
import { openDatabase, Store } from '#store';

const [dbPath, attachmentsDir] = process.argv.slice(2) as [string, string];
const db = openDatabase(dbPath);
let store: Store | null = null;

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line !== 'go' || store !== null) return;
  store = new Store(db, { attachmentsDir });
  process.stdout.write(`${JSON.stringify({ busy: store.attachments.busy, folder: store.attachments.folder })}\n`);
});
lines.on('close', () => {
  store?.attachments.release();
  db.close();
  process.exit(0);
});
process.stdout.write('ready\n');
