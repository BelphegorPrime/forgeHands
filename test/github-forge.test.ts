// The GitHub prototype: the read-only transport and the two action run reads the hotfix mirror check needs. Every other member is refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubForge, githubTransport } from '#src/forge/github/index.js';
import type { FetchInit } from '#src/types.js';

const token = 'ghp_fixture_token_value';
const sha = 'a'.repeat(40);

// A fake fetch that records each call and answers with the canned response.
function fakeFetch(status = 200, body: unknown = { total_count: 0, workflow_runs: [] }, link?: string) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const send = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (link !== undefined) headers.link = link;
    return new Response(JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return { send, calls };
}

function forgeWith(send: typeof fetch) {
  return new GitHubForge(githubTransport({ token, timeoutMs: 5000 }, send));
}

test('the run list goes to the exact GitHub path with the push event, the bare branch, the head sha and paging, with the bearer token', async () => {
  const { send, calls } = fakeFetch();
  const forge = forgeWith(send);
  const read = await forge.actionRunsOf('owner/repo', {
    ref: 'refs/heads/release/1.2',
    headSha: sha,
    workflowId: '4242',
    limit: 20,
  });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url.origin + url.pathname, 'https://api.github.com/repos/owner/repo/actions/workflows/4242/runs');
  assert.equal(url.searchParams.get('event'), 'push');
  assert.equal(url.searchParams.get('branch'), 'release/1.2');
  assert.equal(url.searchParams.get('head_sha'), sha);
  assert.equal(url.searchParams.get('per_page'), '20');
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(init.method, 'GET');
  assert.equal((init.headers as Record<string, string>).authorization, 'Bearer ' + token);
  assert.equal((init.headers as Record<string, string>).accept, 'application/vnd.github+json');
  assert.deepEqual(read, { body: { total_count: 0, workflow_runs: [] }, total: null, next: false });
});

test('a non-2xx answer throws naming the method, path and status, and the error never contains the token', async () => {
  const { send } = fakeFetch(403, { message: 'forbidden' });
  const forge = forgeWith(send);
  await assert.rejects(
    forge.actionRunsOf('owner/repo', { ref: 'refs/heads/release/1.2', headSha: sha, workflowId: '4242', limit: 20 }),
    (error: Error) => {
      assert.match(error.message, /^GET \/actions\/workflows\/4242\/runs\?.* -> HTTP 403$/);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
});

test('next is true when the Link header names rel="next", and false when it does not', async () => {
  const withNext = fakeFetch(
    200,
    { total_count: 1, workflow_runs: [] },
    '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=9>; rel="last"',
  );
  const readWithNext = await forgeWith(withNext.send).actionRunJobList('owner/repo', '77', 2);
  assert.equal(readWithNext.next, true);

  const withoutNext = fakeFetch(200, { jobs: [] }, '<https://api.github.com/x?page=1>; rel="prev"');
  const readWithoutNext = await forgeWith(withoutNext.send).actionRunJobList('owner/repo', '77', 2);
  assert.equal(readWithoutNext.next, false);
});

test('a non-numeric workflow id is refused before any request is sent', async () => {
  for (const workflowId of ['abc', '12x', '0', '-3', '', '1.5', '../runs']) {
    const { send, calls } = fakeFetch();
    const forge = forgeWith(send);
    await assert.rejects(
      forge.actionRunsOf('owner/repo', { ref: 'refs/heads/release/1.2', headSha: sha, workflowId, limit: 20 }),
      /github_workflow_id_invalid/,
    );
    assert.equal(calls.length, 0);
  }
});

test('a bad repository name is refused before any request is sent', async () => {
  for (const repository of [
    'owner',
    'Owner/repo',
    'owner/repo/extra',
    '../repo',
    'owner/..',
    'owner/./x',
    'owner/re po',
    '',
  ]) {
    const { send, calls } = fakeFetch();
    const forge = forgeWith(send);
    await assert.rejects(forge.actionRunJobList(repository, '77', 2), /github_repository_invalid/);
    assert.equal(calls.length, 0);
  }
});

test('the job list needs an attempt number and refuses without one before any request is sent', async () => {
  const { send, calls } = fakeFetch();
  const forge = forgeWith(send);
  await assert.rejects(forge.actionRunJobList('owner/repo', '77'), /github_attempt_required/);
  assert.equal(calls.length, 0);

  // With the attempt it goes to the per-attempt job path, with the paging the check reads.
  const read = await forgeWith(fakeFetch(200, { total_count: 0, jobs: [] }).send).actionRunJobList(
    'owner/repo',
    '77',
    3,
  );
  assert.deepEqual(read.body, { total_count: 0, jobs: [] });
});

test('the job list goes to the per-attempt jobs path with per_page 100 and page 1', async () => {
  const { send, calls } = fakeFetch(200, { total_count: 0, jobs: [] });
  await forgeWith(send).actionRunJobList('owner/repo', '77', 3);
  const { url } = calls[0];
  assert.equal(url.pathname, '/repos/owner/repo/actions/runs/77/attempts/3/jobs');
  assert.equal(url.searchParams.get('per_page'), '100');
  assert.equal(url.searchParams.get('page'), '1');
});

test('every write throws github_prototype_unsupported and never calls fetch: the writes come in phase 3', async () => {
  const { send, calls } = fakeFetch();
  const forge = forgeWith(send);
  assert.throws(() => forge.closePull('owner/repo', 1), /github_prototype_unsupported/);
  assert.throws(() => forge.addComment('owner/repo', 1, 'x'), /github_prototype_unsupported/);
  assert.throws(() => forge.mergePull('owner/repo', 1, {} as never), /github_prototype_unsupported/);
  assert.throws(() => forge.addLabels('owner/repo', 1, [], 'pull' as never), /github_prototype_unsupported/);
  assert.throws(() => forge.webhookPath, /github_prototype_unsupported/);
  assert.equal(calls.length, 0);
});

test('the transport refuses any method other than GET before any request is sent', async () => {
  const { send, calls } = fakeFetch();
  const transport = githubTransport({ token, timeoutMs: 5000 }, send);
  await assert.rejects(transport('owner/repo', 'POST', '/issues', {}), /github_prototype_read_only/);
  assert.equal(calls.length, 0);
});

test('requests refuse redirects and carry their timeout', async () => {
  const { send, calls } = fakeFetch();
  await forgeWith(send).actionRunJobList('owner/repo', '77', 3);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal((calls[0].init as FetchInit).timeoutMs, 5000);
});
