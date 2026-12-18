// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubTransport } from '#src/forge/github/index.js';
import { GitHubForge } from '#src/forge/github/index.js';
import { checkRunState, combinedStatus, mapPull } from '#src/forge/github/read.js';

const sha = 'a'.repeat(40);

// Answers by path (the path includes the query). A path with no entry answers 404.
function router(routes, { links = {} } = {}) {
  const calls = [];
  const send = async (input) => {
    const url = new URL(String(input));
    const key = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '') + url.search;
    calls.push(key);
    const route = routes[key];
    if (route === undefined) return new Response('{}', { status: 404 });
    const headers = { 'content-type': 'application/json' };
    if (links[key]) headers.link = links[key];
    return new Response(JSON.stringify(route), { status: 200, headers });
  };
  const forge = new GitHubForge(githubTransport({ timeoutMs: 5000 }, send));
  return { forge, calls };
}

const rawPull = {
  number: 7,
  title: 'feat: a thing',
  body: null,
  state: 'closed',
  merged_at: '2026-12-17T10:00:00Z',
  merge_commit_sha: 'b'.repeat(40),
  merged_by: { login: 'marcel' },
  updated_at: '2026-12-17T10:00:00Z',
  html_url: 'https://github.com/o/r/pull/7',
  user: { login: 'agent' },
  head: { ref: 'ai/issue-6', sha, repo: { full_name: 'o/r' } },
  base: { ref: 'master', sha: 'c'.repeat(40), repo: { full_name: 'o/r' } },
  labels: [{ id: 1, name: 'ai:plan' }],
};

test('github read: a pull request is mapped into the core shape, merged from merged_at, mergeable left undefined while GitHub has not computed it', () => {
  const pr = mapPull(rawPull);
  assert.equal(pr.merged, true);
  assert.equal(pr.body, '');
  assert.equal(pr.mergeable, undefined);
  assert.deepEqual(pr.head, { ref: 'ai/issue-6', sha, repo: { full_name: 'o/r' } });
  assert.deepEqual(pr.merged_by, { login: 'marcel' });
  assert.equal(pr.labels[0].name, 'ai:plan');
});

test('github read: a pull request from a deleted fork has no head repository, so the core sees a fork it cannot match', () => {
  const pr = mapPull({ ...rawPull, head: { ref: 'x', sha, repo: null } });
  assert.equal(pr.head.repo, null);
});

test('github read: a check run that completed with success is green, one that is still running is pending, one that failed or was cancelled is a failure', () => {
  assert.equal(checkRunState({ name: 'a', status: 'completed', conclusion: 'success' }), 'success');
  assert.equal(checkRunState({ name: 'a', status: 'completed', conclusion: 'skipped' }), 'success');
  assert.equal(checkRunState({ name: 'a', status: 'in_progress', conclusion: null }), 'pending');
  assert.equal(checkRunState({ name: 'a', status: 'completed', conclusion: 'cancelled' }), 'failure');
  assert.equal(checkRunState({ name: 'a', status: 'completed', conclusion: 'timed_out' }), 'failure');
});

test('github read: a commit with check runs and no legacy status is judged by its check runs, not reported as "no CI"', () => {
  const status = combinedStatus(sha, [], [{ name: 'test', status: 'completed', conclusion: 'success' }]);
  assert.equal(status.state, 'success');
  assert.equal(status.total_count, 1);
});

test('github read: one failing check among green ones makes the commit a failure, and a pending one holds it back', () => {
  const failing = combinedStatus(
    sha,
    [],
    [
      { name: 'a', status: 'completed', conclusion: 'success' },
      { name: 'b', status: 'completed', conclusion: 'failure' },
    ],
  );
  assert.equal(failing.state, 'failure');
  const pending = combinedStatus(
    sha,
    [{ context: 'legacy', state: 'pending' }],
    [{ name: 'a', status: 'completed', conclusion: 'success' }],
  );
  assert.equal(pending.state, 'pending');
});

test('github read: a commit with neither statuses nor check runs is pending, never green', () => {
  const status = combinedStatus(sha, [], []);
  assert.equal(status.state, 'pending');
  assert.equal(status.total_count, 0);
});

test('github read: getPull goes to the pull path and maps the answer', async () => {
  const { forge, calls } = router({ '/pulls/7': rawPull });
  const pr = await forge.getPull('o/r', 7);
  assert.deepEqual(calls, ['/pulls/7']);
  assert.equal(pr.number, 7);
});

test('github read: listPulls asks for the state, the page and the newest-updated order', async () => {
  const { forge, calls } = router({
    '/pulls?state=closed&per_page=50&page=2&sort=updated&direction=desc': [rawPull],
  });
  const pulls = await forge.listPulls('o/r', { state: 'closed', limit: 50, sort: 'recentupdate', page: 2 });
  assert.equal(pulls.length, 1);
  assert.equal(calls.length, 1);
});

test('github read: a comparison that reaches 300 changed files is incomplete and throws, never a short list', async () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: 'f' + i }));
  const { forge } = router({ '/compare/master...feature': { total_commits: 2, files } });
  await assert.rejects(forge.compare('o/r', 'master', 'feature'), /github_compare_incomplete/);
});

test('github read: a branch that does not exist has no tip (null), other failures throw', async () => {
  const { forge } = router({});
  assert.equal(await forge.branchTip('o/r', 'gone'), null);
});

test('github read: the tip of an existing branch is its commit sha', async () => {
  const { forge } = router({ '/branches/master': { name: 'master', commit: { sha } } });
  assert.equal(await forge.branchTip('o/r', 'master'), sha);
});

test('github read: a non-list answer where a list is read throws, it is not taken as an empty list', async () => {
  const { forge } = router({ '/tags?per_page=100&page=1': { message: 'nope' } });
  await assert.rejects(forge.listTags('o/r'), /github_answer_invalid/);
});

test('github read: tags are read over every page the forge names', async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ name: 't' + i }));
  const { forge, calls } = router({
    '/tags?per_page=100&page=1': full,
    '/tags?per_page=100&page=2': [{ name: 'last' }],
  });
  const tags = await forge.listTags('o/r');
  assert.equal(tags.length, 101);
  assert.equal(tags.at(-1), 'last');
  assert.equal(calls.length, 2);
});

test('github read: labels of an issue are read in full, pages included', async () => {
  const { forge } = router({
    '/issues/7/labels?per_page=100&page=1': [{ id: 1, name: 'a' }],
  });
  const labels = await forge.labelsOf('o/r', 7);
  assert.deepEqual(labels, [{ id: 1, name: 'a' }]);
});

test('github read: a commit status is read from both the status and the check run lists', async () => {
  const { forge, calls } = router({
    ['/commits/' + sha + '/status?per_page=100&page=1']: { statuses: [] },
    ['/commits/' + sha + '/check-runs?per_page=100&page=1']: {
      total_count: 1,
      check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    },
  });
  const status = await forge.commitStatus('o/r', sha);
  assert.equal(status.state, 'success');
  assert.equal(calls.length, 2);
});

test('github read: an invalid commit sha is refused before any request', async () => {
  const { forge, calls } = router({});
  await assert.rejects(forge.commitStatus('o/r', 'not-a-sha'), /github_head_sha_invalid/);
  assert.equal(calls.length, 0);
});

test('github read: the repository reads its default branch in lower case', async () => {
  const { forge } = router({ '': { full_name: 'Owner/Repo', default_branch: 'master' } });
  assert.deepEqual(await forge.getRepository('o/r'), { full_name: 'owner/repo', default_branch: 'master' });
});

test('github read: the work in progress marker is read from the title, as on Forgejo', () => {
  const { forge } = router({});
  assert.equal(forge.isWip('WIP: a thing'), true);
  assert.equal(forge.stripWip('[WIP] a thing'), 'a thing');
  assert.equal(forge.isWip('a thing'), false);
});
