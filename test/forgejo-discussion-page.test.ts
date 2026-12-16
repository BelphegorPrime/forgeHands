// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForgejoForge } from '#src/forge/forgejo/index.js';

const repo = 'owner/hello';

const comment = (id) => ({
  id,
  user: { login: 'user' + id },
  created_at: '2026-01-01T00:00:00Z',
  body: 'comment ' + id,
});

// A recording transport: answers from a table keyed by "METHOD path".
function recorder(answers = {}) {
  const calls = [];
  const call = async (repository, method, path, body) => {
    calls.push([repository, method, path, body]);
    const answer = answers[method + ' ' + path];
    return typeof answer === 'function' ? answer() : answer === undefined ? { id: 1 } : answer;
  };
  return { calls, call };
}

test('Forgejo discussion pages read an issue and a pull request from the shared issue namespace', async () => {
  const { calls, call } = recorder({ 'GET /issues/7/comments': [comment(1)] });
  const forge = new ForgejoForge(call);
  const expected = { comments: [comment(1)], hasMore: false };
  assert.deepEqual(await forge.listDiscussionPage(repo, 7, 'issue', 10, 1), expected);
  assert.deepEqual(await forge.listDiscussionPage(repo, 7, 'pull', 10, 1), expected);
  assert.deepEqual(calls, [
    [repo, 'GET', '/issues/7/comments', undefined],
    [repo, 'GET', '/issues/7/comments', undefined],
  ]);
});

test('Forgejo discussion pages cap a page at 50 and report hasMore when later comments exist', async () => {
  const all = Array.from({ length: 51 }, (_, index) => comment(index + 1));
  const { call, calls } = recorder({ 'GET /issues/7/comments': all });
  const forge = new ForgejoForge(call);
  const page1 = await forge.listDiscussionPage(repo, 7, 'pull', 500, 1);
  assert.deepEqual(
    page1.comments.map((entry) => entry.id),
    all.slice(0, 50).map((entry) => entry.id),
  );
  assert.equal(page1.hasMore, true);
  const page2 = await forge.listDiscussionPage(repo, 7, 'pull', 500, 2);
  assert.deepEqual(
    page2.comments.map((entry) => entry.id),
    [51],
  );
  assert.equal(page2.hasMore, false);
  assert.deepEqual(
    calls.map(([, , path]) => path),
    ['/issues/7/comments', '/issues/7/comments'],
  );
});

test('invalid discussion pagination never calls Forgejo', async () => {
  const { call, calls } = recorder();
  const forge = new ForgejoForge(call);
  for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      forge.listDiscussionPage(repo, 7, 'issue', invalid, 1),
      /listDiscussionPage: limit and page must be positive safe integers/,
    );
    await assert.rejects(
      forge.listDiscussionPage(repo, 7, 'issue', 1, invalid),
      /listDiscussionPage: limit and page must be positive safe integers/,
    );
  }
  assert.deepEqual(calls, []);
});

test('Forgejo discussion pages reject non-list answers', async () => {
  for (const answer of [{}, null]) {
    await assert.rejects(
      new ForgejoForge(recorder({ 'GET /issues/7/comments': answer }).call).listDiscussionPage(repo, 7, 'issue', 2, 1),
      /did not answer with a list/,
    );
  }
});
