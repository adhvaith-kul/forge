import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MergeProcess, runnerState } from '#build';

const LIMITS = { timeoutMs: 20_000, graceMs: 500 };
const env = { PATH: process.env.PATH };
const sh = (script: string, cwd = os.tmpdir()) => ({ bin: 'sh', args: ['-c', script], cwd, env });

function temp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-runner-')));
}

test('a runner does nothing before it is told to go, and ends when its channel closes', async () => {
  const runner = await MergeProcess.start();
  assert.equal(await runnerState(runner.identity), 'alive');
  await runner.cancel();
  assert.equal(await runnerState(runner.identity), 'ended');
});

test('the result of the command is told when everything it started is over', async () => {
  const dir = temp();
  const ok = await (await MergeProcess.start()).run(sh('echo out; (sleep 0.4; echo late > late) >/dev/null 2>&1 &', dir), null, LIMITS);
  assert.deepEqual([ok.code, ok.said], [0, 'out']);
  assert.ok(fs.existsSync(path.join(dir, 'late')));
  const failed = await (await MergeProcess.start()).run(sh('echo why >&2; exit 3'), null, LIMITS);
  assert.deepEqual([failed.code, failed.said], [3, 'why']);
  const absent = await (await MergeProcess.start()).run({ bin: '/nonexistent/x', args: [], cwd: dir, env }, null, LIMITS);
  assert.equal(absent.code, null);
  fs.rmSync(dir, { recursive: true });
});

test('what a failed command began is taken back, only where the check says it is its own', async () => {
  const dir = temp();
  const cleanup = (equals: string) => ({ check: sh('echo mine'), equals, command: sh('echo done > cleaned', dir) });
  const cleaned = () => fs.existsSync(path.join(dir, 'cleaned'));
  await (await MergeProcess.start()).run(sh('exit 0'), cleanup('mine'), LIMITS);
  assert.equal(cleaned(), false, 'it did not fail');
  await (await MergeProcess.start()).run(sh('exit 1'), cleanup('other'), LIMITS);
  assert.equal(cleaned(), false, 'not its own');
  await (await MergeProcess.start()).run(sh('exit 1'), cleanup('mine'), LIMITS);
  assert.equal(cleaned(), true);
  fs.rmSync(dir, { recursive: true });
});

test('the command runs only when every check prints what it has to, and the first that does not is told', async () => {
  const dir = temp();
  const ran = () => fs.existsSync(path.join(dir, 'ran'));
  const run = async (...checks: Array<[script: string, equals: string]>) =>
    (await MergeProcess.start()).run(sh('touch ran', dir), { check: sh('echo mine'), equals: 'mine', command: sh('touch cleaned', dir) }, LIMITS, checks.map(([script, equals]) => ({ command: sh(script, dir), equals })));
  assert.deepEqual(await run(['echo yes', 'yes'], ['echo other', 'this'], ['touch third', '']), { code: null, said: '', stdout: '', unmet: { index: 1, code: 0, said: 'other' } });
  assert.deepEqual((await run(['echo yes; echo why >&2; exit 2', 'yes'])).unmet, { index: 0, code: 2, said: 'why' });
  assert.equal((await run(['printf x', ''])).unmet?.index, 0);
  assert.deepEqual([ran(), fs.existsSync(path.join(dir, 'third')), fs.existsSync(path.join(dir, 'cleaned'))], [false, false, false]);
  const met = await run(['echo yes', 'yes'], ['true', '']);
  assert.deepEqual([met.code, met.unmet, ran()], [0, null, true]);
  fs.rmSync(dir, { recursive: true });
});

test('past its time nothing more is run, also when only the checks were', async () => {
  const dir = temp();
  const { code, unmet, said } = await (await MergeProcess.start()).run(sh('touch ran', dir), null, { timeoutMs: 300, graceMs: 2_000 }, [{ command: sh("trap 'echo yes; exit 0' TERM; while true; do sleep 0.05; done"), equals: 'yes' }]);
  assert.deepEqual([code, unmet, said], [null, null, 'It was ended before it finished']);
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false);
  fs.rmSync(dir, { recursive: true });
});

test('past its time the group is ended: asked first, then killed', async () => {
  const dir = temp();
  const asked = await (await MergeProcess.start()).run(sh("trap 'echo bye > bye; exit 0' TERM; while true; do sleep 0.05; done", dir), null, { timeoutMs: 300, graceMs: 3_000 });
  assert.equal(asked.code, null, 'ended, whatever it said');
  assert.ok(fs.existsSync(path.join(dir, 'bye')));
  const began = Date.now();
  const runner = await MergeProcess.start();
  const killed = await runner.run(sh("trap '' TERM; while true; do sleep 0.05; done"), null, { timeoutMs: 300, graceMs: 300 });
  assert.equal(killed.code, null);
  assert.ok(Date.now() - began < 6_000);
  assert.equal(await runnerState(runner.identity), 'ended');
  fs.rmSync(dir, { recursive: true });
});

test('a process with the same id that started at another time is another one', async () => {
  const runner = await MergeProcess.start();
  assert.equal(await runnerState({ ...runner.identity, startedAt: 'another time' }), 'ended');
  await runner.cancel();
  // Where the processes cannot be listed, nothing can be told.
  assert.equal(await runnerState(runner.identity, '/nonexistent/ps'), 'unknown');
  const dir = temp();
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\necho something else\n', { mode: 0o755 });
  assert.equal(await runnerState(runner.identity, path.join(dir, 'ps')), 'unknown');
  fs.rmSync(dir, { recursive: true });
});
