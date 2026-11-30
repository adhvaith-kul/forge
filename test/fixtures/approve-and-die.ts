// Approves an initiative in its own process and is killed at one step of it (see blueprint-files.test.ts).
// usage: node approve-and-die.ts <db path> <initiative id> before-commit|after-commit|after-rename
import fs from 'node:fs';
import { ContextEngine } from '#context';
import { DefaultRuntimeRegistry } from '#runtime';
import { openDatabase, Store } from '#store';
import { StudioService } from '#studio';

const [dbPath, initiativeId, step] = process.argv.slice(2) as [string, string, string];

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  for (;;);
}

const db = openDatabase(dbPath);
const store = new Store(db);
const studio = new StudioService({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store) });

const exec = db.exec.bind(db);
db.exec = (sql: string) => {
  if (sql === 'COMMIT' && step === 'before-commit') die();
  exec(sql);
  if (sql === 'COMMIT' && step === 'after-commit') die();
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (step === 'after-rename') die();
};

studio.approveInitiative(initiativeId, store.getInitiative(initiativeId)!.planRevision);
process.exit(3); // it should have died
