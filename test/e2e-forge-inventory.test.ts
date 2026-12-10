import assert from 'node:assert/strict';
import test from 'node:test';
import { ForgejoForge } from '../src/forge/forgejo/index.ts';

const repo = 'sandbox/recovery';

test('Forgejo requests one issue-only page and preserves unlabelled issues', async () => {
  const issues = [
    { number: 42, state: 'closed', labels: [] },
    { number: 7, state: 'open' },
  ];
  const forge = new ForgejoForge(async (repository, method, path) => {
    assert.equal(repository, repo);
    assert.equal(method, 'GET');
    const url = new URL(path, 'https://forge.invalid');
    assert.equal(url.pathname, '/issues');
    assert.deepEqual(Object.fromEntries(url.searchParams), { state: 'all', type: 'issues', limit: '2', page: '3' });
    return issues;
  });
  assert.deepEqual(await forge.listIssues(repo, { state: 'all', limit: 2, page: 3 }), issues);
});

test('Forgejo propagates failed issue pages', async () => {
  const failure = new Error('HTTP 503');
  const forge = new ForgejoForge(async () => {
    throw failure;
  });
  await assert.rejects(async () => forge.listIssues(repo, { state: 'open', limit: 50, page: 2 }), failure);
});

test('Forgejo lists branches past ten full pages', async () => {
  const branches = Array.from({ length: 501 }, (_, i) => ({ name: `branch-${i}`, commit: { id: String(i) } }));
  let page = 0;
  const forge = new ForgejoForge(async (repository, method, path) => {
    assert.equal(repository, repo);
    assert.equal(method, 'GET');
    assert.equal(path, `/branches?limit=50&page=${++page}`);
    return branches.slice((page - 1) * 50, page * 50);
  });
  assert.deepEqual(
    await forge.listBranches(repo),
    branches.map(({ name, commit }) => ({ name, sha: commit.id })),
  );
  assert.equal(page, 11);
});
