import { createApp } from './app.ts';

const app = await createApp();
console.log(`Founders Office is running at ${app.url}`);
console.log(`Data: ${app.config.dataDir}`);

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
