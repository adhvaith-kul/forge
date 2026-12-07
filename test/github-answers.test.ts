import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GitHubClient, githubRefusal } from '#git';

// What GitHub answered is told from its answer; anything else is no answer.

/** As gh 2.106 prints it with `--include`. */
const printed = (status: string, body: unknown) => `HTTP/2.0 ${status}\nContent-Type: application/json; charset=utf-8\r\nX-Github-Request-Id: A:B\r\n\r\n${typeof body === 'string' ? body : JSON.stringify(body)}`;

test('a refusal is an answer of GitHub’s that refuses, in its own words', () => {
  for (const [stdout, refusal] of [
    [printed('405 Method Not Allowed', { message: 'Pull Request is not mergeable', documentation_url: 'x', status: '405' }), 'Pull Request is not mergeable'],
    [printed('409 Conflict', { message: 'Head branch was modified.' }), 'Head branch was modified.'],
    [printed('422 Unprocessable Entity', { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'invalid' }] }), 'Validation Failed'],
    [printed('403 Forbidden', 'not JSON'), 'HTTP 403'],
    ['HTTP/1.1 404 Not Found\n\r\n{"message":"Not Found"}', 'Not Found'],
    [printed('200 OK', { data: { enqueuePullRequest: null }, errors: [{ type: 'UNPROCESSABLE', message: 'one' }, { message: 'two' }] }), 'one; two'],
    // No answer, or none that says it was refused.
    ['', null],
    ['{"message":"Pull Request is not mergeable"}', null],
    [' HTTP/2.0 405 Method Not Allowed\n\r\n{}', null],
    ['HTTP/2.0 405 Method Not Allowed\nContent-Type: application/json\r\n', null],
    [printed('500 Internal Server Error', { message: 'Server Error' }), null],
    [printed('502 Bad Gateway', { data: null, errors: [{ message: 'Something went wrong while executing your query.' }] }), null],
    [printed('200 OK', { merged: true }), null],
    [printed('200 OK', { data: {}, errors: [] }), null],
    [printed('301 Moved Permanently', { message: 'Moved Permanently' }), null],
  ] as const) {
    assert.equal(githubRefusal(stdout), refusal, stdout);
  }
});

test('a PR is read only from a whole answer that does not contradict itself', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-gh-')));
  const path0 = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${path0}`;
  try {
    const gh = (stdout: unknown, code = 0) => {
      fs.writeFileSync(path.join(dir, 'answer'), typeof stdout === 'string' ? stdout : JSON.stringify(stdout));
      fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\ncat "${dir}/answer"\n[ ${code} = 0 ] || echo "gh: it went wrong" >&2\nexit ${code}\n`, { mode: 0o755 });
    };
    const client = new GitHubClient();
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const all = { id: 'PR_7', state: 'OPEN', merged: false, headRefOid: a, baseRefName: 'main', baseRef: { target: { oid: b } }, isInMergeQueue: false, isMergeQueueEnabled: true, autoMergeRequest: null };
    const read = async (patch: object, code = 0) => {
      gh({ data: { repository: { pullRequest: { ...all, ...patch } } } }, code);
      return client.getPullRequest(dir, 7);
    };
    const pr = { id: 'PR_7', state: 'OPEN', headSha: a, baseBranch: 'main', baseSha: b, queued: false, hasQueue: true, autoMerge: false };
    assert.deepEqual(await read({}), { ok: true, pr });
    assert.deepEqual(await read({ state: 'MERGED', merged: true, autoMergeRequest: { enabledAt: 'x' }, isInMergeQueue: true, baseRef: null }), { ok: true, pr: { ...pr, state: 'MERGED', autoMerge: true, queued: true, baseSha: null } });
    for (const patch of [
      { state: 'MERGED' }, { merged: true }, { state: 'OTHER' }, { headRefOid: 'abc' }, { isInMergeQueue: undefined }, { isMergeQueueEnabled: null },
      { autoMergeRequest: undefined }, { baseRef: undefined }, { baseRef: { target: { oid: 'x' } } }, { id: '' },
    ]) {
      assert.equal((await read(patch)).ok, false, JSON.stringify(patch));
    }
    assert.deepEqual(await read({}, 1), { ok: false, error: 'gh: it went wrong' });
    for (const answer of ['', 'null', '{"data":{"repository":{"pullRequest":null}}}', '{"data":null}']) {
      gh(answer);
      assert.equal((await client.getPullRequest(dir, 7)).ok, false, answer);
    }

    const contains = async (stdout: string, code = 0) => {
      gh(stdout, code);
      const res = await client.containsCommit(dir, a, b);
      return res.ok ? res.contained : null;
    };
    for (const [status, contained] of [['behind', true], ['identical', true], ['ahead', false], ['diverged', false], ['', false], ['behind it', false]] as const) {
      assert.equal(await contains(printed('200 OK', `${status}\n`)), contained, status);
    }
    assert.equal(await contains(printed('404 Not Found', { message: 'Not Found' }), 1), false);
    assert.equal(await contains(printed('403 Forbidden', { message: 'rate limit' }), 1), null);
    assert.equal(await contains('behind\n'), null, 'no status line');
    assert.equal(await contains('', 1), null);
    for (const command of [() => client.mergeCommand(dir, 7, 'abc'), () => client.enqueueCommand(dir, 'PR_7', '')]) assert.throws(command, /GIT_HEAD/);
  } finally {
    process.env.PATH = path0;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the CI status of a PR: any failed check fails it, an unfinished one keeps it pending, an answer that cannot be read is UNKNOWN', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-gh-ci-')));
  const path0 = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${path0}`;
  try {
    const gh = (stdout: unknown, code = 0) => {
      fs.writeFileSync(path.join(dir, 'answer'), typeof stdout === 'string' ? stdout : JSON.stringify(stdout));
      fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho "$@" > "${dir}/args"\ncat "${dir}/answer"\nexit ${code}\n`, { mode: 0o755 });
    };
    const client = new GitHubClient();
    const ci = async (statusCheckRollup: unknown, state = 'OPEN') => {
      gh({ state, mergeable: 'MERGEABLE', statusCheckRollup });
      return (await client.getPullRequestStatus(dir, 7)).ciStatus;
    };
    const run = (status: string, conclusion: string) => ({ __typename: 'CheckRun', status, conclusion });
    const context = (state: string) => ({ __typename: 'StatusContext', state });
    assert.equal(await ci([]), 'none');
    assert.equal(await ci(null), 'none');
    assert.equal(await ci([run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'SKIPPED'), context('SUCCESS')]), 'passed');
    assert.equal(await ci([run('COMPLETED', 'SUCCESS'), run('IN_PROGRESS', '')]), 'pending');
    assert.equal(await ci([run('COMPLETED', 'SUCCESS'), context('PENDING')]), 'pending');
    for (const failed of [run('COMPLETED', 'FAILURE'), run('COMPLETED', 'TIMED_OUT'), run('COMPLETED', 'CANCELLED'), context('ERROR'), context('FAILURE')]) {
      assert.equal(await ci([run('IN_PROGRESS', ''), failed]), 'failed', JSON.stringify(failed));
    }
    // STALE, and a conclusion or state not known here, is not a pass: pending, as gh counts it.
    assert.equal(await ci([run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'STALE')]), 'pending');
    assert.equal(await ci([run('COMPLETED', 'SOMETHING_NEW')]), 'pending');
    assert.equal(await ci([context('SOMETHING_NEW')]), 'pending');
    assert.equal(await ci([run('COMPLETED', 'NEUTRAL')]), 'passed');
    gh({ state: 'MERGED', mergeable: 'UNKNOWN', statusCheckRollup: [] });
    assert.deepEqual(await client.getPullRequestStatus(dir, 7), { state: 'MERGED', ciStatus: 'none', mergeable: 'UNKNOWN', headSha: null });
    // The checks are on the PR's head, which it says.
    gh({ state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'A'.repeat(40), statusCheckRollup: [run('COMPLETED', 'SUCCESS')] });
    assert.deepEqual(await client.getPullRequestStatus(dir, 7), { state: 'OPEN', ciStatus: 'passed', mergeable: 'MERGEABLE', headSha: 'a'.repeat(40) });
    assert.match(fs.readFileSync(path.join(dir, 'args'), 'utf8'), /--json state,mergeable,headRefOid,statusCheckRollup/);
    gh({ state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'not-a-sha', statusCheckRollup: [] });
    assert.equal((await client.getPullRequestStatus(dir, 7)).headSha, null);
    const unknown = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN', headSha: null };
    for (const answer of ['', 'null', '{"state":"OTHER"}', '{"statusCheckRollup":[]}']) {
      gh(answer);
      assert.deepEqual(await client.getPullRequestStatus(dir, 7), unknown, answer);
    }
    gh({ state: 'OPEN', statusCheckRollup: [run('COMPLETED', 'FAILURE')] }, 1);
    assert.deepEqual(await client.getPullRequestStatus(dir, 7), unknown);
  } finally {
    process.env.PATH = path0;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
