// A tiny product for the Run tests (test/run.test.ts): serves HTTP on the port in PORT (or port.txt), logs to stdout and
// stderr, and behaves as the env asks: EXIT_CODE exits at once, LINES prints that many lines, IGNORE_TERM ignores
// SIGTERM, HEALTH_DELAY_MS makes /health answer 503 for that long. It reports whether it can see OPENAI_API_KEY.
import http from 'node:http';
import fs from 'node:fs';

const t0 = Date.now();
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : null);
if (process.env.EXIT_CODE) { console.log('exiting by myself'); process.exit(Number(process.env.EXIT_CODE)); }
const port = Number(process.env.PORT || read('port.txt'));
const version = read('version.txt') ?? 'none';
for (let i = 1; i <= Number(process.env.LINES || 0); i++) console.log(`line ${i}`);
console.error('stderr hello');
console.log(`secret visible: ${process.env.OPENAI_API_KEY ? 'yes' : 'no'}; greeting: ${process.env.GREETING ?? '-'}; cwd: ${process.cwd()}`);
const server = http.createServer((req, res) => {
  if (req.url === '/health' && Date.now() - t0 < Number(process.env.HEALTH_DELAY_MS || 0)) { res.writeHead(503); res.end('not yet'); return; }
  res.end(`version ${version}`);
});
server.listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
process.on('SIGTERM', () => {
  if (process.env.IGNORE_TERM) { console.log('ignoring SIGTERM'); return; }
  console.log('got SIGTERM');
  server.close();
  process.exit(0);
});
