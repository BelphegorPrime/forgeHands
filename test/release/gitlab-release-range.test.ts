import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitlabForge, gitlabTransport } from '../../src/forge/gitlab/index.ts';
import type { Fetch } from '../../src/types.ts';

const repo = 'group/sub/project';
const projectPath = '/api/v4/projects/' + encodeURIComponent(repo);
const tag = 'v1.2.3';
const baseline = 'a'.repeat(40);
const source = 'd'.repeat(40);
const included = 'b'.repeat(40);
const protectedBranch = { name: 'trunk/main', default: true, protected: true, commit: { id: source } };
const tagData = { name: tag, target: 'e'.repeat(40), commit: { id: baseline } };
const comparison = {
  compare_timeout: false,
  compare_same_ref: false,
  commit: { id: source },
  commits: [
    { id: source, title: 'Merge feature' },
    { id: included, title: 'Add feature' },
  ],
};
type Override = (path: string, count: number) => Response | undefined;

function mockGitlab(override?: Override) {
  const calls = new Map<string, number>();
  const send: Fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://gitlab.example');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('private-token'), 'test-token');
    assert.ok(url.pathname.startsWith(projectPath));
    const path = url.pathname.slice(projectPath.length);
    const count = (calls.get(path) ?? 0) + 1;
    calls.set(path, count);
    const custom = override?.(path, count);
    if (custom) return custom;
    switch (path) {
      case '':
        return Response.json({ id: 8, path_with_namespace: repo, default_branch: 'trunk/main' });
      case '/repository/branches/trunk%2Fmain':
        return Response.json(protectedBranch);
      case '/repository/tags/v1.2.3':
        return Response.json(tagData);
      case '/repository/merge_base':
        assert.deepEqual(url.searchParams.getAll('refs[]'), [baseline, source]);
        return Response.json({ id: baseline });
      case '/repository/compare':
        assert.deepEqual(Object.fromEntries(url.searchParams), { from: baseline, to: source, straight: 'true' });
        return Response.json(comparison);
      default:
        throw new Error('unexpected path');
    }
  };
  const forge = new GitlabForge(
    gitlabTransport(
      {
        forgeAccess: { url: 'https://gitlab.example', token: 'test-token' },
        timeoutMs: 2000,
        dryRun: false,
        dryRunRepos: new Set(),
      },
      send,
    ),
  );
  return { calls, read: () => forge.readVerifiedReleaseRange(repo, tag) };
}

test('reads an annotated tag, confirms ancestry, pins the protected source and rechecks both', async () => {
  const { calls, read } = mockGitlab();
  assert.deepEqual(await read(), {
    baselineTag: tag,
    baseline,
    source,
    changes: [
      { sha: included, subject: 'Add feature' },
      { sha: source, subject: 'Merge feature' },
    ],
  });
  assert.equal(calls.get('/repository/tags/v1.2.3'), 2);
  assert.equal(calls.get('/repository/branches/trunk%2Fmain'), 2);
  assert.equal(calls.get(''), 2);
  assert.equal(calls.get('/repository/compare'), 1);
});

for (const [label, change] of Object.entries({
  timeout: { compare_timeout: true },
  sameRef: { compare_same_ref: true },
  unpinned: { commit: { id: included } },
  missingTip: { commits: [{ id: included, title: 'Only older commit' }] },
  duplicate: { commits: [...comparison.commits, comparison.commits[0]] },
  includesBaseline: { commits: [...comparison.commits, { id: baseline, title: 'Already released' }] },
  empty: { commits: [] },
  oversized: {
    commits: Array.from({ length: 61 }, (_, i) => ({ id: (i + 1).toString(16).padStart(40, '0'), title: 'Commit' })),
  },
  multilineSubject: { commits: [{ id: source, title: 'One\nTwo' }] },
})) {
  test('blocks comparison with ' + label, async () => {
    const { read } = mockGitlab((path) =>
      path === '/repository/compare' ? Response.json({ ...comparison, ...change }) : undefined,
    );
    assert.equal(await read(), null);
  });
}

test('blocks unprotected branches or divergent tags before the comparison', async () => {
  for (const [badPath, body] of [
    ['/repository/branches/trunk%2Fmain', { ...protectedBranch, protected: false }],
    ['/repository/merge_base', { id: included }],
    ['', { id: 8, path_with_namespace: 'group/wrong-project', default_branch: 'trunk/main' }],
  ] as const) {
    const { calls, read } = mockGitlab((path) => (path === badPath ? Response.json(body) : undefined));
    assert.equal(await read(), null);
    assert.equal(calls.has('/repository/compare'), false);
  }
});

test('rejects source, baseline or project drift after the compare', async () => {
  for (const [changedPath, body] of [
    ['/repository/branches/trunk%2Fmain', { ...protectedBranch, commit: { id: included } }],
    ['/repository/tags/v1.2.3', { ...tagData, commit: { id: included } }],
    ['', { id: 9, path_with_namespace: repo, default_branch: 'trunk/main' }],
  ] as const) {
    const { calls, read } = mockGitlab((path, count) =>
      path === changedPath && count === 2 ? Response.json(body) : undefined,
    );
    assert.equal(await read(), null);
    assert.equal(calls.get('/repository/compare'), 1);
  }
});

test('rejects unreadable or oversized GitLab responses', async () => {
  for (const response of [
    new Response('', { status: 403 }),
    new Response('', { status: 503 }),
    new Response('not JSON'),
    new Response(' '.repeat(2 * 1024 * 1024 + 1)),
  ]) {
    const { read } = mockGitlab((path) => (path === '/repository/compare' ? response : undefined));
    assert.equal(await read(), null);
  }
});
