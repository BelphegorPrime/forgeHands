// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DryLog } from '#src/dry.js';
import { GitHubForge, githubTransport } from '#src/forge/github/index.js';

const sha = 'a'.repeat(40);

// Answers by method and path (path includes the query). Every call is recorded with its body. A missing answer is a 404.
function wire(routes = {}) {
  const calls = [];
  const send = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '') + url.search;
    const key = init.method + ' ' + path;
    calls.push({ key, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const route = routes[key];
    if (route === undefined) return new Response('{}', { status: 404 });
    const status = route.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(route.body ?? {}), { status, headers: { 'content-type': 'application/json' } });
  };
  return { send, calls };
}

function forgeWith(send, dry = new DryLog(), options = {}) {
  return new GitHubForge(githubTransport({ token: 'secret-token', timeoutMs: 5000, ...options }, send, dry));
}

const pullBody = {
  number: 7,
  title: 'feat: a thing',
  state: 'open',
  merged: false,
  updated_at: '2026-12-18T10:00:00Z',
  head: { ref: 'ai/issue-6', sha, repo: { full_name: 'owner/repo' } },
  base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'owner/repo' } },
};

test('github write: closing a pull request sends PATCH with state closed to the pull path', async () => {
  const { send, calls } = wire({ 'PATCH /pulls/7': { body: pullBody } });
  await forgeWith(send).closePull('owner/repo', 7);
  assert.deepEqual(calls[0], { key: 'PATCH /pulls/7', body: { state: 'closed' } });
});

test('github write: a comment goes to the issue comments path with its body', async () => {
  const { send, calls } = wire({ 'POST /issues/7/comments': { body: { id: 1 } } });
  await forgeWith(send).addComment('owner/repo', 7, 'hello');
  assert.deepEqual(calls[0], { key: 'POST /issues/7/comments', body: { body: 'hello' } });
});

test('github write: a review carries its event, its body and the commit it is pinned to', async () => {
  const { send, calls } = wire({ 'POST /pulls/7/reviews': { body: { id: 9 } } });
  await forgeWith(send).submitReview('owner/repo', 7, 'approve', 'looks good', sha);
  assert.deepEqual(calls[0].body, { event: 'APPROVE', body: 'looks good', commit_id: sha });
});

test('github write: a verdict GitHub has no event for is refused before any request', async () => {
  const { send, calls } = wire({});
  await assert.rejects(forgeWith(send).submitReview('owner/repo', 7, 'maybe', 'x'), /github_review_verdict_invalid/);
  assert.equal(calls.length, 0);
});

test('github write: a merge sends the head commit as sha and the method, and a merge method GitHub lacks is refused', async () => {
  const { send, calls } = wire({ 'PUT /pulls/7/merge': { body: { merged: true } } });
  const forge = forgeWith(send);
  await forge.mergePull('owner/repo', 7, { method: 'squash', headSha: sha, deleteBranch: false });
  assert.deepEqual(calls[0], { key: 'PUT /pulls/7/merge', body: { sha, merge_method: 'squash' } });
  await assert.rejects(
    forge.mergePull('owner/repo', 7, { method: 'fast-forward-only', headSha: sha, deleteBranch: false }),
    /github_merge_method_unsupported/,
  );
});

test('github write: a merge that asks for the branch to go deletes the head branch of the same repository after merging', async () => {
  const { send, calls } = wire({
    'PUT /pulls/7/merge': { body: { merged: true } },
    'GET /pulls/7': { body: pullBody },
    'DELETE /git/refs/heads/ai%2Fissue-6': { status: 204, body: null },
  });
  await forgeWith(send).mergePull('owner/repo', 7, { method: 'merge', headSha: sha, deleteBranch: true });
  assert.equal(calls.at(-1).key, 'DELETE /git/refs/heads/ai%2Fissue-6');
});

test('github write: the branch of a fork is never deleted by a merge in this repository', async () => {
  const fork = { ...pullBody, head: { ...pullBody.head, repo: { full_name: 'someone/fork' } } };
  const { send, calls } = wire({
    'PUT /pulls/7/merge': { body: { merged: true } },
    'GET /pulls/7': { body: fork },
  });
  await forgeWith(send).mergePull('owner/repo', 7, { method: 'merge', headSha: sha, deleteBranch: true });
  assert.equal(
    calls.some((call) => call.key.startsWith('DELETE ')),
    false,
  );
});

test('github write: a branch update that GitHub refuses as a conflict is reported as conflict, not thrown', async () => {
  const { send } = wire({ 'PUT /pulls/7/update-branch': { status: 422, body: { message: 'conflict' } } });
  assert.equal(await forgeWith(send).updateBranch('owner/repo', 7), 'conflict');
});

test('github write: a label is found by name, created when it is missing, and removed by name, a label already gone is not an error', async () => {
  const created = wire({
    'GET /labels/ai%3Aplan': { status: 404 },
    'POST /labels': { body: { id: 42, name: 'ai:plan' } },
  });
  const label = await forgeWith(created.send).findOrCreateLabel('owner/repo', 'ai:plan', '0e8a16');
  assert.deepEqual(label, { id: 42, name: 'ai:plan' });
  assert.deepEqual(created.calls.at(-1).body, { name: 'ai:plan', color: '0e8a16' });

  const gone = wire({});
  await forgeWith(gone.send).removeLabel('owner/repo', 7, { id: 42, name: 'ai:plan' });
  assert.equal(gone.calls[0].key, 'DELETE /issues/7/labels/ai%3Aplan');
});

test('github write: adding labels sends their names', async () => {
  const { send, calls } = wire({ 'POST /issues/7/labels': { body: [] } });
  await forgeWith(send).addLabels('owner/repo', 7, [{ id: 1, name: 'ai:plan' }]);
  assert.deepEqual(calls[0].body, { labels: ['ai:plan'] });
});

test('github write: a dependency links to the internal id of the issue it depends on, read first from its number', async () => {
  const { send, calls } = wire({
    'GET /issues/5': { body: { id: 987, number: 5 } },
    'POST /issues/7/dependencies/blocked_by': { body: {} },
  });
  await forgeWith(send).addDependency('owner/repo', 7, 5);
  assert.deepEqual(calls.at(-1), { key: 'POST /issues/7/dependencies/blocked_by', body: { issue_id: 987 } });
});

test('github write: with DRY_RUN a write is logged and never sent, and the read before it is still real', async () => {
  const dry = new DryLog({ log() {}, error() {}, warn() {}, info() {}, debug() {} });
  const { send, calls } = wire({ 'GET /issues/7': { body: { number: 7, state: 'open' } } });
  const forge = forgeWith(send, dry, { dryRun: true, dryRunRepos: new Set() });
  await forge.closeIssue('owner/repo', 7);
  assert.equal(
    calls.some((call) => call.key.startsWith('PATCH ')),
    false,
  );
  assert.equal(dry.writes.length, 1);
  await forge.getIssue('owner/repo', 7);
  assert.equal(calls.at(-1).key, 'GET /issues/7');
});

test('github write: the agent API names GitHub paths with the GITHUB_URL base, and no Forgejo path', () => {
  const api = new GitHubForge(githubTransport({ timeoutMs: 1 }, fetch)).agent('owner/repo');
  assert.equal(api.name, 'GitHub');
  assert.ok(api.pull(7).startsWith('$GITHUB_URL/repos/owner/repo/pulls/7'));
  assert.equal(api.closeMethod, 'PATCH');
  assert.equal(api.removeLabelMethod, 'DELETE');
});
