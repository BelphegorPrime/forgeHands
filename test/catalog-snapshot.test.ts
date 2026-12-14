import assert from 'node:assert/strict';
import test from 'node:test';
import { captureCatalogRevision } from '../src/catalog/snapshot.ts';

const args = {
  repository: 'sample/catalog',
  allowedRepositories: new Set(['sample/catalog']),
  branch: 'master',
  tickets: [4, 7] as const,
  now: 1_800_000_000_000,
  secrets: ['secret-never-export'],
};
const head = 'a'.repeat(40);
const comment = {
  id: 501,
  body: 'fixture secret-never-export plus advice',
  created_at: '2026-03-01T10:00:00Z',
  user: { login: 'example-person' },
};
const makeSource = () => ({
  async branchTip(repo: string, branch: string) {
    assert.equal(repo, args.repository);
    assert.equal(branch, args.branch);
    return head;
  },
  async getIssue(repo: string, number: number) {
    assert.equal(repo, args.repository);
    return {
      number,
      title: 'private-title',
      body: 'private-body',
      state: number === 4 ? 'open' : 'closed',
      comments: 1,
    };
  },
  async listIssueCommentPage(repo: string, number: number, limit: number, page: number) {
    assert.equal(repo, args.repository);
    assert.ok(args.tickets.some((n) => n === number));
    assert.equal(limit, 50);
    assert.equal(page, 1);
    return { comments: [comment], hasMore: false };
  },
});

test('the same bounded pair yields a stable revision with no raw issue or comment data', async () => {
  const first = await captureCatalogRevision(makeSource(), args);
  const reverse = await captureCatalogRevision(makeSource(), { ...args, tickets: [7, 4] });
  assert.equal(first.kind, 'captured');
  assert.equal(reverse.kind, 'captured');
  if (first.kind !== 'captured' || reverse.kind !== 'captured') return;
  assert.equal(first.revision, reverse.revision);
  assert.equal(first.head, head);
  assert.deepEqual(
    first.tickets.map(({ number, forgeState, commentIds }) => ({ number, forgeState, commentIds })),
    [
      { number: 4, forgeState: 'open', commentIds: [501] },
      { number: 7, forgeState: 'closed', commentIds: [501] },
    ],
  );
  assert.doesNotMatch(JSON.stringify(first), /private-title|private-body|secret-never-export|example-person|advice/);
});

test('an edit to an existing comment invalidates the revision even with no change to count or head', async () => {
  const source = makeSource();
  const next = source.listIssueCommentPage;
  let reads = 0;
  source.listIssueCommentPage = async (...request) => {
    const page = await next(...request);
    return ++reads <= 2 ? page : { ...page, comments: [{ ...comment, body: 'edited decision' }] };
  };
  assert.deepEqual(await captureCatalogRevision(source, args), {
    kind: 'unavailable',
    reason: 'changed-during-capture',
  });
});

test('a changing branch or incomplete comment page cannot yield a valid receipt', async () => {
  let reads = 0;
  const changing = { ...makeSource(), branchTip: async () => (++reads === 1 ? head : 'b'.repeat(40)) };
  assert.deepEqual(await captureCatalogRevision(changing, args), {
    kind: 'unavailable',
    reason: 'changed-during-capture',
  });
  const incomplete = { ...makeSource(), listIssueCommentPage: async () => ({ comments: [], hasMore: false }) };
  assert.deepEqual(await captureCatalogRevision(incomplete, args), { kind: 'unavailable', reason: 'incomplete-read' });
});

test('per-ticket pagination is capped and out-of-scope requests never read anything', async () => {
  let pages = 0;
  const large = {
    ...makeSource(),
    listIssueCommentPage: async () => ({ comments: [{ ...comment, id: ++pages }], hasMore: true }),
  };
  assert.deepEqual(await captureCatalogRevision(large, args), { kind: 'unavailable', reason: 'incomplete-read' });
  assert.equal(pages, 3);
  assert.deepEqual(await captureCatalogRevision(large, { ...args, repository: 'other/catalog' }), {
    kind: 'unavailable',
    reason: 'invalid-scope',
  });
  assert.equal(pages, 3);
});
