// The Run tests' setup command: appends the checkout's version to SETUP_LOG (outside the checkout) and exits with
// SETUP_EXIT (default 0).
import fs from 'node:fs';
console.log('installing');
if (process.env.SETUP_LOG) fs.appendFileSync(process.env.SETUP_LOG, `${fs.existsSync('version.txt') ? fs.readFileSync('version.txt', 'utf8').trim() : 'none'}\n`);
process.exit(Number(process.env.SETUP_EXIT || 0));
