import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunHistory } from '../src/agent/run-history.ts';
import { collectTicketSnapshot } from '../src/agent/ticket-snapshot.ts';

const now = Date.parse('2026-12-11T19:00:00Z');
const repo = 'owner/repo';
const secret = 'fixture-special-private-value';
const issue = {
  number: 12,
  state: 'open',
  title: 'Fixture ticket',
  body: 'password=secret-example',
  html_url: 'https://u:pass@forge.invalid/owner/repo/issues/12?token=hidden#fragment',
  comments: 2,
};
const comment = (id: number) => ({
  id,
  created_at: new Date(now).toISOString(),
  user: { login: 'tester' },
  body: 'some text ' + secret,
});
test('private terminal ticket snapshot includes all paginated visible comments and expires with run history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pages: number[] = [];
  const history = new RunHistory({
    jobsFile: join(dir, 'jobs.json'),
    api: async () => new Response(null, { status: 404 }),
    logger: { error() {} },
    secrets: () => [secret],
    ticketSource: () => ({
      getIssue: async (repository, number) => {
        assert.equal(repository, repo);
        assert.equal(number, 12);
        return issue;
      },
      listIssueCommentPage: async (_repo, _number, limit, page) => {
        assert.equal(limit, 50);
        pages.push(page);
        return { comments: [comment(page)], hasMore: page === 1 };
      },
    }),
  });
  const capture = history.capture({
    repository: repo,
    issue: 12,
    label: 'ai:ready',
    kind: 'issue',
    finished: now,
    result: 'finished',
    conversationId: '00000000-0000-4000-8000-000000000001',
  });
  await capture.complete;
  const file = join(dir, 'history', 'owner__repo', '12', 'ticket.json');
  const raw = await readFile(file, 'utf8');
  const data = JSON.parse(raw);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(data.complete, true);
  assert.equal(data.source_url, 'https://forge.invalid/owner/repo/issues/12');
  assert.match(data.body, /password=\[redacted\]/);
  assert.deepEqual(
    data.comments.map((entry: { id: number }) => entry.id),
    [1, 2],
  );
  assert.equal(data.comments[0].author, 'tester');
  assert.doesNotMatch(raw, /secret-example|fixture-special-private-value|token=hidden/);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  await history.prune(now + 2 * 86_400_000, 1);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('missing pages mark snapshot partial and keep earlier comments without leaking error text', async () => {
  const data = await collectTicketSnapshot(
    {
      getIssue: async () => issue,
      listIssueCommentPage: async (_repo, _number, _limit, page) => {
        if (page === 2) throw new Error(secret);
        return { comments: [comment(1)], hasMore: true };
      },
    },
    repo,
    12,
    now,
    [secret],
  );
  assert.equal(data?.complete, false);
  assert.deepEqual(data?.partial_reasons, ['comment_read_failed', 'comment_count_mismatch']);
  assert.equal(data?.comments.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /fixture-special-private-value/);
});

test('snapshots are skipped for missing issues or pull requests and bounded for repeated pages', async () => {
  assert.equal(
    await collectTicketSnapshot({ getIssue: async () => ({ ...issue, pull_request: {} }) }, repo, 12, now, []),
    undefined,
  );
  const pages: number[] = [];
  const data = await collectTicketSnapshot(
    {
      getIssue: async () => issue,
      listIssueCommentPage: async (_repo, _number, _limit, page) => {
        pages.push(page);
        return { comments: [comment(1)], hasMore: true };
      },
    },
    repo,
    12,
    now,
    [secret],
  );
  assert.equal(pages.length, 10);
  assert.equal(data?.complete, false);
  assert.equal(data?.comments.length, 1);
  assert.ok(data?.partial_reasons.includes('page_limit'));
  assert.ok(data?.partial_reasons.includes('duplicate_comment'));
});

test('invalid snapshot inputs mark partial snapshots and preserve safe metadata', async () => {
  assert.equal(
    await collectTicketSnapshot({ getIssue: async () => ({ ...issue, number: 13 }) }, repo, 12, now, []),
    undefined,
  );

  const withoutPagination = await collectTicketSnapshot(
    { getIssue: async () => issue },
    repo,
    12,
    now,
    [secret],
  );
  assert.equal(withoutPagination?.complete, false);
  assert.deepEqual(withoutPagination?.partial_reasons, ['pagination_unavailable', 'comment_count_mismatch']);

  const invalidPage = await collectTicketSnapshot(
    {
      getIssue: async () => issue,
      listIssueCommentPage: async () =>
        ({ comments: null, hasMore: false }) as unknown as { comments: never[]; hasMore: boolean },
    },
    repo,
    12,
    now,
    [],
  );
  assert.equal(invalidPage?.complete, false);
  assert.ok(invalidPage?.partial_reasons.includes('invalid_comment_page'));

  const invalidComments = await collectTicketSnapshot(
    {
      getIssue: async () => issue,
      listIssueCommentPage: async () => ({
        comments: [
          null,
          { id: 0, body: 'invalid id' },
          { id: 1, body: 42 },
          { id: 2, body: 'ok', created_at: 'invalid', user: null },
        ],
        hasMore: false,
      }) as unknown as { comments: never[]; hasMore: boolean },
    },
    repo,
    12,
    now,
    [],
  );
  assert.equal(invalidComments?.complete, false);
  assert.ok(invalidComments?.partial_reasons.includes('invalid_comment'));
  assert.equal(invalidComments?.comments.length, 1);
  assert.equal(invalidComments?.comments[0].author, '');
  assert.equal(invalidComments?.comments[0].created_at, null);
});

test('snapshot text and comment limits are bounded and marked partial', async () => {
  const data = await collectTicketSnapshot(
    {
      getIssue: async () => ({
        ...issue,
        title: '.'.repeat(2_000),
        body: '.'.repeat(40_000),
        comments: 0,
        html_url: 'ftp://forge.invalid/owner/repo/issues/12',
      }),
      listIssueCommentPage: async () => ({
        comments: [
          {
            id: 1,
            body: '.'.repeat(10_000),
            created_at: new Date(now).toISOString(),
            user: { login: 'a b '.repeat(300) },
          },
        ],
        hasMore: false,
      }),
    },
    repo,
    12,
    now,
    [],
  );
  assert.equal(data?.complete, false);
  assert.ok(data?.partial_reasons.includes('ticket_text_limit'));
  assert.ok(data?.partial_reasons.includes('comment_text_limit'));
  assert.ok(data?.title.length <= 1_024);
  assert.ok(Buffer.byteLength(data?.body ?? '') <= 32_768);
  assert.equal(data?.comments[0].author.length, 255);
  assert.equal(data?.source_url, null);
});
